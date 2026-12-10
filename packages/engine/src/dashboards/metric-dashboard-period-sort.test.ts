import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'

afterEach(cleanup)

async function setupMetricEngine(clockIso = '2026-03-15T12:00:00Z') {
  const engine = await openTestEngine({ clock: () => new Date(clockIso) })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-01-10', 'EMEA', true,  1000.0),
      (2, date '2026-01-20', 'US',   true,  2000.0),
      (3, date '2026-02-05', 'EMEA', true,  3000.0),
      (4, date '2026-02-10', 'US',   true,  4000.0),
      (5, date '2026-03-05', 'EMEA', true,  9000.0)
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
      (date '2026-01-10', 'EMEA',  500.0),
      (date '2026-01-20', 'US',   1000.0),
      (date '2026-02-05', 'EMEA', 1000.0),
      (date '2026-02-10', 'US',   1000.0),
      (date '2026-03-05', 'EMEA', 3000.0)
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
    defaultPeriod: 'this_month',
    defaultGrain: 'month',
    format: 'currency',
  })
  await engine.saveMetric(owner, {
    id: 'ad_spend',
    label: 'Ad Spend',
    model: 'ad_spend_daily',
    sql: 'sum(spend)',
    defaultPeriod: 'this_month',
    defaultGrain: 'month',
    format: 'currency',
  })
  await engine.saveMetric(owner, {
    id: 'roas',
    label: 'ROAS',
    metrics: { rev: 'won_revenue', spend: 'ad_spend' },
    sql: 'rev / nullif(spend, 0)',
    defaultPeriod: 'this_month',
    defaultGrain: 'month',
  })
  return engine
}

describe('metric dashboard categorical sort order, pinned period, and refusals', () => {
  test('orders derived and multi-metric categorical widgets largest-first with NULLS LAST, limit: N, and live values', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-02-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'deals',
      `select * from (values
        (1, date '2026-01-10', 'APAC',  true, 1000.0),
        (2, date '2026-01-12', 'EMEA',  true, 2000.0),
        (3, date '2026-01-14', 'LATAM', true, 1000.0),
        (4, date '2026-01-16', 'US',    true, 4000.0),
        (5, date '2026-01-18', 'ZERO',  true,  500.0)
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
        (date '2026-01-10', 'APAC',  500.0),
        (date '2026-01-12', 'EMEA',  500.0),
        (date '2026-01-14', 'LATAM', 500.0),
        (date '2026-01-16', 'US',    500.0),
        (date '2026-01-18', 'ZERO',    0.0)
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
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })
    await engine.saveMetric(owner, {
      id: 'ad_spend',
      label: 'Ad Spend',
      model: 'ad_spend_daily',
      sql: 'sum(spend)',
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })
    await engine.saveMetric(owner, {
      id: 'roas',
      label: 'ROAS',
      metrics: { rev: 'won_revenue', spend: 'ad_spend' },
      sql: 'rev / nullif(spend, 0)',
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })

    const saved = await engine.saveDashboard(owner, {
      id: 'cat_sort_dash',
      title: 'Categorical Sort Order',
      blocks: [
        {
          id: 'summary',
          type: 'text',
          markdown: 'Top ROAS region: {{roas_by_region.region: first}} ({{multi_by_region.region: first}}).',
        },
        {
          id: 'roas_by_region',
          title: 'ROAS by Region',
          type: 'bar',
          metric: 'roas',
          grain: null,
          breakdown: 'region',
        },
        {
          id: 'roas_top2',
          title: 'Top 2 ROAS',
          type: 'bar',
          metric: 'roas',
          grain: null,
          breakdown: 'region',
          limit: 2,
        },
        {
          id: 'multi_by_region',
          title: 'Revenue vs Spend',
          type: 'bar',
          metrics: ['won_revenue', 'ad_spend'],
          grain: null,
          breakdown: 'region',
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    const dash = await engine.dashboard(owner, 'cat_sort_dash')
    const byId = new Map(dash.widgets.map((w) => [w.id, w]))
    expect(byId.get('roas_by_region')?.result?.rows).toEqual([
      { region: 'US', value: 8 },
      { region: 'EMEA', value: 4 },
      { region: 'APAC', value: 2 },
      { region: 'LATAM', value: 2 },
      { region: 'ZERO', value: null },
    ])
    expect(byId.get('roas_top2')?.result?.rows).toEqual([
      { region: 'US', value: 8 },
      { region: 'EMEA', value: 4 },
      { region: 'Other', value: 4 },
    ])
    expect(byId.get('multi_by_region')?.result?.rows).toEqual([
      { region: 'US', won_revenue: 4000, ad_spend: 500 },
      { region: 'EMEA', won_revenue: 2000, ad_spend: 500 },
      { region: 'APAC', won_revenue: 1000, ad_spend: 500 },
      { region: 'LATAM', won_revenue: 1000, ad_spend: 500 },
      { region: 'ZERO', won_revenue: 500, ad_spend: 0 },
    ])

    const live = await engine.dashboardLiveValues(owner, 'cat_sort_dash')
    expect(live.unresolved).toEqual([])
    expect(live.liveValues).toContainEqual({
      block: 'summary',
      liveValue: '{{roas_by_region.region: first}}',
      state: 'value',
      value: 'US',
      format: 'plain',
    })
    expect(live.liveValues).toContainEqual({
      block: 'summary',
      liveValue: '{{multi_by_region.region: first}}',
      state: 'value',
      value: 'US',
      format: 'plain',
    })
  })

  test('pins explicit widget.period against dashboard date filter and computes KPI comparison and comparison rows-behind', async () => {
    const engine = await setupMetricEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'pinned_period_dash',
      title: 'Pinned Period Dash',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'this_month' },
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
      ],
      blocks: [
        {
          id: 'summary',
          type: 'text',
          markdown: 'Last month rev: {{pinned_rev.value}} ({{pinned_rev.change}}).',
        },
        { id: 'following_rev', title: 'Following Rev', type: 'kpi', metric: 'won_revenue' },
        {
          id: 'pinned_rev',
          title: 'Last Month Rev',
          type: 'kpi',
          metric: 'won_revenue',
          period: 'last_month',
        },
        {
          id: 'pinned_roas',
          title: 'Last Month ROAS',
          type: 'kpi',
          metric: 'roas',
          period: 'last_month',
        },
        {
          id: 'mapped_rev',
          title: 'Mapped Rev',
          type: 'kpi',
          metric: 'won_revenue',
          period: 'last_month',
          filterMap: { period: 'closed_at' },
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    const defaultRead = await engine.dashboard(owner, 'pinned_period_dash')
    const byId = new Map(defaultRead.widgets.map((w) => [w.id, w]))
    expect(byId.get('following_rev')?.result?.rows).toEqual([{ value: 9000, previous: 7000 }])
    expect(byId.get('pinned_rev')?.result?.rows).toEqual([{ value: 7000, previous: 3000 }])
    expect(byId.get('pinned_rev')?.comparison).toEqual({
      kind: 'previous',
      from: '2026-01-01',
      to: '2026-02-01',
    })
    expect(byId.get('pinned_roas')?.result?.rows).toEqual([{ value: 3.5, previous: 2 }])
    expect(byId.get('pinned_roas')?.comparison).toEqual({
      kind: 'previous',
      from: '2026-01-01',
      to: '2026-02-01',
    })
    expect(byId.get('mapped_rev')?.result?.rows).toEqual([{ value: 9000, previous: 7000 }])

    const filteredRead = await engine.dashboard(owner, 'pinned_period_dash', {
      period: '2026-01-01..2026-01-31',
      region: ['EMEA'],
    })
    const fById = new Map(filteredRead.widgets.map((w) => [w.id, w]))
    expect(fById.get('following_rev')?.result?.rows[0]?.value).toBe(1000)
    expect(fById.get('pinned_rev')?.result?.rows).toEqual([{ value: 3000, previous: 1000 }])
    expect(fById.get('pinned_roas')?.result?.rows).toEqual([{ value: 3, previous: 2 }])
    expect(fById.get('mapped_rev')?.result?.rows[0]?.value).toBe(1000)

    const live = await engine.dashboardLiveValues(owner, 'pinned_period_dash')
    expect(live.unresolved).toEqual([])
    expect(live.liveValues).toContainEqual({
      block: 'summary',
      liveValue: '{{pinned_rev.change}}',
      state: 'change',
      value: 7000,
      previous: 3000,
      format: 'currency',
      comparison: { kind: 'previous', from: '2026-01-01', to: '2026-02-01' },
    })

    const singleExplore = await engine.explore(owner, 'pinned_period_dash', { widgetId: 'pinned_rev' })
    expect(singleExplore.narrowable.comparisonRows).toBe('previous')
    const singlePrevRows = await engine.exploreRows(owner, 'pinned_period_dash', {
      widgetId: 'pinned_rev',
      point: { comparison: true },
    })
    expect(singlePrevRows.rows.map((r) => Number(r.id)).sort((a, b) => a - b)).toEqual([1, 2])

    const derivedPrevRows = await engine.exploreRows(owner, 'pinned_period_dash', {
      widgetId: 'pinned_roas',
      leg: 'won_revenue',
      point: { comparison: true },
    })
    expect(derivedPrevRows.rows.map((r) => Number(r.id)).sort((a, b) => a - b)).toEqual([1, 2])
  })

  test('refuses invalid metric widget saves without leaking SQL-widget jargon', async () => {
    const engine = await setupMetricEngine()

    const noGrainComplete = await engine.saveDashboard(owner, {
      id: 'bad_complete',
      title: 'Bad Complete',
      blocks: [
        {
          id: 'cat_complete',
          title: 'Revenue by Region',
          type: 'bar',
          metric: 'won_revenue',
          grain: null,
          breakdown: 'region',
          completePeriodsOnly: true,
        },
      ],
    })
    expect(noGrainComplete.result.saved).toBe(false)
    if (!noGrainComplete.result.saved) {
      const msg = noGrainComplete.result.errors[0]?.error ?? ''
      expect(msg).toMatch(/completePeriodsOnly.*time grain/i)
      expect(msg).not.toContain('{{grain')
      expect(msg).not.toContain('in the SQL')
    }

    const badX = await engine.saveDashboard(owner, {
      id: 'bad_x',
      title: 'Bad X',
      blocks: [
        {
          id: 'm_bad_x',
          title: 'Revenue',
          type: 'line',
          metric: 'won_revenue',
          x: 'bogus_col',
        },
      ],
    })
    expect(badX.result.saved).toBe(false)
    if (!badX.result.saved) {
      const msg = badX.result.errors[0]?.error ?? ''
      expect(msg).toContain('bogus_col')
      expect(msg).not.toContain('in rows')
      expect(msg).not.toContain('rows is declared')
    }

    const badLimit = await engine.saveDashboard(owner, {
      id: 'bad_limit',
      title: 'Bad Limit',
      blocks: [
        {
          id: 'm_bad_limit',
          title: 'Revenue',
          type: 'bar',
          metric: 'won_revenue',
          limit: 5,
        },
      ],
    })
    expect(badLimit.result.saved).toBe(false)
    if (!badLimit.result.saved) {
      const msg = badLimit.result.errors[0]?.error ?? ''
      expect(msg).toMatch(/grain: null/i)
      expect(msg).not.toContain('drop series')
    }
  })
})
