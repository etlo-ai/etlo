import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'

afterEach(cleanup)

async function setupMetricEngine() {
  const engine = await openTestEngine({ clock: () => new Date('2026-02-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-01-10', 'EMEA', true,  1000.0),
      (2, date '2026-01-20', 'US',   true,  2000.0),
      (3, date '2026-02-05', 'EMEA', true,  3000.0),
      (4, date '2026-02-10', 'US',   true,  4000.0)
    ) t(id, closed_at, geo_region, is_won, amount)`,
    {
      timeColumn: 'closed_at',
      dimensions: { region: { label: 'Region', column: 'geo_region' } },
    },
  )
  await engine.saveModel(
    owner,
    'ad_spend_daily',
    `select * from (values
      (date '2026-01-10', 'EMEA', 500.0),
      (date '2026-01-20', 'US',   1000.0),
      (date '2026-02-05', 'EMEA', 1000.0),
      (date '2026-02-10', 'US',   1500.0)
    ) t(spend_date, mkt_region, spend)`,
    {
      timeColumn: 'spend_date',
      dimensions: { region: { label: 'Region', column: 'mkt_region' } },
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
  return engine
}

describe('metric dashboard widget edge cases', () => {
  test('mapped dimension excludes colliding physical column so widget breakdown matches query_metric', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-02-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'deals_dual',
      `select * from (values
        (1, date '2026-01-10', 'LEGACY_WRONG', 'EMEA', 100.0),
        (2, date '2026-01-15', 'LEGACY_WRONG', 'US',   250.0)
      ) t(id, closed_at, region, geo, amount)`,
      {
        timeColumn: 'closed_at',
        dimensions: { region: { label: 'Region', column: 'geo' } },
      },
    )
    await engine.saveMetric(owner, {
      id: 'dual_rev',
      label: 'Dual Rev',
      model: 'deals_dual',
      sql: 'sum(amount)',
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'dual_dash',
      title: 'Dual Column Dash',
      blocks: [
        {
          id: 'dual_bar',
          title: 'By Region',
          type: 'bar',
          metric: 'dual_rev',
          breakdown: 'region',
          grain: null,
        },
      ],
    })
    expect(saved.result.saved).toBe(true)

    const queried = await engine.queryMetric(owner, {
      metric: 'dual_rev',
      grain: null,
      breakdown: 'region',
    })
    const dash = await engine.dashboard(owner, 'dual_dash')
    const rows = dash.widgets[0]?.result?.rows ?? []
    const sortEntries = (list: Record<string, unknown>[]) =>
      list.map((r) => [String(r.region), Number(r.value)] as const).sort(([a], [b]) => a.localeCompare(b))
    expect(sortEntries(rows)).toEqual([
      ['EMEA', 100],
      ['US', 250],
    ])
    expect(sortEntries(rows)).toEqual(sortEntries(queried.rows))
  })

  test('mapped dimension does not shadow colliding physical column read by metric.sql', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-02-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'deals_shadow',
      `select * from (values
        (1, date '2026-01-10', 'LEGACY_A', 'EMEA', 100.0),
        (2, date '2026-01-15', 'LEGACY_A', 'US',   250.0),
        (3, date '2026-01-20', 'LEGACY_B', 'US',   300.0)
      ) t(id, closed_at, region, geo, amount)`,
      {
        timeColumn: 'closed_at',
        dimensions: { region: { label: 'Region', column: 'geo' } },
      },
    )
    await engine.saveMetric(owner, {
      id: 'distinct_legacy_regions',
      label: 'Distinct Legacy Regions',
      model: 'deals_shadow',
      sql: 'count(distinct region)',
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'shadow_dash',
      title: 'Shadow Column Dash',
      blocks: [
        {
          id: 'shadow_kpi',
          title: 'Total Distinct',
          type: 'kpi',
          metric: 'distinct_legacy_regions',
        },
        {
          id: 'shadow_bar',
          title: 'By Canonical Region',
          type: 'bar',
          metric: 'distinct_legacy_regions',
          breakdown: 'region',
          grain: null,
        },
        {
          id: 'shadow_line',
          title: 'Over Time',
          type: 'line',
          metric: 'distinct_legacy_regions',
          grain: 'month',
        },
      ],
    })
    expect(saved.result.saved).toBe(true)

    const queriedTotal = await engine.queryMetric(owner, {
      metric: 'distinct_legacy_regions',
      grain: null,
    })
    const queriedByRegion = await engine.queryMetric(owner, {
      metric: 'distinct_legacy_regions',
      grain: null,
      breakdown: 'region',
    })
    const queriedByMonthAndRegion = await engine.queryMetric(owner, {
      metric: 'distinct_legacy_regions',
      grain: 'month',
      breakdown: 'region',
    })

    const dash = await engine.dashboard(owner, 'shadow_dash')
    const byId = new Map(dash.widgets.map((w) => [w.id, w]))

    expect(Number(byId.get('shadow_kpi')?.result?.rows[0]?.value)).toBe(2)
    expect(Number(byId.get('shadow_kpi')?.result?.rows[0]?.value)).toBe(Number(queriedTotal.rows[0]?.value))

    const sortEntries = (list: Record<string, unknown>[], key = 'region') =>
      list.map((r) => [String(r[key]), Number(r.value)] as const).sort(([a], [b]) => a.localeCompare(b))

    const barRows = byId.get('shadow_bar')?.result?.rows ?? []
    expect(sortEntries(barRows)).toEqual([
      ['EMEA', 1],
      ['US', 2],
    ])
    expect(sortEntries(barRows)).toEqual(sortEntries(queriedByRegion.rows))

    const exploredLine = await engine.explore(owner, 'shadow_dash', {
      widgetId: 'shadow_line',
      breakdown: 'region',
    })
    expect(exploredLine.widget.error).toBeNull()
    expect(sortEntries(exploredLine.widget.result?.rows ?? [], 'series')).toEqual(
      sortEntries(queriedByMonthAndRegion.rows, 'region'),
    )

    const barRowsBehind = await engine.exploreRows(owner, 'shadow_dash', {
      widgetId: 'shadow_bar',
      point: { x: 'EMEA' },
    })
    expect(barRowsBehind.rows.map((r) => Number(r.id))).toEqual([1])

    const lineRowsBehind = await engine.exploreRows(owner, 'shadow_dash', {
      widgetId: 'shadow_line',
      breakdown: 'region',
      point: { x: '2026-01-01 00:00:00', series: 'US' },
    })
    expect(lineRowsBehind.rows.map((r) => Number(r.id)).sort((a, b) => a - b)).toEqual([2, 3])

    const exploredBar = await engine.explore(owner, 'shadow_dash', { widgetId: 'shadow_bar' })
    expect(exploredBar.widget.error).toBeNull()
    expect(sortEntries(exploredBar.widget.result?.rows ?? [])).toEqual([
      ['EMEA', 1],
      ['US', 2],
    ])

    const narrowedExplore = await engine.explore(owner, 'shadow_dash', {
      widgetId: 'shadow_line',
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(narrowedExplore.widget.error).toBeNull()
    expect(narrowedExplore.widget.result?.rows).toHaveLength(1)
    expect(Number(narrowedExplore.widget.result?.rows[0]?.value)).toBe(1)

    const narrowedRowsBehind = await engine.exploreRows(owner, 'shadow_dash', {
      widgetId: 'shadow_line',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(narrowedRowsBehind.rows.map((r) => Number(r.id))).toEqual([1])
  })

  test('saves categorical single-model metric widget (breakdown + grain: null) and plots derived metric named "multi" in a multi-metric widget', async () => {
    const engine = await setupMetricEngine()
    await engine.saveMetric(owner, {
      id: 'multi',
      label: 'Multi Derived',
      metrics: { rev: 'won_revenue', spend: 'ad_spend' },
      sql: 'rev - spend',
      defaultPeriod: '2026-01-01..2026-02-28',
      defaultGrain: 'month',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'cat_and_multi',
      title: 'Categorical and Multi',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
      ],
      blocks: [
        {
          id: 'by_region',
          title: 'Revenue by Region',
          type: 'bar',
          metric: 'won_revenue',
          breakdown: 'region',
          grain: null,
        },
        {
          id: 'multi_vs_spend',
          title: 'Multi vs Spend',
          type: 'line',
          metrics: ['multi', 'ad_spend'],
        },
      ],
    })
    expect(saved.result.saved).toBe(true)

    const dash = await engine.dashboard(owner, 'cat_and_multi')
    const byId = new Map(dash.widgets.map((w) => [w.id, w]))
    expect(byId.get('by_region')?.error).toBeNull()
    expect(byId.get('by_region')?.result?.rows).toEqual([
      { region: 'US', value: 6000 },
      { region: 'EMEA', value: 4000 },
    ])
    expect(byId.get('multi_vs_spend')?.error).toBeNull()
    expect(byId.get('multi_vs_spend')?.result?.rows.length).toBeGreaterThanOrEqual(2)

    const exploredCat = await engine.explore(owner, 'cat_and_multi', { widgetId: 'by_region' })
    expect(exploredCat.widget.error).toBeNull()
    expect(exploredCat.widget.result?.rows).toEqual([
      { region: 'US', value: 6000 },
      { region: 'EMEA', value: 4000 },
    ])
  })

  test('streamed dashboards report rowsBehind: true on derived and multi-metric widgets (pending and cached)', async () => {
    const engine = await setupMetricEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'stream_rows_behind',
      title: 'Stream Rows Behind',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
      ],
      blocks: [
        { id: 'roas_line', title: 'ROAS', type: 'line', metric: 'roas' },
        { id: 'rev_spend', title: 'Rev vs Spend', type: 'line', metrics: ['won_revenue', 'ad_spend'] },
      ],
    })
    expect(saved.result.saved).toBe(true)

    const cold = await engine.streamDashboard(owner, 'stream_rows_behind', {
      filters: { period: '2026-01-01..2026-01-31' },
    })
    expect(cold.meta.widgets).toHaveLength(0)
    const coldWidgets: typeof cold.meta.widgets = []
    await cold.streamWidgets((frame) => {
      if (frame.type === 'widget') coldWidgets.push(frame.widget)
    })
    expect(coldWidgets.find((w) => w.id === 'roas_line')?.rowsBehind).toBe(true)
    expect(coldWidgets.find((w) => w.id === 'rev_spend')?.rowsBehind).toBe(true)

    const warm = await engine.streamDashboard(owner, 'stream_rows_behind', {
      filters: { period: '2026-01-01..2026-01-31' },
    })
    expect(warm.meta.widgets).toHaveLength(2)
    expect(warm.meta.widgets.find((w) => w.id === 'roas_line')?.rowsBehind).toBe(true)
    expect(warm.meta.widgets.find((w) => w.id === 'rev_spend')?.rowsBehind).toBe(true)
  })

  test('streamed single-model metric chart without grain filter matches dashboard() rowsBehind', async () => {
    const engine = await setupMetricEngine()
    const filters = { period: '2026-01-01..2026-01-31' }
    await engine.saveDashboard(owner, {
      id: 'single_rows',
      title: 'Single Metric Rows',
      filters: [{ id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-02-28' }],
      blocks: [{ id: 'rev', title: 'Revenue', type: 'line', metric: 'won_revenue' }],
    })

    const cold = await engine.streamDashboard(owner, 'single_rows', { filters })
    expect(cold.meta.widgets).toHaveLength(0)
    const streamed: typeof cold.meta.widgets = []
    await cold.streamWidgets((frame) => {
      if (frame.type === 'widget') streamed.push(frame.widget)
    })
    const warm = await engine.streamDashboard(owner, 'single_rows', { filters })
    const full = await engine.dashboard(owner, 'single_rows', filters)

    expect(full.widgets[0]?.rowsBehind).toBe(true)
    expect(streamed[0]?.rowsBehind).toBe(true)
    expect(warm.meta.widgets[0]?.rowsBehind).toBe(true)
  })

  test('saves and explores all metric widget types with categorical breakdowns, pie, pivot, table, limit, and carried-over breakdowns', async () => {
    const engine = await setupMetricEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'all_metric_types',
      title: 'All Metric Types',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
      ],
      blocks: [
        {
          id: 'kpi_carried_breakdowns',
          title: 'Won Revenue',
          type: 'kpi',
          metric: 'won_revenue',
          breakdowns: [{ column: 'region' }],
        },
        {
          id: 'cat_bar_with_breakdowns_and_limit',
          title: 'Top Regions',
          type: 'bar',
          metric: 'won_revenue',
          grain: null,
          breakdown: 'region',
          breakdowns: [{ column: 'region' }],
          limit: 5,
        },
        {
          id: 'pie_by_region_with_breakdowns',
          title: 'Revenue Share by Region',
          type: 'pie',
          metric: 'won_revenue',
          breakdown: 'region',
          breakdowns: [{ column: 'region' }],
          limit: 1,
        },
        {
          id: 'pie_by_period',
          title: 'Revenue Share by Month',
          type: 'pie',
          metric: 'won_revenue',
        },
        {
          id: 'area_trend',
          title: 'Revenue Area',
          type: 'area',
          metric: 'won_revenue',
          breakdown: 'region',
        },
        {
          id: 'pivot_by_region',
          title: 'Revenue Pivot',
          type: 'pivot',
          metric: 'won_revenue',
          breakdown: 'region',
        },
        {
          id: 'table_by_region',
          title: 'Revenue Table',
          type: 'table',
          metric: 'won_revenue',
          grain: null,
          breakdown: 'region',
          breakdowns: [{ column: 'region' }],
        },
        {
          id: 'derived_cat_bar_with_breakdowns',
          title: 'ROAS by Region',
          type: 'bar',
          metric: 'roas',
          grain: null,
          breakdown: 'region',
          breakdowns: [{ column: 'region' }],
        },
        {
          id: 'derived_pie_by_region',
          title: 'ROAS Share by Region',
          type: 'pie',
          metric: 'roas',
          breakdown: 'region',
          breakdowns: [{ column: 'region' }],
        },
        {
          id: 'multi_cat_bar_with_breakdowns',
          title: 'Revenue vs Spend by Region',
          type: 'bar',
          metrics: ['won_revenue', 'ad_spend'],
          grain: null,
          breakdown: 'region',
          breakdowns: [{ column: 'region' }],
        },
        {
          id: 'multi_table',
          title: 'Revenue vs Spend Table',
          type: 'table',
          metrics: ['won_revenue', 'ad_spend'],
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    const dash = await engine.dashboard(owner, 'all_metric_types')
    for (const widget of dash.widgets) {
      expect(widget.error).toBeNull()
    }
    const byId = new Map(dash.widgets.map((w) => [w.id, w]))
    expect(byId.get('cat_bar_with_breakdowns_and_limit')?.result?.rows).toEqual([
      { region: 'US', value: 6000 },
      { region: 'EMEA', value: 4000 },
    ])
    expect(byId.get('pie_by_region_with_breakdowns')?.result?.rows).toEqual([
      { region: 'US', value: 6000 },
      { region: 'Other', value: 4000 },
    ])
    expect(byId.get('pie_by_period')?.result?.rows).toHaveLength(2)
    expect(byId.get('pivot_by_region')?.result?.rows).toHaveLength(4)
    expect(byId.get('table_by_region')?.result?.rows).toEqual([
      { region: 'US', value: 6000 },
      { region: 'EMEA', value: 4000 },
    ])
    expect(byId.get('multi_cat_bar_with_breakdowns')?.result?.rows).toEqual([
      { region: 'US', won_revenue: 6000, ad_spend: 2500 },
      { region: 'EMEA', won_revenue: 4000, ad_spend: 1500 },
    ])

    for (const widgetId of [
      'cat_bar_with_breakdowns_and_limit',
      'pie_by_region_with_breakdowns',
      'pie_by_period',
      'derived_cat_bar_with_breakdowns',
      'multi_cat_bar_with_breakdowns',
    ]) {
      const explored = await engine.explore(owner, 'all_metric_types', { widgetId })
      expect(explored.widget.error).toBeNull()
      expect(explored.breakdowns).toEqual([])
    }

    const rowsBehind = await engine.exploreRows(owner, 'all_metric_types', {
      widgetId: 'cat_bar_with_breakdowns_and_limit',
      point: { x: 'EMEA' },
    })
    expect(rowsBehind.rows.map((r) => Number(r.id)).sort((a, b) => a - b)).toEqual([1, 3])
  })

  test('allows categorical metric widgets alongside a filter named breakdown and when rewriting SQL widgets in a draft', async () => {
    const engine = await setupMetricEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'rewrite_dash',
      title: 'Rewrite Dash',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-02-28' },
        { id: 'breakdown', label: 'Breakdown', type: 'select', options: ['EMEA', 'US'] },
      ],
      blocks: [
        {
          id: 'cat_with_breakdown_filter',
          title: 'Revenue by Region',
          type: 'bar',
          metric: 'won_revenue',
          grain: null,
          breakdown: 'region',
        },
        {
          id: 'sql_mix',
          title: 'Legacy Mix',
          type: 'bar',
          rows: 'select id, closed_at, geo_region as region, amount from models.deals where is_won and {{period: closed_at}}',
          sql: 'select region, sum(amount) as revenue from rows group by 1 order by 2 desc',
          x: 'region',
          y: 'revenue',
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    const edited = await engine.editDashboardDraft(
      owner,
      'rewrite_dash',
      {
        kind: 'update',
        id: 'sql_mix',
        set: {
          sql: null,
          rows: null,
          x: null,
          y: null,
          metric: 'won_revenue',
          grain: null,
          breakdown: 'region',
          breakdowns: [{ column: 'region' }],
        },
      },
      { turnId: 'turn_1' },
    )
    expect(edited.applied).toBe(true)

    const backToTimeSeries = await engine.editDashboardDraft(
      owner,
      'rewrite_dash',
      {
        kind: 'update',
        id: 'sql_mix',
        set: { grain: 'inherit', breakdown: null, breakdowns: null },
      },
      { turnId: 'turn_2' },
    )
    expect(backToTimeSeries.applied).toBe(true)
    const draftAfter = await engine.dashboardDraft(owner, 'rewrite_dash')
    const rewritten = draftAfter.dashboard.blocks.find((b) => b.id === 'sql_mix')
    expect(rewritten && 'grain' in rewritten).toBe(false)
  })
})
