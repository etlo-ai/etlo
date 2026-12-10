import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef } from '../shared/types.ts'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'

afterEach(cleanup)

async function setupDerivedRowsEngine() {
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

const sortedNums = (rows: readonly Record<string, unknown>[], col: string) =>
  rows.map((r) => Number(r[col])).toSorted((a, b) => a - b)

describe('per-leg Rows behind for derived and multi-metric widgets', () => {
  test('narrows each leg to point bucket, breakdown, active narrowing, and own rows predicate (dashboard and standalone)', async () => {
    const engine = await setupDerivedRowsEngine()

    const revRows = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_line',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'plan',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-01-01 00:00:00', series: 'pro' },
      leg: 'won_revenue',
    })
    expect(revRows.total).toBe(1)
    expect(sortedNums(revRows.rows, 'id')).toEqual([1])

    const spendRows = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_line',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'plan',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-01-01 00:00:00', series: 'pro' },
      leg: 'ad_spend',
    })
    expect(spendRows.total).toBe(1)
    expect(sortedNums(spendRows.rows, 'spend_id')).toEqual([101])

    const defaultLeg = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_line',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'plan',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-01-01 00:00:00', series: 'pro' },
    })
    expect(sortedNums(defaultLeg.rows, 'id')).toEqual([1])

    const standaloneSpend = await engine.exploreMetricRows(viewer, 'roas', {
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'plan',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-01-01 00:00:00', series: 'pro' },
      leg: 'ad_spend',
    })
    expect(standaloneSpend.total).toBe(1)
    expect(sortedNums(standaloneSpend.rows, 'spend_id')).toEqual([101])

    const catRev = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_by_region',
      point: { x: 'EMEA' },
      leg: 'won_revenue',
    })
    expect(sortedNums(catRev.rows, 'id')).toEqual([1, 2, 6])

    const catSpend = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_by_region',
      point: { x: 'EMEA' },
      leg: 'ad_spend',
      browse: { filters: [{ column: 'channel', op: 'equals', value: 'google' }] },
    })
    expect(sortedNums(catSpend.rows, 'spend_id')).toEqual([101, 106])

    const catNull = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_by_region',
      point: { x: null },
      leg: 'ad_spend',
    })
    expect(sortedNums(catNull.rows, 'spend_id')).toEqual([105])

    const multiSpend = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'rev_spend',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-01-01 00:00:00' },
      leg: 'ad_spend',
    })
    expect(sortedNums(multiSpend.rows, 'spend_id')).toEqual([101, 102])

    await expect(
      engine.exploreRows(viewer, 'marketing', {
        widgetId: 'roas_line',
        point: { x: '2026-01-01 00:00:00' },
        leg: 'nope',
      }),
    ).rejects.toThrow(/Unknown leg "nope".*won_revenue, ad_spend/i)
  })

  test('supports per-leg KPI comparison points and time-series comparison points under narrowings', async () => {
    const engine = await setupDerivedRowsEngine()

    const kpiCurRev = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_kpi',
      filters: { period: '2026-02-01..2026-02-28' },
      narrowings: [{ column: 'region', value: 'EMEA' }],
      leg: 'won_revenue',
    })
    expect(sortedNums(kpiCurRev.rows, 'id')).toEqual([6])

    const kpiCompRev = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_kpi',
      filters: { period: '2026-02-01..2026-02-28' },
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { comparison: true },
      leg: 'won_revenue',
    })
    expect(sortedNums(kpiCompRev.rows, 'id')).toEqual([1, 2])

    const kpiCompSpend = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_kpi',
      filters: { period: '2026-02-01..2026-02-28' },
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { comparison: true },
      leg: 'ad_spend',
    })
    expect(sortedNums(kpiCompSpend.rows, 'spend_id')).toEqual([101, 102])

    const chartCompRev = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_line',
      filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
      comparison: 'previous',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-02-01 00:00:00', comparison: true },
      leg: 'won_revenue',
    })
    expect(sortedNums(chartCompRev.rows, 'id')).toEqual([1, 2])

    const chartCompSpend = await engine.exploreRows(viewer, 'marketing', {
      widgetId: 'roas_line',
      filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
      comparison: 'previous',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-02-01 00:00:00', comparison: true },
      leg: 'ad_spend',
    })
    expect(sortedNums(chartCompSpend.rows, 'spend_id')).toEqual([101, 102])

    await expect(
      engine.exploreRows(viewer, 'marketing', {
        widgetId: 'roas_kpi',
        filters: { period: 'all_time' },
        point: { comparison: true },
        leg: 'won_revenue',
      }),
    ).rejects.toThrow(/no comparison period/i)
  })

  test('narrows per-leg Rows behind for the "Other" bucket across mapped physical columns', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'rev_geo',
      `select * from (values
        (1, date '2026-01-10', 'US', 700.0),
        (2, date '2026-01-10', 'UK', 600.0),
        (3, date '2026-01-10', 'DE', 500.0),
        (4, date '2026-01-10', 'FR', 400.0),
        (5, date '2026-01-10', 'JP', 300.0),
        (6, date '2026-01-10', 'BR', 200.0),
        (7, date '2026-01-10', 'AU', 100.0)
      ) t(id, day, country, amount)`,
      { timeColumn: 'day', dimensions: { country: { label: 'Country' } } },
    )
    await engine.saveModel(
      owner,
      'spend_geo',
      `select * from (values
        (11, date '2026-01-10', 'US', 100.0),
        (12, date '2026-01-10', 'UK', 100.0),
        (13, date '2026-01-10', 'DE', 100.0),
        (14, date '2026-01-10', 'FR', 100.0),
        (15, date '2026-01-10', 'JP', 100.0),
        (16, date '2026-01-10', 'BR', 100.0),
        (17, date '2026-01-10', 'AU', 100.0)
      ) t(spend_id, spend_day, geo_country, spend)`,
      { timeColumn: 'spend_day', dimensions: { country: { label: 'Country', column: 'geo_country' } } },
    )
    await engine.saveMetric(owner, { id: 'geo_rev', label: 'Geo Rev', model: 'rev_geo', sql: 'sum(amount)' })
    await engine.saveMetric(owner, {
      id: 'geo_spend',
      label: 'Geo Spend',
      model: 'spend_geo',
      sql: 'sum(spend)',
    })
    await engine.saveMetric(owner, {
      id: 'geo_roas',
      label: 'Geo ROAS',
      metrics: { r: 'geo_rev', s: 'geo_spend' },
      sql: 'r / nullif(s, 0)',
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })

    const explored = await engine.exploreMetric(viewer, 'geo_roas', { breakdown: 'country' })
    expect(explored.otherGrouped).toBe(true)
    const seriesNames = explored.widget.result?.rows.map((r) => r.series) ?? []
    expect(seriesNames).toContain('Other')

    const otherRev = await engine.exploreMetricRows(viewer, 'geo_roas', {
      breakdown: 'country',
      point: { x: '2026-01-01 00:00:00', series: 'Other' },
      leg: 'geo_rev',
    })
    expect(sortedNums(otherRev.rows, 'id')).toEqual([6, 7])

    const otherSpend = await engine.exploreMetricRows(viewer, 'geo_roas', {
      breakdown: 'country',
      point: { x: '2026-01-01 00:00:00', series: 'Other' },
      leg: 'geo_spend',
    })
    expect(sortedNums(otherSpend.rows, 'spend_id')).toEqual([16, 17])
  })

  test('applies each leg timeMode ("latest" snapshot vs "period") independently in per-leg Rows behind', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'mrr_events',
      `select * from (values
        (1, date '2026-01-05', 'EMEA', 100.0),
        (2, date '2026-01-25', 'EMEA', 200.0)
      ) t(id, event_date, region, revenue)`,
      { timeColumn: 'event_date', dimensions: { region: { label: 'Region' } } },
    )
    await engine.saveModel(
      owner,
      'seat_snapshots',
      `select * from (values
        (201, date '2026-01-15', 'EMEA', 10),
        (202, date '2026-01-31', 'EMEA', 15),
        (203, date '2026-01-31', 'US',   20)
      ) t(snap_id, snap_date, geo, seats)`,
      { timeColumn: 'snap_date', dimensions: { region: { label: 'Region', column: 'geo' } } },
    )
    await engine.saveMetric(owner, {
      id: 'period_rev',
      label: 'Period Revenue',
      model: 'mrr_events',
      sql: 'sum(revenue)',
      timeMode: 'period',
    })
    await engine.saveMetric(owner, {
      id: 'active_seats',
      label: 'Active Seats',
      model: 'seat_snapshots',
      sql: 'sum(seats)',
      timeMode: 'latest',
    })
    await engine.saveMetric(owner, {
      id: 'rev_per_seat',
      label: 'Revenue per Seat',
      metrics: { rev: 'period_rev', seats: 'active_seats' },
      sql: 'rev / nullif(seats, 0)',
      defaultPeriod: '2026-01-01..2026-01-31',
      defaultGrain: 'month',
    })

    const revRows = await engine.exploreMetricRows(viewer, 'rev_per_seat', {
      breakdown: 'region',
      point: { x: '2026-01-01 00:00:00', series: 'EMEA' },
      leg: 'period_rev',
    })
    expect(sortedNums(revRows.rows, 'id')).toEqual([1, 2])

    const seatRows = await engine.exploreMetricRows(viewer, 'rev_per_seat', {
      breakdown: 'region',
      point: { x: '2026-01-01 00:00:00', series: 'EMEA' },
      leg: 'active_seats',
    })
    expect(sortedNums(seatRows.rows, 'snap_id')).toEqual([202])
  })

  test('single-model timeMode "latest" chart Rows behind returns only the latest snapshot in the clicked bucket', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'mrr_snaps',
      `select * from (values
        (1, date '2026-01-15', 'EMEA', 10.0),
        (2, date '2026-01-31', 'EMEA', 20.0),
        (3, date '2026-02-15', 'EMEA', 30.0)
      ) t(snap_id, snap_date, region, mrr)`,
      { timeColumn: 'snap_date', dimensions: { region: { label: 'Region' } } },
    )
    await engine.saveMetric(owner, {
      id: 'ending_mrr',
      label: 'Ending MRR',
      model: 'mrr_snaps',
      sql: 'sum(mrr)',
      timeMode: 'latest',
      defaultPeriod: '2026-01-01..2026-02-28',
      defaultGrain: 'month',
    })
    await engine.saveDashboard(owner, {
      id: 'latest_dash',
      title: 'Latest Dash',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
      ],
      blocks: [{ id: 'mrr_line', title: 'Ending MRR', type: 'line', metric: 'ending_mrr' }],
    })

    const janRows = await engine.exploreRows(viewer, 'latest_dash', {
      widgetId: 'mrr_line',
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(janRows.total).toBe(1)
    expect(janRows.rows.map((r) => r.mrr)).toEqual([20])

    const standaloneJanRows = await engine.exploreMetricRows(viewer, 'ending_mrr', {
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(standaloneJanRows.total).toBe(1)
    expect(standaloneJanRows.rows.map((r) => r.mrr)).toEqual([20])

    await engine.saveDashboard(owner, {
      id: 'latest_fixed_grain_dash',
      title: 'Latest Fixed Grain Dash',
      blocks: [
        {
          id: 'mrr_fixed_month',
          title: 'Ending MRR (Fixed Month)',
          type: 'line',
          metric: 'ending_mrr',
          grain: 'month',
        },
      ],
    })

    const fixedDash = await engine.dashboard(viewer, 'latest_fixed_grain_dash')
    expect(fixedDash.widgets[0]?.rowsBehind).toBe(true)

    const fixedJanRows = await engine.exploreRows(viewer, 'latest_fixed_grain_dash', {
      widgetId: 'mrr_fixed_month',
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(fixedJanRows.total).toBe(1)
    expect(fixedJanRows.rows.map((r) => r.mrr)).toEqual([20])
  })

  test('derived line widget with grain "auto" resolves autoGrain for Rows behind bucket clicks', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'deals',
      `select * from (values
        (1, date '2026-01-10', 'EMEA', 100.0),
        (2, date '2026-02-10', 'EMEA', 200.0)
      ) t(id, closed_at, region, amount)`,
      { timeColumn: 'closed_at', dimensions: { region: { label: 'Region' } } },
    )
    await engine.saveModel(
      owner,
      'spend',
      `select * from (values
        (11, date '2026-01-10', 'EMEA', 50.0),
        (12, date '2026-02-10', 'EMEA', 100.0)
      ) t(spend_id, spend_date, region, cost)`,
      { timeColumn: 'spend_date', dimensions: { region: { label: 'Region' } } },
    )
    await engine.saveMetric(owner, { id: 'rev', label: 'Rev', model: 'deals', sql: 'sum(amount)' })
    await engine.saveMetric(owner, { id: 'cost', label: 'Cost', model: 'spend', sql: 'sum(cost)' })
    await engine.saveMetric(owner, {
      id: 'roas',
      label: 'ROAS',
      metrics: { r: 'rev', c: 'cost' },
      sql: 'r / nullif(c, 0)',
    })
    await engine.saveDashboard(owner, {
      id: 'auto_grain_dash',
      title: 'Auto Grain',
      blocks: [
        {
          id: 'roas_auto',
          title: 'ROAS Auto',
          type: 'line',
          metric: 'roas',
          period: '2026-01-01..2026-02-28',
          grain: 'auto',
        },
      ],
    })

    const explored = await engine.explore(viewer, 'auto_grain_dash', { widgetId: 'roas_auto' })
    expect(explored.widget.error).toBeNull()
    const firstPeriod = explored.widget.result?.rows[0]?.period
    expect(typeof firstPeriod).toBe('string')

    const rowsBehind = await engine.exploreRows(viewer, 'auto_grain_dash', {
      widgetId: 'roas_auto',
      point: { x: String(firstPeriod) },
      leg: 'rev',
    })
    expect(rowsBehind.total).toBeGreaterThanOrEqual(1)
  })
})
