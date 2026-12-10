import { describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import {
  compileMetricQuery,
  compileMultiMetricQuery,
  type MetricResolutionContext,
} from '../metrics/index.ts'
import type { MetricDef } from '../shared/metrics.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import type { DashboardFilter, QueryResult, WidgetDef } from '../shared/types.ts'
import { compileAnyWidget, resolveWidget } from './compile/index.ts'
import { completePeriodsProblem, widgetProblem } from './widget-validation.ts'

const TODAY = parseDay('2026-01-31')!

const DEALS_MODEL: ModelFile = {
  name: 'deals',
  sql: 'select 1',
  sidecar: {
    kind: 'valid',
    checks: [],
    timeColumn: 'closed_at',
    dimensions: {
      region: { label: 'Region', column: 'geo_region' },
      owner: { label: 'Owner' },
    },
  },
}

const SPEND_MODEL: ModelFile = {
  name: 'ad_spend_daily',
  sql: 'select 1',
  sidecar: {
    kind: 'valid',
    checks: [],
    timeColumn: 'spend_date',
    dimensions: {
      region: { label: 'Region', column: 'mkt_region' },
      channel: { label: 'Channel' },
    },
  },
}

const WON_REVENUE: MetricDef = {
  id: 'won_revenue',
  label: 'Won Revenue',
  description: 'Total closed-won deal revenue',
  model: 'deals',
  sql: 'sum(amount)',
  rows: 'is_won',
  defaultPeriod: 'last_90_days',
  defaultGrain: 'month',
  target: 50000,
  format: 'currency',
  decimals: 0,
  compact: true,
}

const AD_SPEND: MetricDef = {
  id: 'ad_spend',
  label: 'Ad Spend',
  description: 'Paid marketing spend',
  model: 'ad_spend_daily',
  sql: 'sum(spend)',
  defaultPeriod: 'last_90_days',
  defaultGrain: 'month',
  format: 'currency',
  decimals: 0,
}

const ROAS: MetricDef = {
  id: 'roas',
  label: 'ROAS',
  description: 'Won Revenue divided by Ad Spend',
  metrics: { rev: 'won_revenue', spend: 'ad_spend' },
  sql: 'rev / nullif(spend, 0)',
  defaultPeriod: 'last_90_days',
  defaultGrain: 'month',
  target: 3,
  format: 'number',
  decimals: 2,
  unit: 'x',
}

function makeCtx(): MetricResolutionContext {
  return {
    metricsById: new Map([
      [WON_REVENUE.id, WON_REVENUE],
      [AD_SPEND.id, AD_SPEND],
      [ROAS.id, ROAS],
    ]),
    unreadableById: new Map(),
    modelsByName: new Map([
      [DEALS_MODEL.name, DEALS_MODEL],
      [SPEND_MODEL.name, SPEND_MODEL],
    ]),
    modelColumnsByName: new Map([
      [DEALS_MODEL.name, ['closed_at', 'geo_region', 'owner', 'is_won', 'amount']],
      [SPEND_MODEL.name, ['spend_date', 'mkt_region', 'channel', 'spend']],
    ]),
  }
}

describe('metric widget sort order, pinned period, and metric-native refusals', () => {
  test('orders single-model, derived, and multi-metric categorical widgets largest-first while keeping query_metric alphabetical', () => {
    const ctx = makeCtx()
    const filters: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
    ]

    const singleCat = compileAnyWidget(
      {
        id: 'rev_cat',
        title: 'Revenue by Region',
        type: 'bar',
        metric: 'won_revenue',
        grain: null,
        breakdown: 'region',
      },
      filters,
      {},
      TODAY,
      { metrics: ctx },
    )
    expect(singleCat.query.sql).toContain('ORDER BY value DESC NULLS LAST, 1 ASC')
    expect(singleCat.query.sql).not.toContain('FULL OUTER JOIN')

    const derivedCat = compileAnyWidget(
      {
        id: 'roas_cat',
        title: 'ROAS by Region',
        type: 'bar',
        metric: 'roas',
        grain: null,
        breakdown: 'region',
      },
      filters,
      {},
      TODAY,
      { metrics: ctx },
    )
    expect(derivedCat.query.sql).toContain('ORDER BY value DESC NULLS LAST, 1 ASC')

    const multiCat = compileAnyWidget(
      {
        id: 'multi_cat',
        title: 'Rev vs Spend by Region',
        type: 'bar',
        metrics: ['won_revenue', 'ad_spend'],
        grain: null,
        breakdown: 'region',
      },
      filters,
      {},
      TODAY,
      { metrics: ctx },
    )
    expect(multiCat.query.sql).toContain('ORDER BY "won_revenue" DESC NULLS LAST, 1 ASC')

    const derivedTime = compileAnyWidget(
      { id: 'roas_line', title: 'ROAS Over Time', type: 'line', metric: 'roas', breakdown: 'region' },
      filters,
      {},
      TODAY,
      { metrics: ctx },
    )
    expect(derivedTime.query.sql).toContain('ORDER BY 1, 2')
    expect(derivedTime.query.sql).not.toContain('DESC NULLS LAST')

    const directDerived = compileMetricQuery({
      metric: ROAS,
      metricsById: ctx.metricsById,
      modelsByName: ctx.modelsByName,
      options: { period: 'last_30_days', grain: null, breakdown: 'region' },
      today: TODAY,
    })
    expect(directDerived.primary.sql).toContain('ORDER BY 1')
    expect(directDerived.primary.sql).not.toContain('DESC NULLS LAST')

    const directMulti = compileMultiMetricQuery({
      legs: [
        { alias: 'won_revenue', metricId: 'won_revenue' },
        { alias: 'ad_spend', metricId: 'ad_spend' },
      ],
      metricsById: ctx.metricsById,
      modelsByName: ctx.modelsByName,
      options: { period: 'last_30_days', grain: null, breakdown: 'region' },
      today: TODAY,
    })
    expect(directMulti.primary.sql).toContain('ORDER BY 1')
    expect(directMulti.primary.sql).not.toContain('DESC NULLS LAST')
  })

  test('pins explicit widget.period instead of auto-binding date_range filter (unless filterMap maps it) and computes KPI comparison', () => {
    const ctx = makeCtx()
    const marchToday = parseDay('2026-03-15')!
    const filters: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'this_month' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'period' },
      { id: 'owner', label: 'Owner', type: 'select' },
    ]

    const pinnedSingleKpi = compileAnyWidget(
      { id: 'rev_last_mo', title: '', type: 'kpi', metric: 'won_revenue', period: 'last_month' },
      filters,
      { period: '2026-01-01..2026-01-31', owner: 'Alice' },
      marchToday,
      { metrics: ctx },
    )
    expect(pinnedSingleKpi.query.filters).toEqual(['owner'])
    expect(pinnedSingleKpi.query.sql).toContain('AS previous')
    expect(pinnedSingleKpi.query.sql).not.toContain('previous_rows')
    expect(pinnedSingleKpi.metricDetails?.compiledSql).toContain("'2026-02-01'")
    expect(pinnedSingleKpi.metricDetails?.compiledSql).toContain("'2026-03-01'")
    expect(pinnedSingleKpi.query.comparison).toEqual({
      kind: 'previous',
      from: '2026-01-01',
      to: '2026-02-01',
    })

    const pinnedDerivedKpi = compileAnyWidget(
      { id: 'roas_last_mo', title: '', type: 'kpi', metric: 'roas', period: 'last_month' },
      filters,
      { period: '2026-01-01..2026-01-31' },
      marchToday,
      { metrics: ctx },
    )
    expect(pinnedDerivedKpi.query.filters).toEqual([])
    expect(pinnedDerivedKpi.query.sql).toContain('AS previous')
    expect(pinnedDerivedKpi.query.comparison).toEqual({
      kind: 'previous',
      from: '2026-01-01',
      to: '2026-02-01',
    })

    const pinnedLine = compileAnyWidget(
      { id: 'rev_ytd', title: '', type: 'line', metric: 'won_revenue', period: 'year_to_date' },
      filters,
      { period: 'last_7_days' },
      marchToday,
      { metrics: ctx },
    )
    expect(pinnedLine.query.filters).toEqual(['grain', 'owner'])
    expect(pinnedLine.query.filters).not.toContain('period')
    expect(pinnedLine.metricDetails?.compiledSql).toContain("'2026-01-01'")

    const mappedOverride = compileAnyWidget(
      {
        id: 'rev_mapped',
        title: '',
        type: 'kpi',
        metric: 'won_revenue',
        period: 'last_month',
        filterMap: { period: 'closed_at' },
      },
      filters,
      { period: '2026-01-01..2026-01-31' },
      marchToday,
      { metrics: ctx },
    )
    expect(mappedOverride.query.filters).toContain('period')
    expect(mappedOverride.query.params).toMatchObject({ p1: '2026-01-01', p2: '2026-02-01' })

    const pinnedAllTime = compileAnyWidget(
      { id: 'rev_all', title: '', type: 'kpi', metric: 'won_revenue', period: 'all_time' },
      filters,
      { period: '2026-01-01..2026-01-31' },
      marchToday,
      { metrics: ctx },
    )
    expect(pinnedAllTime.query.filters).toEqual(['owner'])
    expect(pinnedAllTime.query.filters).not.toContain('period')
    expect(pinnedAllTime.query.sql).not.toContain('AS previous')
    expect(pinnedAllTime.query.comparison).toBeNull()

    const pinnedOpenEndedDerived = compileAnyWidget(
      { id: 'roas_since', title: '', type: 'kpi', metric: 'roas', period: '2026-01-01..' },
      filters,
      {},
      marchToday,
      { metrics: ctx },
    )
    expect(pinnedOpenEndedDerived.query.sql).not.toContain('AS previous')
    expect(pinnedOpenEndedDerived.query.comparison).toBeNull()
  })

  test('refuses invalid metric configurations with metric-native messages and zero SQL-widget jargon', () => {
    const ctx = makeCtx()
    const badPeriod = resolveWidget(
      { id: 'p_bad', title: '', type: 'kpi', metric: 'won_revenue', period: 'not_a_period' },
      [],
      ctx,
    )
    expect(badPeriod.ok).toBe(false)
    if (!badPeriod.ok) expect(badPeriod.error).toMatch(/invalid period.*not_a_period/i)

    const noTimeModel: ModelFile = {
      name: 'accounts',
      sql: 'select 1',
      sidecar: { kind: 'valid', checks: [], dimensions: { plan: { label: 'Plan' } } },
    }
    const noTimeMetric: MetricDef = {
      id: 'account_count',
      label: 'Accounts',
      model: 'accounts',
      sql: 'count(*)',
    }
    const noTimeCtx: MetricResolutionContext = {
      metricsById: new Map([[noTimeMetric.id, noTimeMetric]]),
      unreadableById: new Map(),
      modelsByName: new Map([[noTimeModel.name, noTimeModel]]),
      modelColumnsByName: new Map([[noTimeModel.name, ['id', 'plan']]]),
    }

    const timelessPeriod = resolveWidget(
      { id: 'nt_p', title: '', type: 'kpi', metric: 'account_count', period: 'last_30_days' },
      [],
      noTimeCtx,
    )
    expect(timelessPeriod.ok).toBe(false)
    if (!timelessPeriod.ok) expect(timelessPeriod.error).toMatch(/timeColumn/i)

    const timelessGrain = resolveWidget(
      { id: 'nt_g', title: '', type: 'line', metric: 'account_count', grain: 'month' },
      [],
      noTimeCtx,
    )
    expect(timelessGrain.ok).toBe(false)
    if (!timelessGrain.ok) expect(timelessGrain.error).toMatch(/grain.*timeColumn/i)

    const pivotNoGrain = resolveWidget(
      { id: 'piv_ng', title: '', type: 'pivot', metric: 'won_revenue', grain: null, breakdown: 'region' },
      [],
      ctx,
    )
    expect(pivotNoGrain.ok).toBe(false)
    if (!pivotNoGrain.ok) expect(pivotNoGrain.error).toMatch(/pivot.*time grain/i)

    const metricComplete = completePeriodsProblem(
      { id: 'k', title: 'K', type: 'kpi', metric: 'won_revenue', completePeriodsOnly: true },
      null,
    )
    expect(metricComplete).not.toBeNull()
    expect(metricComplete).not.toContain('{{grain')
    expect(metricComplete).not.toContain('in the SQL')

    const manySeries: QueryResult = {
      columns: [
        { name: 'period', type: 'TIMESTAMP', kind: 'date' },
        { name: 'series', type: 'VARCHAR', kind: 'string' },
        { name: 'value', type: 'DOUBLE', kind: 'number' },
      ],
      rows: Array.from({ length: 14 }, (_, i) => ({
        period: '2026-01-01',
        series: `cat_${i}`,
        value: i + 1,
      })),
    }
    const capErr = widgetProblem(
      {
        id: 'm_cap',
        title: 'M',
        type: 'line',
        metric: 'won_revenue',
        x: 'period',
        y: 'value',
        series: 'series',
      },
      manySeries,
    )
    expect(capErr).not.toBeNull()
    expect(capErr).not.toContain('in SQL')

    const limitErr = widgetProblem(
      {
        id: 'm_lim',
        title: 'M',
        type: 'bar',
        metric: 'won_revenue',
        x: 'period',
        y: 'value',
        series: 'series',
        limit: 5,
      },
      manySeries,
    )
    expect(limitErr).not.toBeNull()
    expect(limitErr).toMatch(/grain: null/i)
    expect(limitErr).not.toContain('drop series')
  })

  test('resolves auto grain from the followed date filter with bound or inherited fallback period', () => {
    const ctx = makeCtx()
    const filters: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_month' },
      { id: 'span', label: 'Span', type: 'date_range', default: 'last_90_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'span' },
    ]
    const widget: WidgetDef = {
      id: 'rev_auto_follows',
      title: 'Revenue',
      type: 'line',
      metric: 'won_revenue',
    }

    const compiled = compileAnyWidget(
      widget,
      filters,
      { period: 'last_month', span: 'last_90_days', grain: 'auto' },
      TODAY,
      { metrics: ctx },
    )
    expect(compiled.query.grain).toBe('week')
    expect(compiled.query.filters).toContain('span')
    expect(compiled.query.filters).toContain('period')
    expect(compiled.query.filters).toContain('grain')
    expect(compiled.query.dateFilter).toBe('period')

    const unboundFilters: DashboardFilter[] = [
      { id: 'slice', label: 'Slice', type: 'date_range', default: 'last_month' },
      { id: 'span', label: 'Span', type: 'date_range', default: 'last_90_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'span' },
    ]
    const inheritedFallback = compileAnyWidget(
      widget,
      unboundFilters,
      { slice: 'last_month', span: 'last_90_days', grain: 'auto' },
      TODAY,
      { metrics: ctx },
    )
    expect(inheritedFallback.query.grain).toBe('week')
    expect(inheritedFallback.query.filters).toContain('span')
    expect(inheritedFallback.query.dateFilter).toBeNull()

    const mappedWithPeriod = compileAnyWidget(
      {
        ...widget,
        period: 'last_month',
        filterMap: { period: 'closed_at' },
      },
      filters,
      { period: 'last_month', span: 'last_90_days', grain: 'auto' },
      TODAY,
      { metrics: ctx },
    )
    expect(mappedWithPeriod.query.grain).toBe('week')
    expect(mappedWithPeriod.query.filters).toContain('span')
    expect(mappedWithPeriod.query.dateFilter).toBe('period')
  })
})
