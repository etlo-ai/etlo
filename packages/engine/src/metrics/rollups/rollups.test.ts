import { afterEach, describe, expect, test } from 'bun:test'
import { UTC, type Timezone } from '@etlo/calendar'
import type { Engine } from '../../engine.ts'
import type { MetricQueryInput } from '../../shared/metrics.ts'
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

async function seedOrders(engine: Engine, rowCount = 400) {
  await duckdbOf(engine).write((conn) =>
    conn.run(
      `create schema raw;
       create table raw.orders as
       select
         i as order_id,
         'cust_' || cast((i % 19) as varchar) as customer_id,
         cast(((i % 17) + 1) * 12.35 as decimal(12, 2)) as amount_dec,
         cast(((i % 13) + 1) * 4.50 as decimal(12, 2)) as cost_dec,
         cast(((i % 11) + 1) * 9.25 as double) as amount_dbl,
         cast((i % 25) + 1 as integer) as qty,
         (i % 4 <> 0) as is_completed,
         (i % 7 = 0) as is_refunded,
         case when i % 5 = 0 then null else 'PROMO_' || cast(i % 3 as varchar) end as promo_code,
         case
           when i % 6 = 0 then null
           when i % 3 = 0 then 'EMEA'
           when i % 3 = 1 then 'NA'
           else 'APAC'
         end as region,
         case when i % 2 = 0 then 'web' else 'mobile' end as channel,
         (timestamp '2026-01-01 00:30:00' + ((i % 12) * interval 10 day) + ((i % 24) * interval 1 hour))::timestamptz as ordered_at
       from range(1, ${rowCount + 1}) t(i);`,
    ),
  )
  await engine.saveModel(
    owner,
    'orders',
    'select order_id, customer_id, amount_dec, cost_dec, amount_dbl, qty, is_completed, is_refunded, promo_code, region, channel, ordered_at from raw.orders',
    {
      timeColumn: 'ordered_at',
      dimensions: {
        region: { label: 'Region' },
        channel: { label: 'Channel' },
        order_id: { label: 'Order ID' },
      },
    },
  )
}

async function seedOrderMetrics(engine: Engine) {
  const defs = [
    { id: 'revenue', label: 'Revenue', model: 'orders', sql: 'SUM(amount_dec)', rows: 'is_completed' },
    { id: 'order_count', label: 'Orders', model: 'orders', sql: 'COUNT(*)', rows: 'is_completed' },
    { id: 'promo_orders', label: 'Promo orders', model: 'orders', sql: 'COUNT(promo_code)' },
    { id: 'avg_order', label: 'Avg order', model: 'orders', sql: 'AVG(amount_dbl)', rows: 'is_completed' },
    { id: 'max_qty', label: 'Max qty', model: 'orders', sql: 'MAX(qty)' },
    { id: 'min_qty', label: 'Min qty', model: 'orders', sql: 'MIN(qty)' },
    {
      id: 'refund_rev',
      label: 'Refund rev',
      model: 'orders',
      sql: 'SUM(amount_dec) FILTER (WHERE is_refunded)',
    },
    {
      id: 'margin_ratio',
      label: 'Margin ratio',
      model: 'orders',
      sql: 'SUM(amount_dec - cost_dec) / NULLIF(SUM(amount_dec), 0)',
      rows: 'is_completed',
    },
    {
      id: 'unique_customers',
      label: 'Unique customers',
      model: 'orders',
      sql: 'COUNT(DISTINCT customer_id)',
    },
    {
      id: 'median_order',
      label: 'Median order',
      model: 'orders',
      sql: 'MEDIAN(amount_dbl)',
    },
    {
      id: 'latest_qty',
      label: 'Latest qty',
      model: 'orders',
      sql: 'SUM(qty)',
      timeMode: 'latest' as const,
    },
  ]
  for (const def of defs) await engine.saveMetric(owner, def)
  await engine.saveMetric(owner, {
    id: 'rev_per_order',
    label: 'Rev per order',
    metrics: { rev: 'revenue', ord: 'order_count' },
    sql: 'rev / NULLIF(ord, 0)',
  })
}

function normalizeRows(rows: Record<string, unknown>[]) {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 1e9) / 1e9 : v]),
    ),
  )
}

async function assertMatchesLogicalSql(
  engine: Engine,
  metric: string,
  options: Omit<MetricQueryInput, 'metric'>,
) {
  const result = await engine.queryMetric(owner, { metric, ...options })
  const raw = await duckdbOf(engine).select(result.sql, 10_000)
  expect(normalizeRows(result.rows)).toEqual(normalizeRows(raw.rows))
  return result
}

describe('MetricRollups exactness and acceleration', () => {
  test('matches raw model SQL exactly across aggregates, grains, filters, nulls, derived metrics, and timezones', async () => {
    const engine = await openTestEngine({
      blank: true,
      projectTimezone: 'America/New_York' as Timezone,
      rollups: { minModelRows: 50, maxDimensionCardinality: 20 },
    })
    await seedOrders(engine, 400)
    await seedOrderMetrics(engine)

    await assertMatchesLogicalSql(engine, 'revenue', { period: 'all_time', grain: null })

    const records = metaOf(engine).rollups.all()
    expect(records.map((r) => r.cubeKind).sort()).toEqual(['primary', 'time-only'])
    const primary = records.find((r) => r.cubeKind === 'primary')
    expect(primary).toBeDefined()
    const dims = JSON.parse(primary?.dimensionsJson ?? '[]') as { key: string }[]
    expect(dims.map((d) => d.key).sort()).toEqual(['channel', 'region'])

    const metricIds = [
      'revenue',
      'order_count',
      'promo_orders',
      'avg_order',
      'max_qty',
      'min_qty',
      'refund_rev',
      'margin_ratio',
      'rev_per_order',
    ]

    for (const id of metricIds) {
      await assertMatchesLogicalSql(engine, id, { period: 'all_time', grain: null })
      await assertMatchesLogicalSql(engine, id, { period: 'all_time', grain: 'month' })
      await assertMatchesLogicalSql(engine, id, { period: 'all_time', grain: 'week' })
      await assertMatchesLogicalSql(engine, id, { period: 'all_time', grain: 'day', breakdown: 'region' })
      await assertMatchesLogicalSql(engine, id, {
        period: 'all_time',
        grain: 'quarter',
        filters: { region: ['EMEA', 'NA'], channel: 'web' },
      })
      await assertMatchesLogicalSql(engine, id, {
        period: 'all_time',
        grain: null,
        filters: { region: 'EMEA' },
      })
      await assertMatchesLogicalSql(engine, id, {
        period: 'all_time',
        grain: 'year',
        filters: { channel: 'mobile' },
      })
    }

    await engine.saveDashboard(owner, {
      id: 'ops',
      title: 'Ops',
      filters: [
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'NA', 'APAC'] },
        { id: 'channel', label: 'Channel', type: 'select', options: ['web', 'mobile'] },
      ],
      blocks: [
        { id: 'rev_kpi', type: 'kpi', title: 'Rev', metric: 'revenue', period: 'all_time' },
        {
          id: 'rev_chart',
          type: 'bar',
          title: 'Rev by region',
          metric: 'revenue',
          period: 'all_time',
          grain: 'month',
          breakdown: 'region',
        },
        {
          id: 'derived_kpi',
          type: 'kpi',
          title: 'Rev/Order',
          metric: 'rev_per_order',
          period: 'all_time',
        },
      ],
    })
    const excludeRes = await engine.dashboard(owner, 'ops', {
      region: { exclude: ['APAC'] } as never,
    })
    expect(excludeRes.widgets.every((w) => w.error === null)).toBe(true)
    const rawExclude = await duckdbOf(engine).select(
      `select sum(amount_dec) as value from models.orders where (is_completed) and (region is null or region not in ('APAC'))`,
      10,
    )
    expect(excludeRes.widgets.find((w) => w.id === 'rev_kpi')?.result?.rows?.[0]?.value).toBe(
      rawExclude.rows[0]?.value,
    )
    const emptyRes = await engine.dashboard(owner, 'ops', {
      region: [null] as never,
    })
    expect(emptyRes.widgets.every((w) => w.error === null)).toBe(true)
    const rawEmpty = await duckdbOf(engine).select(
      `select sum(amount_dec) as value from models.orders where (is_completed) and (region is null)`,
      10,
    )
    const kpiEmpty = emptyRes.widgets.find((w) => w.id === 'rev_kpi')
    expect(kpiEmpty?.result?.rows?.[0]?.value).toBe(rawEmpty.rows[0]?.value)

    await engine.setProjectSettings(owner, { weekStart: 'sunday' })
    const builtBefore = metaOf(engine)
      .rollups.all()
      .map((r) => r.builtAt)
    await assertMatchesLogicalSql(engine, 'revenue', { period: 'all_time', grain: 'week' })
    const builtAfter = metaOf(engine)
      .rollups.all()
      .map((r) => r.builtAt)
    expect(builtAfter).toEqual(builtBefore)
  })

  test('does not emit phantom groups on days where metric.rows excludes every row', async () => {
    const engine = await openTestEngine({ blank: true, rollups: { minModelRows: 10 } })
    await duckdbOf(engine).write((conn) =>
      conn.run(
        `create schema raw;
         create table raw.events as
         select
           i as id,
           case when i <= 10 then true else false end as valid,
           date '2026-03-01' + ((i % 20) * interval 1 day) as event_day,
           case when i % 2 = 0 then 'A' else 'B' end as bucket
         from range(1, 31) t(i);`,
      ),
    )
    await engine.saveModel(owner, 'events', 'select id, valid, event_day, bucket from raw.events', {
      timeColumn: 'event_day',
      dimensions: { bucket: { label: 'Bucket' } },
    })
    await engine.saveMetric(owner, {
      id: 'valid_events',
      label: 'Valid events',
      model: 'events',
      sql: 'COUNT(*)',
      rows: 'valid',
    })

    const res = await assertMatchesLogicalSql(engine, 'valid_events', {
      period: 'all_time',
      grain: 'day',
    })
    expect(res.rows.length).toBe(10)
    await assertMatchesLogicalSql(engine, 'valid_events', {
      period: 'all_time',
      grain: 'day',
      breakdown: 'bucket',
    })
  })

  test('fuses ungrouped KPI batch queries with different metric.rows predicates into one rollup scan', async () => {
    const engine = await openTestEngine({ blank: true, rollups: { minModelRows: 50 } })
    await seedOrders(engine, 400)
    await seedOrderMetrics(engine)

    await engine.queryMetric(owner, { metric: 'revenue', period: 'all_time', grain: null })

    const db = duckdbOf(engine)
    const executedSql: string[] = []
    const origSelect = db.select.bind(db)
    db.select = ((sql, maxRows, params, signal) => {
      executedSql.push(sql)
      return origSelect(sql, maxRows, params, signal)
    }) as typeof db.select

    const batch = await engine.queryMetricBatch(owner, [
      { metric: 'revenue', period: 'all_time', grain: null },
      { metric: 'order_count', period: 'all_time', grain: null },
      { metric: 'promo_orders', period: 'all_time', grain: null },
      { metric: 'refund_rev', period: 'all_time', grain: null },
    ])
    db.select = origSelect

    const rollupQueries = executedSql.filter((sql) => sql.includes(ROLLUP_SCHEMA))
    expect(rollupQueries).toHaveLength(1)
    expect(batch.results.every((item) => item.ok)).toBe(true)

    for (const [idx, id] of ['revenue', 'order_count', 'promo_orders', 'refund_rev'].entries()) {
      const single = await assertMatchesLogicalSql(engine, id, { period: 'all_time', grain: null })
      const item = batch.results[idx]
      expect(item?.ok).toBe(true)
      if (item?.ok) {
        expect(normalizeRows(item.result.rows)).toEqual(normalizeRows(single.rows))
      }
    }
  })

  test('falls back cleanly for unsupported aggs, high-NDV dims, small models, and dropped rollup tables', async () => {
    const small = await openTestEngine({ blank: true, rollups: { minModelRows: 500 } })
    await seedOrders(small, 60)
    await seedOrderMetrics(small)
    await assertMatchesLogicalSql(small, 'revenue', { period: 'all_time', grain: null })
    expect(metaOf(small).rollups.all()).toHaveLength(0)

    const engine = await openTestEngine({
      blank: true,
      rollups: { minModelRows: 50, maxDimensionCardinality: 20 },
    })
    await seedOrders(engine, 400)
    await seedOrderMetrics(engine)
    await assertMatchesLogicalSql(engine, 'revenue', { period: 'all_time', grain: null })

    await assertMatchesLogicalSql(engine, 'unique_customers', { period: 'all_time', grain: 'month' })
    await assertMatchesLogicalSql(engine, 'median_order', { period: 'all_time', grain: null })
    await assertMatchesLogicalSql(engine, 'latest_qty', { period: 'all_time', grain: 'month' })
    await assertMatchesLogicalSql(engine, 'revenue', {
      period: 'all_time',
      grain: null,
      filters: { order_id: '5' },
    })

    const records = metaOf(engine).rollups.all()
    expect(records.length).toBeGreaterThan(0)
    await duckdbOf(engine).write(async (conn) => {
      for (const rec of records) {
        await conn.run(`drop table if exists ${ROLLUP_SCHEMA}."${rec.tableName}"`)
      }
    })
    await assertMatchesLogicalSql(engine, 'revenue', { period: 'all_time', grain: 'month' })
  })

  test('refreshes on timezone changes, sweeps deleted metrics, and hydrates across disk restart', async () => {
    const root = await temporaryFolder('etlo-rollup-restart-')
    const engine = await openTestEngine({
      root,
      inMemory: false,
      blank: true,
      projectTimezone: UTC,
      rollups: { minModelRows: 50, maxDimensionCardinality: 20 },
    })
    await seedOrders(engine, 400)
    await seedOrderMetrics(engine)

    await assertMatchesLogicalSql(engine, 'revenue', { period: 'all_time', grain: 'day' })
    const utcBuilt = metaOf(engine).rollups.all()
    expect(utcBuilt.every((r) => r.timezone === UTC)).toBe(true)

    await engine.setProjectSettings(owner, { timezone: 'America/New_York' })
    await assertMatchesLogicalSql(engine, 'revenue', { period: 'all_time', grain: 'day' })
    const nyBuilt = metaOf(engine).rollups.all()
    expect(nyBuilt.every((r) => r.timezone === 'America/New_York')).toBe(true)
    const builtBeforeRestart = nyBuilt.map((r) => r.builtAt).sort()
    await closeTestEngine(engine)

    const reopened = await openTestEngine({
      root,
      inMemory: false,
      blank: false,
      rollups: { minModelRows: 50, maxDimensionCardinality: 20 },
    })
    await assertMatchesLogicalSql(reopened, 'revenue', { period: 'all_time', grain: 'day' })
    const afterRestart = metaOf(reopened)
      .rollups.all()
      .map((r) => r.builtAt)
      .sort()
    expect(afterRestart).toEqual(builtBeforeRestart)

    const metrics = await reopened.metricList(owner)
    for (const m of metrics.metrics) {
      if ('metrics' in m) await reopened.deleteMetric(owner, m.id)
    }
    for (const m of metrics.metrics) {
      if (!('metrics' in m)) await reopened.deleteMetric(owner, m.id)
    }
    await reopened['parts'].rollups.refresh()
    const remaining = await duckdbOf(reopened).select(
      `select count(*)::bigint as n from information_schema.tables where table_schema = '${ROLLUP_SCHEMA}'`,
      1,
    )
    expect(Number(remaining.rows[0]?.n ?? 0)).toBe(0)
    expect(metaOf(reopened).rollups.all()).toHaveLength(0)
  })

  test('applies incremental date-range patch when model delta touches specific days', async () => {
    const engine = await openTestEngine({
      blank: true,
      rollups: { minModelRows: 50, maxDimensionCardinality: 20 },
    })
    await seedOrders(engine, 400)
    await engine.saveMetric(owner, {
      id: 'revenue',
      label: 'Revenue',
      model: 'orders',
      sql: 'SUM(amount_dec)',
      rows: 'is_completed',
    })
    await assertMatchesLogicalSql(engine, 'revenue', { period: 'all_time', grain: 'day' })

    const before = metaOf(engine).rollups.all()
    expect(before.length).toBe(2)

    await duckdbOf(engine).write((conn) =>
      conn.run(
        `insert into models.orders values (
          999, 'cust_new', 500.00, 100.00, 500.0, 2, true, false, null, 'EMEA', 'web',
          timestamp '2026-06-15 12:00:00+00'
        )`,
      ),
    )
    const changed = await engine['parts'].revisions.check('models', 'orders', {
      kind: 'incremental',
      changedColumns: ['amount_dec', 'ordered_at', 'region'],
      partitions: {
        ordered_at: { kind: 'dates', dateType: 'timestamp', dates: ['2026-06-15'] },
      },
    })
    expect(changed).toBe(true)

    const summary = await engine['parts'].rollups.refresh()
    expect(summary.patched).toBe(2)
    expect(summary.built).toBe(0)

    await assertMatchesLogicalSql(engine, 'revenue', { period: 'all_time', grain: 'day' })
    await assertMatchesLogicalSql(engine, 'revenue', {
      period: 'all_time',
      grain: null,
      filters: { region: 'EMEA' },
    })

    await duckdbOf(engine).write((conn) =>
      conn.run(`update models.orders set promo_code = 'NEW_PROMO' where order_id = 1`),
    )
    await engine['parts'].revisions.check('models', 'orders', {
      kind: 'incremental',
      changedColumns: ['promo_code'],
      partitions: {},
    })
    const fastFwd = await engine['parts'].rollups.refresh()
    expect(fastFwd.fastForwarded).toBe(2)
    expect(fastFwd.patched).toBe(0)
    expect(fastFwd.built).toBe(0)
  })
})
