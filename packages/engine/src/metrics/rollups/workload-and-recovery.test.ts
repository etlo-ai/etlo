import { afterEach, describe, expect, test } from 'bun:test'
import { ROLLUP_SCHEMA } from '../../shared/warehouse-names.ts'
import {
  cleanup,
  closeTestEngine,
  duckdbOf,
  metaOf,
  openTestEngine,
  owner,
  temporaryFolder,
} from '../../testing/harness.ts'

afterEach(cleanup)

function normalizeRows(rows: Record<string, unknown>[]) {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 1e9) / 1e9 : v]),
    ),
  )
}

describe('MetricRollups workload-aware cubes and WAL self-healing', () => {
  test('adapts cubes to dashboard filters and breakdowns, ignores unrelated edits, and heals missing _rollup tables', async () => {
    const root = await temporaryFolder('etlo-rollup-p3-')
    const engine = await openTestEngine({
      root,
      inMemory: false,
      blank: true,
      rollups: { minModelRows: 50, maxDimensions: 3, maxDimensionCardinality: 20 },
    })
    await duckdbOf(engine).write((conn) =>
      conn.run(
        `create schema raw;
         create table raw.sales as
         select
           i as id,
           cast(((i % 15) + 1) * 10.0 as double) as amount,
           case when i % 2 = 0 then 'active' else 'closed' end as status,
           case when i % 2 = 0 then 'smb' else 'ent' end as segment,
           case when i % 3 = 0 then 'EMEA' when i % 3 = 1 then 'NA' else 'APAC' end as region,
           case when i % 3 = 0 then 'web' when i % 3 = 1 then 'mobile' else 'partner' end as channel,
           'cat_' || cast((i % 4) as varchar) as category,
           date '2026-01-01' + ((i % 5) * interval 1 day) as sold_at
         from range(1, 601) t(i);`,
      ),
    )
    await engine.saveModel(
      owner,
      'sales',
      'select id, amount, status, segment, region, channel, category, sold_at from raw.sales',
      {
        timeColumn: 'sold_at',
        dimensions: {
          status: { label: 'Status' },
          segment: { label: 'Segment' },
          region: { label: 'Region' },
          channel: { label: 'Channel' },
          category: { label: 'Category' },
        },
      },
    )
    await engine.saveMetric(owner, {
      id: 'sales_total',
      label: 'Sales total',
      model: 'sales',
      sql: 'SUM(amount)',
    })

    await engine.queryMetric(owner, { metric: 'sales_total', period: 'all_time', grain: null })
    const blindPrimary = metaOf(engine)
      .rollups.all()
      .find((r) => r.cubeKind === 'primary')
    const blindDims = (JSON.parse(blindPrimary?.dimensionsJson ?? '[]') as { key: string }[]).map(
      (d) => d.key,
    )
    expect(blindDims).toContain('segment')
    expect(blindDims).toContain('status')

    await engine.saveDashboard(owner, {
      id: 'exec_workload',
      title: 'Exec',
      filters: [
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'NA', 'APAC'] },
        { id: 'channel', label: 'Channel', type: 'select', multiple: true, options: ['web', 'mobile'] },
      ],
      blocks: [
        {
          id: 'by_cat',
          type: 'bar',
          title: 'Sales by category',
          metric: 'sales_total',
          period: 'all_time',
          grain: null,
          breakdown: 'category',
        },
      ],
    })
    await engine['parts'].rollups.refresh()
    const workloadPrimary = metaOf(engine)
      .rollups.all()
      .find((r) => r.cubeKind === 'primary')
    const workloadDims = (JSON.parse(workloadPrimary?.dimensionsJson ?? '[]') as { key: string }[])
      .map((d) => d.key)
      .sort()
    expect(workloadDims).toEqual(['category', 'channel', 'region'])

    const db = duckdbOf(engine)
    const hitSql: string[] = []
    const origSelect = db.select.bind(db)
    db.select = ((sql, maxRows, params, signal) => {
      hitSql.push(sql)
      return origSelect(sql, maxRows, params, signal)
    }) as typeof db.select
    const filtered = await engine.queryMetric(owner, {
      metric: 'sales_total',
      period: 'all_time',
      grain: null,
      breakdown: 'category',
      filters: { region: 'EMEA', channel: 'web' },
    })
    db.select = origSelect
    expect(hitSql.some((s) => s.includes(ROLLUP_SCHEMA))).toBe(true)
    const rawCheck = await db.select(filtered.sql, 100)
    expect(normalizeRows(filtered.rows)).toEqual(normalizeRows(rawCheck.rows))

    const builtBeforeTitleEdit = metaOf(engine)
      .rollups.all()
      .map((r) => r.builtAt)
      .sort()
    await engine.renameDashboard(owner, 'exec_workload', 'Exec Renamed')
    await engine['parts'].rollups.refresh()
    const builtAfterTitleEdit = metaOf(engine)
      .rollups.all()
      .map((r) => r.builtAt)
      .sort()
    expect(builtAfterTitleEdit).toEqual(builtBeforeTitleEdit)

    const recordsBeforeDrop = metaOf(engine).rollups.all()
    await db.write(async (conn) => {
      for (const rec of recordsBeforeDrop) {
        await conn.run(`drop table if exists ${ROLLUP_SCHEMA}."${rec.tableName}"`)
      }
    })
    await closeTestEngine(engine)

    const reopened = await openTestEngine({
      root,
      inMemory: false,
      blank: false,
      rollups: { minModelRows: 50, maxDimensions: 3, maxDimensionCardinality: 20 },
    })
    const healed = await reopened['parts'].rollups.refresh()
    expect(healed.built).toBe(recordsBeforeDrop.length)
    const existingAfterHeal = await duckdbOf(reopened).rollupTableNames()
    expect(existingAfterHeal.size).toBe(recordsBeforeDrop.length)
    const afterHeal = await reopened.queryMetric(owner, {
      metric: 'sales_total',
      period: 'all_time',
      grain: null,
      breakdown: 'category',
      filters: { region: 'EMEA' },
    })
    const rawAfterHeal = await duckdbOf(reopened).select(afterHeal.sql, 100)
    expect(normalizeRows(afterHeal.rows)).toEqual(normalizeRows(rawAfterHeal.rows))
  })

  test('honors filterMap direction, skips __day collisions and temporal AVG, and preserves valid cubes on transient failure', async () => {
    const engine = await openTestEngine({
      blank: true,
      rollups: { minModelRows: 30, maxDimensions: 2, maxDimensionCardinality: 20 },
    })
    const db = duckdbOf(engine)
    await db.write((conn) =>
      conn.run(
        `create schema raw;
         create table raw.orders as
         select
           i as id,
           case when i % 2 = 0 then 'EMEA' else 'NA' end as region,
           case when i % 2 = 0 then 'a' else 'b' end as __day,
           case when i % 2 = 0 then 's1' else 's2' end as seg,
           date '2026-01-01' + ((i % 10) * interval 1 day) as ordered_at
         from range(1, 61) t(i);`,
      ),
    )
    await engine.saveModel(owner, 'orders', 'select id, region, __day, seg, ordered_at from raw.orders', {
      timeColumn: 'ordered_at',
      dimensions: {
        region: { label: 'Region' },
        bad_day: { label: 'Bad day', column: '__day' },
        seg: { label: 'Segment' },
      },
    })
    await engine.saveMetric(owner, { id: 'order_count', label: 'Orders', model: 'orders', sql: 'count(*)' })
    await engine.saveMetric(owner, {
      id: 'avg_date',
      label: 'Avg date',
      model: 'orders',
      sql: 'avg(ordered_at)',
    })
    await engine.saveDashboard(owner, {
      id: 'mapped',
      title: 'Mapped',
      filters: [{ id: 'geo', label: 'Geo', type: 'select', options: ['EMEA', 'NA'] }],
      blocks: [
        {
          id: 'k1',
          type: 'kpi',
          title: 'Orders',
          metric: 'order_count',
          period: 'all_time',
          filterMap: { geo: 'region' },
        },
      ],
    })

    await engine['parts'].rollups.refresh()
    const primary = metaOf(engine)
      .rollups.all()
      .find((r) => r.cubeKind === 'primary')
    expect(primary).toBeDefined()
    const dims = (JSON.parse(primary?.dimensionsJson ?? '[]') as { key: string; column: string }[]).map(
      (d) => d.column,
    )
    expect(dims).toContain('region')
    expect(dims).not.toContain('__day')

    const dayBreakdown = await engine.queryMetric(owner, {
      metric: 'order_count',
      period: 'all_time',
      grain: null,
      breakdown: 'bad_day',
    })
    expect(normalizeRows(dayBreakdown.rows)).toEqual([
      { bad_day: 'a', value: 30 },
      { bad_day: 'b', value: 30 },
    ])

    const cubesBeforeFailure = metaOf(engine).rollups.all().length
    expect(cubesBeforeFailure).toBeGreaterThan(0)
    const origReplace = db.replaceRollup.bind(db)
    let failOnce = true
    db.replaceRollup = (async (...args) => {
      if (failOnce) {
        failOnce = false
        throw new Error('transient duckdb failure')
      }
      return origReplace(...args)
    }) as typeof db.replaceRollup
    await engine.saveMetric(owner, {
      id: 'order_count_2',
      label: 'Orders 2',
      model: 'orders',
      sql: 'count(id)',
    })
    await engine['parts'].rollups.refresh()
    expect(metaOf(engine).rollups.all().length).toBeGreaterThanOrEqual(cubesBeforeFailure)
    db.replaceRollup = origReplace
    const retried = await engine['parts'].rollups.refresh()
    expect(retried.built).toBeGreaterThan(0)
  })
})
