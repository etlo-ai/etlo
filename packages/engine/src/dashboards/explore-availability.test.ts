import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { runMomentAt } from '../shared/clock.ts'
import type { DashboardDef, QueryResult } from '../shared/types.ts'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'
import { exploreWidget } from './explore-result.ts'
import { timeSeriesEngine } from './explore-time-series-fixtures.ts'
import type { ExploreWidgetResult } from './widgets.ts'

afterEach(cleanup)

describe('explore availability edge cases, caching and filter scoping', () => {
  test('separates cache entries for clipped running preset, explicit full-month span, and running-preset pace-tail cuts (C4)', async () => {
    const engine = await timeSeriesEngine('2026-11-10T12:00:00Z')
    const clipped = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'this_month', grain: 'day' },
      calculation: { kind: 'cumulative' },
    })
    const explicit = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-11-01..2026-11-30', grain: 'day' },
      calculation: { kind: 'cumulative' },
    })
    const paceTail = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    const explicitCompared = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-11-01..2026-11-30', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    const clippedWarm = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'this_month', grain: 'day' },
      calculation: { kind: 'cumulative' },
    })
    const paceTailWarm = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    expect(clipped.widget.result!.rows).toHaveLength(10)
    expect(clipped.widget.cached).toBe(false)
    expect(explicit.widget.result!.rows).toHaveLength(30)
    expect(explicit.widget.cached).toBe(false)
    expect(paceTail.widget.result!.rows).toHaveLength(31)
    expect(paceTail.widget.cached).toBe(false)
    expect(paceTail.comparisonData!.paceTarget).toBe(450)
    expect(explicitCompared.widget.result!.rows).toHaveLength(30)
    expect(explicitCompared.widget.cached).toBe(false)
    expect(explicitCompared.comparisonData!.paceTarget).toBeNull()
    expect(clippedWarm.widget.cached).toBe(true)
    expect(clippedWarm.widget.result!.rows).toHaveLength(10)
    expect(paceTailWarm.widget.cached).toBe(true)
    expect(paceTailWarm.widget.result!.rows).toHaveLength(31)
    expect(paceTailWarm.comparisonData).toEqual(paceTail.comparisonData)
  })

  test('normalizes pre-upgrade cached explore payloads missing comparisonData, rawSeries, comparisonSql, and multipleNumericColumns (C1)', async () => {
    const dashboard: DashboardDef = {
      id: 'legacy',
      title: 'Legacy',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day' },
      ],
      blocks: [
        {
          id: 'rev',
          title: 'Revenue',
          type: 'line',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.sales where {{period: created_at}} group by 1',
          x: 'bucket',
          y: 'revenue',
        },
        {
          id: 'omitted_single',
          title: 'Omitted Single',
          type: 'line',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.sales where {{period: created_at}} group by 1',
          x: 'bucket',
        },
        {
          id: 'omitted_multi',
          title: 'Omitted Multi',
          type: 'line',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue, sum(qty) as units from models.sales where {{period: created_at}} group by 1',
          x: 'bucket',
        },
      ],
    }
    const runLegacyCached = (widgetId: string, result: QueryResult) => {
      const widget = dashboard.blocks.find((block) => block.type !== 'text' && block.id === widgetId)
      if (!widget || widget.type === 'text') throw new Error(`missing widget ${widgetId}`)
      const preUpgradePayload = {
        result,
        sql: 'select 1',
        otherGrouped: false,
      }
      return exploreWidget(
        {
          db: {} as never,
          cache: {
            exploreWidget: async () =>
              ({
                kind: 'ok',
                payload: preUpgradePayload,
                widget: {
                  id: widgetId,
                  result,
                  error: null,
                  cached: true,
                  computedAt: '2026-03-15T00:00:00Z',
                  durationMs: 1,
                  dependencies: [],
                  filters: ['grain', 'period'],
                  grain: 'day',
                  grainFilter: 'grain',
                  comparison: null,
                  breakdown: null,
                  ignoresFilters: false,
                },
              }) as unknown as ExploreWidgetResult<never>,
          },
          revisions: { all: async () => new Map() },
          clock: () => runMomentAt(new Date('2026-03-15T12:00:00Z'), UTC),
          mask: async (texts) => texts,
        },
        dashboard,
        widget,
        { widgetId },
      )
    }

    const singleResult: QueryResult = {
      columns: [
        { name: 'bucket', type: 'DATE', kind: 'date' },
        { name: 'revenue', type: 'DOUBLE', kind: 'number' },
      ],
      rows: [{ bucket: '2026-03-01', revenue: 70 }],
    }
    const multiResult: QueryResult = {
      columns: [
        { name: 'bucket', type: 'DATE', kind: 'date' },
        { name: 'revenue', type: 'DOUBLE', kind: 'number' },
        { name: 'units', type: 'BIGINT', kind: 'number' },
      ],
      rows: [{ bucket: '2026-03-01', revenue: 70, units: 3 }],
    }

    const declaredSingle = await runLegacyCached('rev', singleResult)
    expect(declaredSingle.comparisonData).toBeNull()
    expect(declaredSingle.rawSeries).toBeNull()
    expect(declaredSingle.comparisonSql).toBeNull()
    expect(declaredSingle.widget.error).toBeNull()
    expect(declaredSingle.comparisonAvailability).toEqual({ status: 'available' })

    const omittedSingle = await runLegacyCached('omitted_single', singleResult)
    expect(omittedSingle.widget.error).toBeNull()
    expect(omittedSingle.comparisonAvailability).toEqual({ status: 'available' })

    const omittedMulti = await runLegacyCached('omitted_multi', multiResult)
    expect(omittedMulti.widget.error).toBeNull()
    expect(omittedMulti.comparisonAvailability).toEqual({ status: 'ineligible' })
  })

  test('scopes comparison rewrite to the active period filter and leaves unrelated optional date_range filters untouched (C3)', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'shipments',
      `select * from (values
        (timestamp '2026-02-27 10:00:00', timestamp '2026-02-28 10:00:00', 30),
        (timestamp '2026-02-28 10:00:00', timestamp '2026-03-01 10:00:00', 40),
        (timestamp '2026-03-01 10:00:00', timestamp '2026-03-02 10:00:00', 70),
        (timestamp '2026-03-02 10:00:00', timestamp '2026-03-03 10:00:00', 80)
      ) as t(created_at, shipped_at, amount)`,
    )
    const dashboard: DashboardDef = {
      id: 'two_dates',
      title: 'Two Dates',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-03-01..2026-03-02' },
        { id: 'ship_date', label: 'Ship Date', type: 'date_range', default: 'all_time' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day', follows: 'period' },
      ],
      blocks: [
        {
          id: 'rev',
          title: 'Revenue',
          type: 'line',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.shipments where {{period: created_at}} [[and {{ship_date: shipped_at}}]] group by 1 order by 1',
          x: 'bucket',
          y: 'revenue',
        },
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const compared = await engine.explore(viewer, 'two_dates', {
      widgetId: 'rev',
      filters: { period: '2026-03-01..2026-03-02', ship_date: 'all_time', grain: 'day' },
      comparison: 'previous',
    })
    expect(compared.widget.error).toBeNull()
    expect(compared.comparisonSql).not.toContain('FALSE')
    expect(compared.periodFilterId).toBe('period')
    expect(compared.comparisonData!.points.map((point) => point.comparisonValue)).toEqual([30, 40])
  })

  test('marks top-N limited widgets ineligible for comparison and calculation (C7) and omitted-y multi-numeric widgets ineligible for comparison (SP5)', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'sales',
      `select * from (values
        (timestamp '2026-02-27 10:00:00', 30, 1),
        (timestamp '2026-02-28 10:00:00', 40, 2),
        (timestamp '2026-03-01 10:00:00', 70, 3),
        (timestamp '2026-03-02 10:00:00', 80, 4)
      ) as t(created_at, amount, qty)`,
    )
    const dashboard: DashboardDef = {
      id: 'eligibility_edge',
      title: 'Eligibility Edge',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-03-01..2026-03-02' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day' },
      ],
      blocks: [
        {
          id: 'limited',
          title: 'Limited',
          type: 'bar',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.sales where {{period: created_at}} group by 1 order by 1',
          x: 'bucket',
          y: 'revenue',
          limit: 5,
        },
        {
          id: 'omitted_y_multi',
          title: 'Omitted Y Multi',
          type: 'line',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue, sum(qty) as units from models.sales where {{period: created_at}} group by 1 order by 1',
          x: 'bucket',
        },
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const limited = await engine.explore(viewer, 'eligibility_edge', { widgetId: 'limited' })
    expect(limited.comparisonAvailability).toEqual({ status: 'ineligible' })
    expect(limited.calculationAvailability).toEqual({
      cumulative: { status: 'ineligible' },
      rolling: { status: 'ineligible' },
    })
    await expect(
      engine.explore(viewer, 'eligibility_edge', { widgetId: 'limited', comparison: 'previous' }),
    ).rejects.toThrow(/limit/i)
    await expect(
      engine.explore(viewer, 'eligibility_edge', {
        widgetId: 'limited',
        calculation: { kind: 'cumulative' },
      }),
    ).rejects.toThrow(/limit/i)

    const omittedMulti = await engine.explore(viewer, 'eligibility_edge', { widgetId: 'omitted_y_multi' })
    expect(omittedMulti.widget.cached).toBe(false)
    expect(omittedMulti.comparisonAvailability).toEqual({ status: 'ineligible' })
    const omittedMultiWarm = await engine.explore(viewer, 'eligibility_edge', { widgetId: 'omitted_y_multi' })
    expect(omittedMultiWarm.widget.cached).toBe(true)
    expect(omittedMultiWarm.comparisonAvailability).toEqual({ status: 'ineligible' })

    const omittedMultiCum = await engine.explore(viewer, 'eligibility_edge', {
      widgetId: 'omitted_y_multi',
      calculation: { kind: 'cumulative' },
    })
    expect(omittedMultiCum.widget.cached).toBe(false)
    expect(omittedMultiCum.comparisonAvailability).toEqual({ status: 'ineligible' })
    const omittedMultiCumWarm = await engine.explore(viewer, 'eligibility_edge', {
      widgetId: 'omitted_y_multi',
      calculation: { kind: 'cumulative' },
    })
    expect(omittedMultiCumWarm.widget.cached).toBe(true)
    expect(omittedMultiCumWarm.comparisonAvailability).toEqual({ status: 'ineligible' })

    await expect(
      engine.explore(viewer, 'eligibility_edge', { widgetId: 'omitted_y_multi', comparison: 'previous' }),
    ).rejects.toThrow(/single-series/i)
    await expect(
      engine.explore(viewer, 'eligibility_edge', { widgetId: 'omitted_y_multi', comparison: 'previous' }),
    ).rejects.toThrow(/single-series/i)
  })

  test('does not serve stale multipleNumericColumns from cache when a widget edit changes grainColumn with identical compiled SQL', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'sales',
      `select * from (values
        (timestamp '2026-03-01 10:00:00', 70, 3),
        (timestamp '2026-03-02 10:00:00', 80, 4)
      ) as t(bucket, amount, qty)`,
    )
    const dashboardFor = (bucketExpr: string): DashboardDef => ({
      id: 'grain_col_cache',
      title: 'Grain Column Cache',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-03-01..2026-03-02' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day' },
      ],
      blocks: [
        {
          id: 'rev',
          title: 'Revenue',
          type: 'line',
          sql: `select sum(qty) as units, ${bucketExpr} as bucket, sum(amount) as revenue from models.sales where {{period: bucket}} group by 2 order by 2`,
        },
      ],
    })
    expect(
      (await engine.saveDashboard(owner, dashboardFor('date_trunc({{grain}}, local_time(bucket))'))).result
        .saved,
    ).toBe(true)

    const initial = await engine.explore(viewer, 'grain_col_cache', { widgetId: 'rev' })
    expect(initial.widget.cached).toBe(false)
    expect(initial.comparisonAvailability).toEqual({ status: 'available' })

    expect((await engine.saveDashboard(owner, dashboardFor('{{grain: bucket}}'))).result.saved).toBe(true)

    const afterEdit = await engine.explore(viewer, 'grain_col_cache', { widgetId: 'rev' })
    expect(afterEdit.comparisonAvailability).toEqual({ status: 'ineligible' })
    expect(afterEdit.widget.cached).toBe(false)
    const afterEditWarm = await engine.explore(viewer, 'grain_col_cache', { widgetId: 'rev' })
    expect(afterEditWarm.widget.cached).toBe(true)
    expect(afterEditWarm.comparisonAvailability).toEqual({ status: 'ineligible' })
  })
})
