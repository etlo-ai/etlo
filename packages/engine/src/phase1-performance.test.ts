import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { DEFAULT_COMPACTION_THRESHOLDS, needsCompaction } from './db/warehouse-compaction.ts'
import type { DashboardDef } from './shared/types.ts'
import { cleanup, duckdbOf, onCleanup, openTestEngine, owner, until } from './testing/harness.ts'

afterEach(cleanup)

async function seedOrdersEngine() {
  const engine = await openTestEngine({ blank: true })
  await duckdbOf(engine).write((conn) =>
    conn.run(`
      create schema raw;
      create table raw.orders (
        id integer,
        order_date date,
        revenue double,
        cost double,
        country varchar,
        coupon varchar
      );
      insert into raw.orders values
        (1, current_date - interval 45 day, 100, 40, 'US', 'SAVE10'),
        (2, current_date - interval 15 day, 200, 80, 'US', null),
        (3, current_date - interval 5 day, 300, 120, 'DE', null),
        (4, current_date - interval 2 day, 400, 160, 'UK', 'VIP20');
    `),
  )
  await engine['revisions'].check('raw', 'orders')
  await engine.saveModel(
    owner,
    'orders',
    'select id, order_date, revenue, cost, country, coupon from raw.orders',
    {
      timeColumn: 'order_date',
      dimensions: { country: { label: 'Country' }, coupon: { label: 'Coupon' } },
    },
  )
  return engine
}

describe('Phase 1 performance & quality improvements', () => {
  test('all_time metric KPI exposes all-time comparison sentinel so live values do not break', async () => {
    const engine = await seedOrdersEngine()
    await engine.saveMetric(owner, { id: 'revenue', label: 'Revenue', model: 'orders', sql: 'sum(revenue)' })
    const dashboard: DashboardDef = {
      id: 'exec',
      title: 'Exec',
      filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' }],
      blocks: [
        { id: 'rev_kpi', title: 'Revenue', type: 'kpi', metric: 'revenue' },
        { id: 'headline', type: 'text', markdown: 'Total {{rev_kpi.value}} ({{rev_kpi.change}})' },
      ],
    }
    const saved = await engine.saveDashboard(owner, dashboard)
    expect(saved.result.saved).toBe(true)
    const allTime = await engine.dashboard(owner, 'exec', { period: 'all_time' })
    const kpi = allTime.widgets.find((w) => w.id === 'rev_kpi')
    expect(kpi?.error).toBeNull()
    expect(kpi?.comparison).toEqual({ kind: 'previous', from: null, to: null })
  })

  test('short-table-height lint warns on height: short tables and unused-wide-columns respects declared dimensions', async () => {
    const engine = await seedOrdersEngine()
    await engine.saveMetric(owner, { id: 'revenue', label: 'Revenue', model: 'orders', sql: 'sum(revenue)' })
    const dashboard: DashboardDef = {
      id: 'tables_dash',
      title: 'Tables',
      blocks: [
        {
          id: 'sql_short',
          title: 'SQL Short',
          type: 'table',
          height: 'short',
          sql: 'select country, sum(revenue) as rev from models.orders group by 1',
        },
        {
          id: 'metric_short',
          title: 'Metric Short',
          type: 'table',
          height: 'short',
          metric: 'revenue',
          breakdown: 'country',
        },
      ],
    }
    const warnings = await engine.lintDashboard(owner, dashboard)
    const shortWarnings = warnings.filter((w) => w.code === 'short-table-height')
    expect(shortWarnings).toHaveLength(2)

    await engine.saveDashboard(owner, {
      id: 'dim_board',
      title: 'Dim Board',
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select sum(revenue) as value from models.orders' }],
    })
    const modelWarnings = await engine.lintModelSql(owner, {
      name: 'orders',
      sql: 'select id, order_date, revenue, cost, country, coupon from raw.orders',
      builtRows: 500_000,
    })
    const wide = modelWarnings.find((w) => w.code === 'unused-wide-columns')
    expect(wide?.message ?? '').not.toContain('country')
    expect(wide?.message ?? '').not.toContain('coupon')
  })

  test('saveModels builds upstream and downstream models in a single pass', async () => {
    const engine = await seedOrdersEngine()
    const stageSpy = spyOn(duckdbOf(engine), 'stageModel')
    onCleanup(() => stageSpy.mockRestore())

    await engine.saveModels(owner, [
      {
        name: 'orders',
        sql: 'select id, order_date, revenue, cost, revenue - cost as margin, country, coupon from raw.orders',
        timeColumn: 'order_date',
      },
      {
        name: 'country_summary',
        sql: 'select country, sum(margin) as total_margin from models.orders group by 1',
      },
    ])

    const builtNames = stageSpy.mock.calls.map(([name]) => name)
    expect(builtNames.filter((n) => n === 'orders')).toHaveLength(1)
    expect(builtNames.filter((n) => n === 'country_summary')).toHaveLength(1)

    const summary = await engine.query(owner, 'select sum(total_margin) as m from models.country_summary')
    expect(summary.rows).toEqual([{ m: 600 }])
  })

  test('needsCompaction triggers on >= 512 MiB free bytes even below 35% free ratio', () => {
    const fiftyMillionWarehouse = {
      blockSizeBytes: 262_144,
      totalBlocks: 13_300,
      usedBlocks: 8_755,
      freeBlocks: 4_545,
      totalBytes: 13_300 * 262_144,
      usedBytes: 8_755 * 262_144,
      freeBytes: 4_545 * 262_144,
      freeRatio: 4_545 / 13_300,
    }
    expect(fiftyMillionWarehouse.freeRatio).toBeLessThan(DEFAULT_COMPACTION_THRESHOLDS.minFreeRatio)
    expect(needsCompaction(fiftyMillionWarehouse, DEFAULT_COMPACTION_THRESHOLDS)).toBe(true)

    const smallWarehouse = {
      blockSizeBytes: 262_144,
      totalBlocks: 1_000,
      usedBlocks: 700,
      freeBlocks: 300,
      totalBytes: 1_000 * 262_144,
      usedBytes: 700 * 262_144,
      freeBytes: 300 * 262_144,
      freeRatio: 0.3,
    }
    expect(needsCompaction(smallWarehouse, DEFAULT_COMPACTION_THRESHOLDS)).toBe(false)
  })

  test('queryMetricBatch fuses same-grain direct metrics into one DuckDB scan and caches individually', async () => {
    const engine = await seedOrdersEngine()
    await engine.saveMetric(owner, { id: 'revenue', label: 'Revenue', model: 'orders', sql: 'sum(revenue)' })
    await engine.saveMetric(owner, { id: 'cost', label: 'Cost', model: 'orders', sql: 'sum(cost)' })
    await engine.saveMetric(owner, {
      id: 'order_count',
      label: 'Orders',
      model: 'orders',
      sql: 'count(*)',
    })

    const selectSpy = spyOn(duckdbOf(engine), 'select')
    onCleanup(() => selectSpy.mockRestore())

    const batch = await engine.queryMetricBatch(owner, [
      { metric: 'revenue', period: 'all_time', grain: null },
      { metric: 'cost', period: 'all_time', grain: null },
      { metric: 'order_count', period: 'all_time', grain: null },
    ])
    expect(batch.results.every((item) => item.ok)).toBe(true)
    expect(batch.results.map((item) => (item.ok ? item.result.rows[0]?.value : null))).toEqual([1000, 400, 4])
    const dataQueries = selectSpy.mock.calls.filter(([sql]) => !sql.includes('where false'))
    expect(dataQueries).toHaveLength(1)

    selectSpy.mockClear()
    const cachedSingle = await engine.queryMetric(owner, {
      metric: 'cost',
      period: 'all_time',
      grain: null,
    })
    expect(cachedSingle.cached).toBe(true)
    expect(cachedSingle.rows).toEqual([{ value: 400 }])
    expect(selectSpy).not.toHaveBeenCalled()
  })

  test('speculative idle all_time pre-warming warms all_time cut and cancels cleanly on filter switch', async () => {
    const engine = await seedOrdersEngine()
    const dashboard: DashboardDef = {
      id: 'prewarm_dash',
      title: 'Prewarm',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        { id: 'country', label: 'Country', type: 'select', options: ['US', 'DE', 'UK'] },
      ],
      blocks: [
        {
          id: 'rev',
          title: 'Revenue',
          type: 'kpi',
          sql: 'select sum(revenue) as value from models.orders where {{period: order_date}} [[and {{country: country}}]]',
        },
      ],
    }
    const saved = await engine.saveDashboard(owner, dashboard)
    expect(saved.result.saved).toBe(true)
    const opened = await engine.streamDashboard(owner, 'prewarm_dash', {
      filters: { period: 'last_30_days' },
    })
    await opened.streamWidgets(() => {})

    const selectSpy = spyOn(duckdbOf(engine), 'select')
    onCleanup(() => selectSpy.mockRestore())

    const streamCache = engine['dashboardRuntime']['streamCache']
    await until(
      () => {
        for (const key of streamCache['snapshots'].keys()) {
          if (key.includes('all_time')) return true
        }
        return false
      },
      Boolean,
      3_000,
    )

    const getSnapshotSpy = spyOn(streamCache, 'getSnapshot')
    onCleanup(() => getSnapshotSpy.mockRestore())
    selectSpy.mockClear()
    const allTimeStream = await engine.streamDashboard(owner, 'prewarm_dash', {
      filters: { period: 'all_time' },
    })
    expect(getSnapshotSpy.mock.results.some((r) => r.value !== undefined)).toBe(true)
    expect(allTimeStream.prebuiltNdjson).toBeDefined()
    expect(allTimeStream.meta.widgets[0]?.result?.rows).toEqual([{ value: 1000 }])
    expect(selectSpy).not.toHaveBeenCalled()
  })

  test('saveModels re-validates pure-metadata downstream sidecars when an upstream edit drops a column', async () => {
    const engine = await seedOrdersEngine()
    await engine.saveModel(owner, 'orders_view', 'select * from models.orders', {
      timeColumn: 'order_date',
      dimensions: { country: { label: 'Country' } },
    })
    await expect(
      engine.saveModels(owner, [
        { name: 'orders', sql: 'select id, revenue, order_date from raw.orders', timeColumn: 'order_date' },
        {
          name: 'orders_view',
          sql: 'select * from models.orders',
          timeColumn: 'order_date',
          dimensions: { country: { label: 'Country' }, coupon: { label: 'Coupon' } },
        },
      ]),
    ).rejects.toThrow()
    const after = await engine.modelList(owner)
    expect(after.find((m) => m.name === 'orders')?.sql).toContain('country')
  })

  test('catalog with profiles returns date ranges, low-cardinality values, null rates, and caches by revision', async () => {
    const engine = await seedOrdersEngine()
    const selectSpy = spyOn(duckdbOf(engine), 'select')
    onCleanup(() => selectSpy.mockRestore())

    const first = await engine.catalog(owner, { profiles: true })
    const orders = first.find((entry) => entry.table === 'models.orders')
    expect(orders?.profile?.dateRanges?.order_date).toBeDefined()
    expect(orders?.profile?.topValues?.country).toEqual(['US', 'DE', 'UK'])
    expect(orders?.profile?.nullRates?.coupon).toBe(0.5)
    expect(selectSpy.mock.calls.length).toBeGreaterThan(0)

    selectSpy.mockClear()
    const second = await engine.catalog(owner, { profiles: true })
    expect(second.find((entry) => entry.table === 'models.orders')?.profile).toEqual(orders?.profile)
    expect(selectSpy).not.toHaveBeenCalled()
  })
})
