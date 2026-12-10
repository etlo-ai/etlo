import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef } from '../shared/types.ts'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'

afterEach(cleanup)

async function setupDerivedExploreEngine() {
  const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1,  date '2026-01-10', 'EMEA', 'pro',     'alice', true,  100.0),
      (2,  date '2026-01-15', 'EMEA', 'starter', 'bob',   true,  200.0),
      (3,  date '2026-01-20', 'EMEA', 'pro',     'alice', false, 999.0),
      (4,  date '2026-01-22', 'US',   'pro',     'carol', true,  400.0),
      (5,  date '2026-01-25', null,   'pro',     'dave',  true,  50.0),
      (6,  date '2026-02-05', 'EMEA', 'pro',     'alice', true,  600.0),
      (7,  date '2026-02-12', 'US',   'starter', 'carol', true,  300.0)
    ) t(id, closed_at, region, tier, owner, is_won, amount)`,
    {
      timeColumn: 'closed_at',
      dimensions: {
        region: { label: 'Region' },
        plan: { label: 'Plan', column: 'tier' },
        owner: { label: 'Owner' },
      },
    },
  )
  await engine.saveModel(
    owner,
    'ad_spend_daily',
    `select * from (values
      (101, date '2026-01-08', 'EMEA', 'pro',     'google', true,  50.0),
      (102, date '2026-01-14', 'EMEA', 'starter', 'meta',   true,  100.0),
      (103, date '2026-01-18', 'EMEA', 'pro',     'google', false, 500.0),
      (104, date '2026-01-21', 'US',   'pro',     'google', true,  200.0),
      (105, date '2026-01-26', null,   'pro',     'meta',   true,  25.0),
      (106, date '2026-02-06', 'EMEA', 'pro',     'google', true,  150.0),
      (107, date '2026-02-14', 'US',   'starter', 'meta',   true,  100.0)
    ) t(spend_id, spend_date, geo_region, plan_tier, channel, is_billable, spend)`,
    {
      timeColumn: 'spend_date',
      dimensions: {
        region: { label: 'Region', column: 'geo_region' },
        plan: { label: 'Plan', column: 'plan_tier' },
        channel: { label: 'Channel' },
      },
    },
  )
  await engine.saveMetric(owner, {
    id: 'won_revenue',
    label: 'Won Revenue',
    model: 'deals',
    sql: 'sum(amount)',
    rows: 'is_won',
    defaultPeriod: '2026-01-01..2026-02-28',
    defaultGrain: 'month',
  })
  await engine.saveMetric(owner, {
    id: 'ad_spend',
    label: 'Ad Spend',
    model: 'ad_spend_daily',
    sql: 'sum(spend)',
    rows: 'is_billable',
    defaultPeriod: '2026-01-01..2026-02-28',
    defaultGrain: 'month',
  })
  await engine.saveMetric(owner, {
    id: 'roas',
    label: 'ROAS',
    metrics: { rev: 'won_revenue', spend: 'ad_spend' },
    sql: 'rev / nullif(spend, 0)',
    defaultPeriod: '2026-01-01..2026-02-28',
    defaultGrain: 'month',
  })
  const dashboard: DashboardDef = {
    id: 'marketing',
    title: 'Marketing',
    filters: [
      { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-02-28' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
    ],
    blocks: [
      { id: 'roas_line', title: 'ROAS Over Time', type: 'line', metric: 'roas' },
      { id: 'roas_kpi', title: 'ROAS KPI', type: 'kpi', metric: 'roas' },
      {
        id: 'roas_by_region',
        title: 'ROAS by Region',
        type: 'bar',
        metric: 'roas',
        grain: null,
        breakdown: 'region',
      },
      { id: 'rev_spend', title: 'Revenue vs Spend', type: 'bar', metrics: ['won_revenue', 'ad_spend'] },
    ],
  }
  expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)
  return engine
}

describe('derived and multi-metric shared-dimension narrowing and Explore metadata', () => {
  test('exposes hasRows, shared rowsColumns, rowsLegs, narrowable parts, and dashboard rowsBehind flag', async () => {
    const engine = await setupDerivedExploreEngine()

    const dash = await engine.dashboard(viewer, 'marketing', {})
    const byId = new Map(dash.widgets.map((w) => [w.id, w]))
    expect(byId.get('roas_line')?.rowsBehind).toBe(true)
    expect(byId.get('roas_kpi')?.rowsBehind).toBe(true)
    expect(byId.get('roas_by_region')?.rowsBehind).toBe(true)
    expect(byId.get('rev_spend')?.rowsBehind).toBe(true)

    const line = await engine.explore(viewer, 'marketing', {
      widgetId: 'roas_line',
      breakdown: 'region',
    })
    expect(line.widget.error).toBeNull()
    expect(line.hasRows).toBe(true)
    expect(line.rowsColumns).toEqual(['plan', 'region'])
    expect(line.rowsLegs).toEqual([
      { id: 'won_revenue', label: 'Won Revenue', model: 'deals' },
      { id: 'ad_spend', label: 'Ad Spend', model: 'ad_spend_daily' },
    ])
    expect(line.narrowable).toEqual({
      x: { kind: 'bucket', column: 'period' },
      series: { kind: 'breakdown', column: 'region' },
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    })

    const kpi = await engine.explore(viewer, 'marketing', {
      widgetId: 'roas_kpi',
      filters: { period: '2026-02-01..2026-02-28' },
    })
    expect(kpi.hasRows).toBe(true)
    expect(kpi.rowsColumns).toEqual(['plan', 'region'])
    expect(kpi.rowsLegs).toHaveLength(2)
    expect(kpi.narrowable).toEqual({
      x: null,
      series: null,
      kpi: 'all',
      rowsBehind: true,
      comparisonRows: 'previous',
    })

    const categorical = await engine.explore(viewer, 'marketing', { widgetId: 'roas_by_region' })
    expect(categorical.narrowable).toEqual({
      x: { kind: 'column', column: 'region' },
      series: null,
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    })

    const multi = await engine.explore(viewer, 'marketing', { widgetId: 'rev_spend' })
    expect(multi.hasRows).toBe(true)
    expect(multi.rowsColumns).toEqual(['plan', 'region'])
    expect(multi.rowsLegs).toEqual([
      { id: 'won_revenue', label: 'Won Revenue', model: 'deals' },
      { id: 'ad_spend', label: 'Ad Spend', model: 'ad_spend_daily' },
    ])
    expect(multi.narrowable.rowsBehind).toBe(true)

    const standalone = await engine.exploreMetric(viewer, 'roas', { breakdown: 'region' })
    expect(standalone.hasRows).toBe(true)
    expect(standalone.rowsColumns).toEqual(['plan', 'region'])
    expect(standalone.rowsLegs).toEqual([
      { id: 'won_revenue', label: 'Won Revenue', model: 'deals' },
      { id: 'ad_spend', label: 'Ad Spend', model: 'ad_spend_daily' },
    ])
    expect(standalone.narrowable.rowsBehind).toBe(true)
  })

  test('narrows derived and multi-metric queries across every leg using physical column mappings, including null, KPI comparison, and time-series comparison', async () => {
    const engine = await setupDerivedExploreEngine()

    const emeaByPlan = await engine.explore(viewer, 'marketing', {
      widgetId: 'roas_line',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'plan',
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(emeaByPlan.widget.error).toBeNull()
    expect(emeaByPlan.narrowings).toEqual([{ column: 'region', value: 'EMEA' }])
    expect(emeaByPlan.widget.result?.rows).toEqual([
      { period: '2026-01-01 00:00:00', series: 'pro', value: 2 },
      { period: '2026-01-01 00:00:00', series: 'starter', value: 2 },
      { period: '2026-02-01 00:00:00', series: 'pro', value: 4 },
    ])

    const nullRegion = await engine.explore(viewer, 'marketing', {
      widgetId: 'roas_line',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      narrowings: [{ column: 'region', value: null }],
    })
    expect(nullRegion.widget.error).toBeNull()
    expect(nullRegion.widget.result?.rows).toEqual([
      { period: '2026-01-01 00:00:00', series: null, value: 2 },
    ])

    const kpiNarrowed = await engine.explore(viewer, 'marketing', {
      widgetId: 'roas_kpi',
      filters: { period: '2026-02-01..2026-02-28' },
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(kpiNarrowed.widget.error).toBeNull()
    expect(kpiNarrowed.widget.result?.rows).toEqual([{ value: 4, previous: 2 }])

    const compNarrowed = await engine.explore(viewer, 'marketing', {
      widgetId: 'roas_line',
      filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
      comparison: 'previous',
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(compNarrowed.widget.error).toBeNull()
    expect(compNarrowed.widget.result?.rows[0]?.value).toBe(4)
    expect(compNarrowed.comparisonData?.points[0]?.comparisonValue).toBe(2)

    const multiNarrowed = await engine.explore(viewer, 'marketing', {
      widgetId: 'rev_spend',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(multiNarrowed.widget.error).toBeNull()
    expect(multiNarrowed.widget.result?.rows).toEqual([
      { period: '2026-01-01 00:00:00', won_revenue: 300, ad_spend: 150 },
      { period: '2026-02-01 00:00:00', won_revenue: 600, ad_spend: 150 },
    ])

    const standaloneNarrowed = await engine.exploreMetric(viewer, 'roas', {
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'plan',
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(standaloneNarrowed.widget.error).toBeNull()
    expect(standaloneNarrowed.widget.result?.rows).toEqual([
      { period: '2026-01-01 00:00:00', series: 'pro', value: 2 },
      { period: '2026-01-01 00:00:00', series: 'starter', value: 2 },
      { period: '2026-02-01 00:00:00', series: 'pro', value: 4 },
    ])
  })

  test('refuses non-shared dimension narrowings on derived and multi-metric widgets and standalone metrics', async () => {
    const engine = await setupDerivedExploreEngine()

    await expect(
      engine.explore(viewer, 'marketing', {
        widgetId: 'roas_line',
        narrowings: [{ column: 'channel', value: 'google' }],
      }),
    ).rejects.toThrow(/shared dimension/i)

    await expect(
      engine.explore(viewer, 'marketing', {
        widgetId: 'roas_line',
        narrowings: [{ column: 'owner', value: 'alice' }],
      }),
    ).rejects.toThrow(/shared dimension/i)

    await expect(
      engine.explore(viewer, 'marketing', {
        widgetId: 'rev_spend',
        narrowings: [{ column: 'channel', value: 'google' }],
      }),
    ).rejects.toThrow(/shared dimension/i)

    await expect(
      engine.exploreMetric(viewer, 'roas', {
        narrowings: [{ column: 'channel', value: 'google' }],
      }),
    ).rejects.toThrow(/shared dimension/i)
  })

  test('ANDs multiple dashboard filters mapped to the same dimension on widget queries and rows-behind', async () => {
    const engine = await setupDerivedExploreEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'dual_dim_filters',
      title: 'Dual Dimension Filters',
      filters: [
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US', 'EU'] },
        { id: 'geo', label: 'Geo', type: 'select', multiple: true, options: ['EMEA', 'US', 'EU'] },
      ],
      blocks: [
        {
          id: 'rev_line',
          title: 'Revenue',
          type: 'line',
          metric: 'won_revenue',
          filterMap: { geo: 'region' },
        },
        {
          id: 'roas_line',
          title: 'ROAS',
          type: 'line',
          metric: 'roas',
          filterMap: { geo: 'region' },
        },
      ],
    })
    expect(saved.result.saved).toBe(true)

    const disjoint = await engine.dashboard(viewer, 'dual_dim_filters', {
      region: ['US'],
      geo: ['EMEA'],
    })
    const byId = new Map(disjoint.widgets.map((w) => [w.id, w]))
    expect(byId.get('rev_line')?.error).toBeNull()
    expect(byId.get('rev_line')?.result?.rows).toEqual([])
    expect(byId.get('roas_line')?.error).toBeNull()
    expect(byId.get('roas_line')?.result?.rows).toEqual([])

    const disjointRows = await engine.exploreRows(viewer, 'dual_dim_filters', {
      widgetId: 'rev_line',
      filters: { region: ['US'], geo: ['EMEA'] },
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(disjointRows.total).toBe(0)

    const overlap = await engine.dashboard(viewer, 'dual_dim_filters', {
      region: ['EMEA'],
      geo: ['US', 'EMEA'],
    })
    const overlapRev = overlap.widgets.find((w) => w.id === 'rev_line')?.result?.rows ?? []
    expect(overlapRev.map((r) => Number(r.value))).toEqual([300, 600])

    const overlapRows = await engine.exploreRows(viewer, 'dual_dim_filters', {
      widgetId: 'rev_line',
      filters: { region: ['EMEA'], geo: ['US', 'EMEA'] },
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(overlapRows.rows.map((r) => Number(r.id)).toSorted((a, b) => a - b)).toEqual([1, 2])
  })

  test('derived KPI with bounded metric defaultPeriod on a filterless dashboard returns previous and comparison rows-behind', async () => {
    const engine = await setupDerivedExploreEngine()
    await engine.saveMetric(owner, {
      id: 'roas_last_month',
      label: 'ROAS Last Month',
      metrics: { rev: 'won_revenue', spend: 'ad_spend' },
      sql: 'rev / nullif(spend, 0)',
      defaultPeriod: 'last_month',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'filterless_derived_kpi',
      title: 'Filterless Derived KPI',
      blocks: [{ id: 'roas_kpi', title: 'ROAS KPI', type: 'kpi', metric: 'roas_last_month' }],
    })
    expect(saved.result.saved).toBe(true)

    const explored = await engine.explore(viewer, 'filterless_derived_kpi', { widgetId: 'roas_kpi' })
    expect(explored.widget.error).toBeNull()
    expect(explored.widget.result?.columns.map((c) => c.name)).toContain('previous')
    expect(explored.widget.result?.rows).toEqual([{ value: 3.6, previous: 2 }])
    expect(explored.narrowable.comparisonRows).toBe('previous')

    const prevRevRows = await engine.exploreRows(viewer, 'filterless_derived_kpi', {
      widgetId: 'roas_kpi',
      point: { comparison: true },
      leg: 'won_revenue',
    })
    expect(prevRevRows.rows.map((r) => Number(r.id)).toSorted((a, b) => a - b)).toEqual([1, 2, 4, 5])

    const prevSpendRows = await engine.exploreRows(viewer, 'filterless_derived_kpi', {
      widgetId: 'roas_kpi',
      point: { comparison: true },
      leg: 'ad_spend',
    })
    expect(prevSpendRows.rows.map((r) => Number(r.spend_id)).toSorted((a, b) => a - b)).toEqual([
      101, 102, 104, 105,
    ])
  })

  test('explore calculation grid uses the widget bound date filter rather than a separate grain follows filter', async () => {
    const engine = await setupDerivedExploreEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'grain_follows_other_date',
      title: 'Grain follows other date',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-01-31' },
        { id: 'span', label: 'Span', type: 'date_range', default: '2026-04-01..2026-04-07' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'span' },
      ],
      blocks: [{ id: 'rev_line', title: 'Revenue', type: 'line', metric: 'won_revenue' }],
    })
    expect(saved.result.saved).toBe(true)

    const explored = await engine.explore(viewer, 'grain_follows_other_date', {
      widgetId: 'rev_line',
      filters: {
        period: '2026-01-01..2026-01-31',
        span: '2026-04-01..2026-04-07',
        grain: 'auto',
      },
      calculation: { kind: 'cumulative' },
    })
    expect(explored.widget.error).toBeNull()
    const rows = explored.widget.result?.rows ?? []
    expect(rows.some((r) => String(r.period).startsWith('2026-01-'))).toBe(true)
    expect(rows.some((r) => String(r.period).startsWith('2026-04-'))).toBe(false)
    expect(Number(rows.at(-1)?.value)).toBeGreaterThan(0)
  })
})
