import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../engine.ts'
import type { DashboardDef, DashboardFilter } from '../shared/types.ts'
import { cleanup, metaOf, openTestEngine, owner, viewer, workspaceOf } from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'

afterEach(cleanup)

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
  { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US', 'APAC'] },
]

async function ordersEngine() {
  const engine = await openTestEngine()
  await engine.saveModel(
    owner,
    'orders',
    `select * from (values
      (1, timestamp '2026-01-10 10:00:00', 100, 1, 'pro', 'EMEA', 'web', true),
      (2, timestamp '2026-01-20 10:00:00', 200, 2, 'starter', 'US', 'direct', false),
      (3, timestamp '2026-02-10 10:00:00', 300, 1, 'pro', 'EMEA', 'partner', true),
      (4, timestamp '2026-02-15 10:00:00', 400, 2, 'enterprise', 'APAC', null, true),
      (5, timestamp '2026-03-05 10:00:00', 500, 3, 'pro', 'US', 'web', false),
      (6, timestamp '2026-03-18 10:00:00', 600, 1, 'starter', 'EMEA', 'null', true)
    ) as t(id, created_at, amount, tier, plan, region, channel, is_vip)`,
  )
  return engine
}

function cachedRefs(engine: Engine): string[] {
  return metaOf(engine).widgetCache.refs()
}

describe('explore result route — narrowings and narrowable point parts', () => {
  test('narrows rows by string, number, boolean, null and "null", replaces duplicate column narrowings, and refuses without rows or unknown column', async () => {
    const engine = await ordersEngine()
    const dashboard: DashboardDef = {
      id: 'narrow_test',
      title: 'Narrow Test',
      filters: FILTERS,
      blocks: [
        w('rev', 'bar', {
          rows: 'select id, created_at, amount, tier, plan, region, channel, is_vip from models.orders where {{period: created_at}} [[and region in {{region}}]]',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as bd, sum(amount) as revenue from rows group by all order by 1, 2',
          x: 'bucket',
          y: 'revenue',
          series: 'bd',
          breakdowns: [{ column: 'plan' }, { column: 'region' }, { column: 'channel' }],
          breakdown: 'plan',
        }),
        w('no_rows', 'bar', {
          sql: 'select region, sum(amount) as revenue from models.orders group by 1 order by 1',
          x: 'region',
          y: 'revenue',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const onlyEmea = await engine.explore(viewer, 'narrow_test', {
      widgetId: 'rev',
      breakdown: 'plan',
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(onlyEmea.widget.error).toBeNull()
    expect(onlyEmea.narrowings).toEqual([{ column: 'region', value: 'EMEA' }])
    const emeaTotal = onlyEmea.widget.result!.rows.reduce((sum, r) => sum + Number(r.revenue), 0)
    expect(emeaTotal).toBe(1000)
    expect(onlyEmea.sql).toContain('"region" = \'EMEA\'')
    expect(onlyEmea.sql).not.toContain('$p')

    const replaced = await engine.explore(viewer, 'narrow_test', {
      widgetId: 'rev',
      breakdown: 'plan',
      narrowings: [
        { column: 'region', value: 'EMEA' },
        { column: 'REGION', value: 'US' },
      ],
    })
    expect(replaced.narrowings).toEqual([{ column: 'region', value: 'US' }])
    const usTotal = replaced.widget.result!.rows.reduce((sum, r) => sum + Number(r.revenue), 0)
    expect(usTotal).toBe(700)

    const byNull = await engine.explore(viewer, 'narrow_test', {
      widgetId: 'rev',
      breakdown: 'region',
      narrowings: [{ column: 'channel', value: null }],
    })
    expect(byNull.widget.result!.rows).toHaveLength(1)
    expect(byNull.widget.result!.rows[0]!.bd).toBe('APAC')
    expect(byNull.widget.result!.rows[0]!.revenue).toBe(400)
    expect(byNull.sql).toContain('"channel" IS NULL')

    const byNullText = await engine.explore(viewer, 'narrow_test', {
      widgetId: 'rev',
      breakdown: 'region',
      narrowings: [{ column: 'channel', value: 'null' }],
    })
    expect(byNullText.widget.result!.rows).toHaveLength(1)
    expect(byNullText.widget.result!.rows[0]!.bd).toBe('EMEA')
    expect(byNullText.widget.result!.rows[0]!.revenue).toBe(600)
    expect(byNullText.sql).toContain('"channel" = \'null\'')

    const byNumberAndBool = await engine.explore(viewer, 'narrow_test', {
      widgetId: 'rev',
      breakdown: null,
      narrowings: [
        { column: 'tier', value: 1 },
        { column: 'is_vip', value: true },
      ],
    })
    const numBoolTotal = byNumberAndBool.widget.result!.rows.reduce((sum, r) => sum + Number(r.revenue), 0)
    expect(numBoolTotal).toBe(1000)
    expect(byNumberAndBool.sql).toContain('"tier" = 1')
    expect(byNumberAndBool.sql).toContain('"is_vip" = TRUE')

    const emptyOnNoRows = await engine.explore(viewer, 'narrow_test', {
      widgetId: 'no_rows',
      narrowings: [],
    })
    expect(emptyOnNoRows.widget.error).toBeNull()

    await expect(
      engine.explore(viewer, 'narrow_test', {
        widgetId: 'no_rows',
        narrowings: [{ column: 'region', value: 'EMEA' }],
      }),
    ).rejects.toThrow(/does not state its rows/i)

    await expect(
      engine.explore(viewer, 'narrow_test', {
        widgetId: 'rev',
        narrowings: [{ column: 'not_a_column', value: 'EMEA' }],
      }),
    ).rejects.toThrow(
      'Cannot narrow by column "not_a_column": it is not a column in rows (rows selects: id, created_at, amount, tier, plan, region, channel, is_vip); narrow by one of those, or select "not_a_column" in rows',
    )
  })

  test('reports narrowable point parts accurately across categories, pivots, KPIs, sparklines and tables', async () => {
    const engine = await ordersEngine()
    const baseRows = 'select id, created_at, amount, plan, region from models.orders'
    const dashboard: DashboardDef = {
      id: 'parts_test',
      title: 'Parts Test',
      filters: FILTERS,
      blocks: [
        w('cat_bar', 'bar', {
          rows: baseRows,
          sql: 'select region, sum(amount) as revenue from rows group by 1 order by 1',
          x: 'region',
          y: 'revenue',
        }),
        w('pivot_cells', 'pivot', {
          rows: baseRows,
          sql: 'select region, plan, sum(amount) as revenue from rows group by 1, 2 order by 1, 2',
          x: 'region',
          series: 'plan',
          y: 'revenue',
        }),
        w('kpi_single', 'kpi', {
          rows: baseRows,
          sql: 'select sum(amount) as value from rows',
        }),
        w('kpi_grain', 'kpi', {
          rows: baseRows,
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as value from rows group by 1 order by 1',
        }),
        w('kpi_manual_spark', 'kpi', {
          rows: baseRows,
          sql: "select date_trunc('month', created_at) as bucket, sum(amount) as value from rows group by 1 order by 1",
        }),
        w('raw_table', 'table', {
          rows: baseRows,
          sql: 'select id, amount from rows order by id',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const cat = await engine.explore(viewer, 'parts_test', { widgetId: 'cat_bar' })
    expect(cat.narrowable).toEqual({
      x: { kind: 'column', column: 'region' },
      series: null,
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    })

    const pivot = await engine.explore(viewer, 'parts_test', { widgetId: 'pivot_cells' })
    expect(pivot.narrowable).toEqual({
      x: { kind: 'column', column: 'region' },
      series: { kind: 'column', column: 'plan' },
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    })

    const kpiSingle = await engine.explore(viewer, 'parts_test', { widgetId: 'kpi_single' })
    expect(kpiSingle.narrowable).toEqual({
      x: null,
      series: null,
      kpi: 'all',
      rowsBehind: true,
      comparisonRows: null,
    })
    expect(kpiSingle.types).toEqual(['kpi'])

    const kpiGrain = await engine.explore(viewer, 'parts_test', { widgetId: 'kpi_grain' })
    expect(kpiGrain.narrowable).toEqual({
      x: { kind: 'bucket', column: 'created_at' },
      series: null,
      kpi: 'last-bucket',
      rowsBehind: true,
      comparisonRows: null,
    })

    const kpiManual = await engine.explore(viewer, 'parts_test', { widgetId: 'kpi_manual_spark' })
    expect(kpiManual.narrowable).toEqual({
      x: null,
      series: null,
      kpi: null,
      rowsBehind: false,
      comparisonRows: null,
    })

    const table = await engine.explore(viewer, 'parts_test', { widgetId: 'raw_table' })
    expect(table.narrowable).toEqual({
      x: null,
      series: null,
      kpi: null,
      rowsBehind: false,
      comparisonRows: null,
    })
  })
})

describe('explore result route — cache isolation, ignoresFilters and failing widgets', () => {
  test('caches explore cuts under their own scope, never evicts dashboard cache variants, and cleans up on dashboard delete', async () => {
    const engine = await ordersEngine()
    await engine.saveModel(
      owner,
      'many_items',
      `select i as id, timestamp '2026-01-10 00:00:00' as created_at, i * 10 as amount, 'c' || i as code
       from range(1, 26) t(i)`,
    )
    const dashboard: DashboardDef = {
      id: 'cache_iso',
      title: 'Cache Isolation',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
        { id: 'min_amt', label: 'Min', type: 'number', default: 0 },
      ],
      blocks: [
        w('rev', 'bar', {
          rows: 'select id, created_at, amount, code from models.many_items where amount >= {{min_amt}}',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as c, sum(amount) as revenue from rows group by all order by 1, 2',
          x: 'bucket',
          y: 'revenue',
          series: 'c',
          breakdowns: [{ column: 'code' }],
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const dashDefault = await engine.dashboard(viewer, 'cache_iso')
    expect(dashDefault.widgets[0]!.error).toBeNull()
    const dashVariant = await engine.dashboard(viewer, 'cache_iso', { min_amt: 50 })
    expect(dashVariant.widgets[0]!.cached).toBe(false)

    const firstTop5 = await engine.explore(viewer, 'cache_iso', {
      widgetId: 'rev',
      breakdown: 'code',
      filters: { min_amt: 10 },
    })
    expect(firstTop5.widget.cached).toBe(false)
    expect(firstTop5.otherGrouped).toBe(true)
    expect(firstTop5.sql).toContain("ELSE 'Other'")

    const secondTop5 = await engine.explore(viewer, 'cache_iso', {
      widgetId: 'rev',
      breakdown: 'code',
      filters: { min_amt: 10 },
    })
    expect(secondTop5.widget.cached).toBe(true)
    expect(secondTop5.otherGrouped).toBe(true)
    expect(secondTop5.sql).toBe(firstTop5.sql)
    expect(secondTop5.widget.result).toEqual(firstTop5.widget.result)

    for (let i = 1; i <= 25; i++) {
      await engine.explore(viewer, 'cache_iso', {
        widgetId: 'rev',
        breakdown: 'code',
        narrowings: [{ column: 'id', value: i }],
      })
    }

    const refs = cachedRefs(engine)
    expect(refs.some((ref) => ref === 'cache_iso/rev')).toBe(true)
    expect(refs.filter((ref) => ref.startsWith('cache_iso/rev#'))).toHaveLength(1)
    expect(refs.filter((ref) => ref.startsWith('explore:cache_iso/rev#')).length).toBeLessThanOrEqual(20)

    const dashVariantAfter = await engine.dashboard(viewer, 'cache_iso', { min_amt: 50 })
    expect(dashVariantAfter.widgets[0]!.cached).toBe(true)

    const narrowedTop5 = await engine.explore(viewer, 'cache_iso', {
      widgetId: 'rev',
      breakdown: 'code',
      narrowings: [{ column: 'amount', value: 10 }],
    })
    expect(narrowedTop5.otherGrouped).toBe(false)
    expect(narrowedTop5.widget.result!.rows).toEqual([
      { bucket: '2026-01-01 00:00:00', c: 'c1', revenue: 10 },
    ])

    await engine.deleteDashboard(owner, 'cache_iso')
    expect(cachedRefs(engine).filter((ref) => ref.includes('cache_iso'))).toEqual([])
  })

  test('ranks the five largest by the measure the widget names now, after a save changed its y', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'many_items',
      `select * from (values
        (timestamp '2026-01-10 00:00:00', 'c1', 10, 90),
        (timestamp '2026-01-10 00:00:00', 'c2', 20, 80),
        (timestamp '2026-01-10 00:00:00', 'c3', 30, 70),
        (timestamp '2026-01-10 00:00:00', 'c4', 40, 60),
        (timestamp '2026-01-10 00:00:00', 'c5', 50, 50),
        (timestamp '2026-01-10 00:00:00', 'c6', 60, 40),
        (timestamp '2026-01-10 00:00:00', 'c7', 70, 30)
      ) as t(created_at, code, amount, units)`,
    )
    const rankedBy = (y: string): DashboardDef => ({
      id: 'ranked_by_y',
      title: 'Ranked By Y',
      filters: FILTERS,
      blocks: [
        w('rev', 'bar', {
          rows: 'select created_at, code, amount, units from models.many_items where {{period: created_at}}',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as c, sum(amount) as revenue, sum(units) as units from rows group by all order by 1, 2',
          x: 'bucket',
          y,
          series: 'c',
          breakdowns: [{ column: 'code' }],
        }),
      ],
    })
    const keptSeries = async () => {
      const explored = await engine.explore(viewer, 'ranked_by_y', { widgetId: 'rev', breakdown: 'code' })
      return [...new Set(explored.widget.result!.rows.map((r) => String(r.c)))].sort()
    }

    expect((await engine.saveDashboard(owner, rankedBy('revenue'))).result.saved).toBe(true)
    expect(await keptSeries()).toEqual(['Other', 'c3', 'c4', 'c5', 'c6', 'c7'])

    expect((await engine.saveDashboard(owner, rankedBy('units'))).result.saved).toBe(true)
    expect(await keptSeries()).toEqual(['Other', 'c1', 'c2', 'c3', 'c4', 'c5'])
  })

  test('ignoresFilters evaluates on filter defaults regardless of sent filters while still honoring breakdown and narrowings', async () => {
    const engine = await ordersEngine()
    const dashboard: DashboardDef = {
      id: 'ignore_test',
      title: 'Ignore Filters',
      filters: [
        { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'US', 'APAC'], default: 'EMEA' },
      ],
      blocks: [
        w('fixed', 'bar', {
          rows: 'select id, amount, plan, region from models.orders where region = {{region}}',
          sql: 'select region, {{breakdown}} as p, sum(amount) as revenue from rows group by 1, 2 order by 1, 2',
          x: 'region',
          y: 'revenue',
          series: 'p',
          breakdowns: [{ column: 'plan' }],
          ignoresFilters: true,
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const explored = await engine.explore(viewer, 'ignore_test', {
      widgetId: 'fixed',
      filters: { region: 'US' },
      breakdown: 'plan',
      narrowings: [{ column: 'plan', value: 'pro' }],
    })
    expect(explored.widget.error).toBeNull()
    expect(explored.widget.ignoresFilters).toBe(true)
    expect(explored.widget.filters).toEqual([])
    expect(explored.widget.result!.rows).toEqual([{ region: 'EMEA', p: 'pro', revenue: 400 }])
  })

  test('partial ignoresFilters in explore honors non-ignored filters, pins ignored filters, and gates periodFilterId/comparison', async () => {
    const engine = await ordersEngine()
    const dashboard: DashboardDef = {
      id: 'partial_ignore_explore',
      title: 'Partial Ignore Explore',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
        { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'US', 'APAC'], default: 'EMEA' },
      ],
      blocks: [
        w('fixed_period', 'line', {
          rows: 'select id, created_at, amount, plan, region from models.orders where {{period: created_at}} and region = {{region}}',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from rows group by 1 order by 1',
          x: 'bucket',
          y: 'revenue',
          ignoresFilters: ['period'],
        }),
        w('fixed_region', 'line', {
          rows: 'select id, created_at, amount, plan, region from models.orders where {{period: created_at}} and region = {{region}}',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from rows group by 1 order by 1',
          x: 'bucket',
          y: 'revenue',
          ignoresFilters: ['region'],
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const fixedPeriod = await engine.explore(viewer, 'partial_ignore_explore', {
      widgetId: 'fixed_period',
      filters: { period: '2026-02-01..2026-02-28', region: 'US' },
    })
    expect(fixedPeriod.widget.error).toBeNull()
    expect(fixedPeriod.widget.ignoresFilters).toEqual(['period'])
    expect(fixedPeriod.widget.filters).toEqual(['grain', 'region'])
    expect(fixedPeriod.periodFilterId).toBeNull()
    expect(fixedPeriod.comparisonAvailability).toEqual({ status: 'ineligible' })
    expect(fixedPeriod.widget.result?.rows).toHaveLength(2)

    const fixedRegion = await engine.explore(viewer, 'partial_ignore_explore', {
      widgetId: 'fixed_region',
      filters: { period: '2026-02-01..2026-02-28', region: 'US' },
    })
    expect(fixedRegion.widget.error).toBeNull()
    expect(fixedRegion.widget.ignoresFilters).toEqual(['region'])
    expect(fixedRegion.widget.filters).toEqual(['grain', 'period'])
    expect(fixedRegion.periodFilterId).toBe('period')
    expect(fixedRegion.comparisonAvailability).toEqual({ status: 'available' })
    expect(fixedRegion.widget.result?.rows).toHaveLength(1)
  })

  test('reports a failing widget query error in explore just like on the dashboard', async () => {
    const engine = await ordersEngine()
    await workspaceOf(engine).saveDashboard({
      id: 'broken_explore',
      title: 'Broken',
      blocks: [
        w('bad', 'kpi', {
          sql: "select 'not-a-number'::integer as value",
        }),
      ],
    })

    const explored = await engine.explore(viewer, 'broken_explore', { widgetId: 'bad' })
    expect(explored.widget.result).toBeNull()
    expect(explored.widget.error).toContain('Could not convert string')
    expect(explored.types).toEqual([])
  })
})
