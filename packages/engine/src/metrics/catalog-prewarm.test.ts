import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../engine.ts'
import { cleanup, duckdbOf, metaOf, openTestEngine, owner, until } from '../testing/harness.ts'
import { MetricCatalogPrewarmer } from './catalog-prewarm.ts'

afterEach(cleanup)

async function seedMetricWorkspace(engine: Engine, rows: number) {
  await duckdbOf(engine).write((conn) =>
    conn.run(
      `create schema raw;
       create table raw.orders as
       select
         i as id,
         'cust_' || cast((i % 25) as varchar) as customer_id,
         cast((i % 20) * 10.0 as double) as amount,
         date '2026-01-01' + ((i % 30) * interval 1 day) as created_at
       from range(1, ${rows + 1}) t(i);`,
    ),
  )
  await engine.saveModel(owner, 'orders', 'select id, customer_id, amount, created_at from raw.orders', {
    timeColumn: 'created_at',
  })
  await engine.saveMetric(owner, {
    id: 'revenue',
    label: 'Revenue',
    model: 'orders',
    sql: 'SUM(amount)',
  })
  await engine.saveMetric(owner, {
    id: 'active_customers',
    label: 'Active customers',
    model: 'orders',
    sql: 'COUNT(DISTINCT customer_id)',
  })
}

describe('MetricCatalogPrewarmer', () => {
  test('does zero work when every model is below minModelRows', async () => {
    const engine = await openTestEngine({ blank: true, rollups: { minModelRows: 500 } })
    await seedMetricWorkspace(engine, 40)
    await engine.clearWidgetCache(owner)

    const warmer = new MetricCatalogPrewarmer({
      revisions: engine['parts'].revisions,
      workspace: engine['workspace'],
      projectClock: engine['parts'].projectClock,
      metrics: engine['parts'].metrics,
      metricQuery: engine['parts'].metricQuery,
      isBusy: () => false,
      delayMs: 0,
      minModelRows: 500,
    })
    warmer.schedule()
    await new Promise((resolve) => setImmediate(resolve))
    await warmer.close()

    expect(metaOf(engine).widgetCache.stats().entries).toBe(0)
  })

  test('warms default Metrics Catalog cache keys on large models so subsequent reads hit 100% cache', async () => {
    const engine = await openTestEngine({ blank: true, rollups: { minModelRows: 30 } })
    await seedMetricWorkspace(engine, 60)
    await engine.clearWidgetCache(owner)

    const warmer = new MetricCatalogPrewarmer({
      revisions: engine['parts'].revisions,
      workspace: engine['workspace'],
      projectClock: engine['parts'].projectClock,
      metrics: engine['parts'].metrics,
      metricQuery: engine['parts'].metricQuery,
      isBusy: () => false,
      delayMs: 5,
      minModelRows: 30,
    })
    warmer.schedule()
    await until(
      () => metaOf(engine).widgetCache.stats().entries,
      (entries) => entries >= 4,
    )
    await warmer.close()

    const db = duckdbOf(engine)
    let selects = 0
    const orig = db.select.bind(db)
    db.select = ((sql, maxRows, params, signal) => {
      selects++
      return orig(sql, maxRows, params, signal)
    }) as typeof db.select

    const batch = await engine.queryMetricBatch(owner, [
      { metric: 'revenue', period: 'last_90_days', grain: null, compare: 'previous' },
      { metric: 'revenue', period: 'last_90_days', grain: 'week' },
      { metric: 'active_customers', period: 'last_90_days', grain: null, compare: 'previous' },
      { metric: 'active_customers', period: 'last_90_days', grain: 'week' },
    ])
    db.select = orig

    expect(batch.results.every((r) => r.ok && r.result.cached)).toBe(true)
    expect(selects).toBe(0)
  })
})
