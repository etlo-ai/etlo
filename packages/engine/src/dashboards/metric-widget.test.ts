import { describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import type { MetricResolutionContext } from '../metrics/index.ts'
import type { MetricDef } from '../shared/metrics.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import type { DashboardFilter, WidgetDef } from '../shared/types.ts'
import {
  buildStandaloneMetricDashboard,
  compileAnyWidget,
  compileWidgetCut,
  effectiveWidget,
  resolveWidget,
  widgetCacheSnapshots,
  widgetDependencies,
  widgetDisplay,
  widgetRowSource,
} from './compile/index.ts'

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

const ENDING_ARR: MetricDef = {
  id: 'ending_arr',
  label: 'Ending ARR',
  model: 'deals',
  sql: 'sum(amount)',
  timeMode: 'latest',
  defaultPeriod: 'last_90_days',
  defaultGrain: 'month',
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

function makeCtx(extraUnreadable: [string, string][] = []): MetricResolutionContext {
  return {
    metricsById: new Map([
      [WON_REVENUE.id, WON_REVENUE],
      [ENDING_ARR.id, ENDING_ARR],
      [AD_SPEND.id, AD_SPEND],
      [ROAS.id, ROAS],
    ]),
    unreadableById: new Map(extraUnreadable),
    modelsByName: new Map([
      [DEALS_MODEL.name, DEALS_MODEL],
      [SPEND_MODEL.name, SPEND_MODEL],
    ]),
    modelColumnsByName: new Map([
      [DEALS_MODEL.name, ['id', 'closed_at', 'geo_region', 'owner', 'is_won', 'amount']],
      [SPEND_MODEL.name, ['spend_date', 'mkt_region', 'channel', 'spend']],
    ]),
  }
}

describe('gated widget compilation entrypoint', () => {
  test('compiles single-model metric KPI directly through 1-leg parameterized compiler without fake-SQL synthesis', () => {
    const ctx = makeCtx()
    const filters: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
      { id: 'country', label: 'Country', type: 'select', multiple: true },
      { id: 'owner', label: 'Owner', type: 'select' },
    ]
    const kpi: WidgetDef = {
      id: 'rev_kpi',
      title: '',
      type: 'kpi',
      metric: 'won_revenue',
      filterMap: { country: 'region' },
    }

    const res = resolveWidget(kpi, filters, ctx)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const eff = effectiveWidget(res.widget)
    expect(eff.title).toBe('Won Revenue')
    expect(eff.format).toBe('currency')
    expect(eff.decimals).toBe(0)
    expect(eff.compact).toBe(true)
    expect(eff.goal).toBe(50000)
    expect(eff.rows).toBeUndefined()
    expect(eff.sql).toBeUndefined()
    expect(widgetDisplay(res.widget)?.goal).toBe(50000)
    expect(widgetDependencies(res.widget)).toEqual(['models.deals'])
    expect(widgetCacheSnapshots(res.widget)?.metricSnapshots.has('won_revenue')).toBe(true)

    const compiled = compileAnyWidget(
      kpi,
      filters,
      { period: '2026-01-01..2026-01-31', country: ['EMEA'], owner: 'Alice' },
      TODAY,
      { metrics: ctx },
    )
    expect(compiled.metricDetails?.metrics[0]?.description).toBe('Total closed-won deal revenue')
    expect(compiled.query.filters).toEqual(['country', 'owner', 'period'])
    expect(compiled.query.sql).toContain('models."deals"')
    expect(compiled.query.sql).toContain('"geo_region"')
    expect(compiled.query.sql).toContain('"owner"')
    expect(compiled.query.sql).toContain('AS value')
    expect(compiled.query.sql).toContain('AS previous')
    expect(compiled.query.sql).not.toContain('previous_rows')
    expect(compiled.query.sql).not.toContain('FULL OUTER JOIN')
    expect(compiled.query.comparison?.kind).toBe('previous')

    const overridden = resolveWidget({ ...kpi, goal: 75000, title: 'Q1 Revenue' }, filters, ctx)
    expect(overridden.ok && effectiveWidget(overridden.widget).goal).toBe(75000)
    expect(overridden.ok && effectiveWidget(overridden.widget).title).toBe('Q1 Revenue')
  })

  test('compiles single-model time-series, latest-mode, arbitrary backing-model narrowings, and top-5 breakdown expressions', () => {
    const ctx = makeCtx()
    const line: WidgetDef = {
      id: 'rev_trend',
      title: '',
      type: 'line',
      metric: 'won_revenue',
    }

    const res = resolveWidget(line, [], ctx)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const eff = effectiveWidget(res.widget)
    expect(eff.x).toBe('period')
    expect(eff.y).toBe('value')
    expect(eff.series).toBe('series')
    expect(eff.breakdowns).toEqual([
      { column: 'owner', label: 'Owner' },
      { column: 'region', label: 'Region' },
    ])
    expect(eff.referenceLines).toEqual([{ value: 50000, label: 'Target' }])

    const rowSource = widgetRowSource(res.widget)
    expect(rowSource.kind).toBe('metric')
    if (rowSource.kind === 'metric') {
      expect(rowSource.mode).toBe('single-model')
      expect(rowSource.narrowableColumns).toEqual([
        'id',
        'closed_at',
        'geo_region',
        'owner',
        'is_won',
        'amount',
        'region',
      ])
      expect(rowSource.dimensionColumns.get('region')).toBe('geo_region')
    }

    const baseCut = compileWidgetCut(res.widget, {}, TODAY)
    expect(baseCut.grain).toBe('month')
    expect(baseCut.grainColumn).toBe('period')
    expect(baseCut.sql).toContain('date_trunc')
    expect(baseCut.sql).not.toContain('FULL OUTER JOIN')

    const narrowedCut = compileWidgetCut(res.widget, {}, TODAY, {
      breakdown: 'region',
      breakdownSql: (bind) => `(CASE WHEN "region" IN (${bind('EMEA')}) THEN "region" ELSE 'Other' END)`,
      narrowings: [
        { column: 'amount', value: 100 },
        { column: 'region', value: 'EMEA' },
      ],
    })
    expect(narrowedCut.sql).toContain('"amount" =')
    expect(narrowedCut.sql).toContain('"geo_region" =')
    expect(narrowedCut.sql).toContain('WHEN "geo_region" IN')
    expect(narrowedCut.sql).not.toContain('FULL OUTER JOIN')

    const latestRes = resolveWidget(
      { id: 'arr_line', title: 'ARR', type: 'line', metric: 'ending_arr' },
      [],
      ctx,
    )
    expect(latestRes.ok).toBe(true)
    if (latestRes.ok) {
      const latestQuery = compileWidgetCut(latestRes.widget, {}, TODAY)
      expect(latestQuery.sql).toContain('bucket_latest')
      expect(latestQuery.sql).not.toContain('FULL OUTER JOIN')
    }

    const suppressed = resolveWidget({ ...line, referenceLines: [] }, [], ctx)
    expect(suppressed.ok && effectiveWidget(suppressed.widget).referenceLines).toEqual([])
  })

  test('compiles derived and multi-metric widgets through leg-join compiler, projects multi-leg row source, and refuses unshared breakdowns', () => {
    const ctx = makeCtx()
    const filters: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'week' },
      { id: 'region', label: 'Region', type: 'select' },
      { id: 'channel', label: 'Channel', type: 'select' },
    ]
    const chart: WidgetDef = {
      id: 'roas_trend',
      title: '',
      type: 'line',
      metric: 'roas',
    }

    const res = resolveWidget(chart, filters, ctx)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(effectiveWidget(res.widget).breakdowns).toEqual([{ column: 'region', label: 'Region' }])
    expect(effectiveWidget(res.widget).referenceLines).toEqual([{ value: 3, label: 'Target' }])
    expect(effectiveWidget(res.widget).unit).toBe('x')

    const rowSource = widgetRowSource(res.widget)
    expect(rowSource.kind).toBe('metric')
    if (rowSource.kind === 'metric') {
      expect(rowSource.mode).toBe('multi-leg')
      expect(rowSource.narrowableColumns).toEqual(['region'])
      expect(rowSource.leaves.map((l) => l.metric.id)).toEqual(['won_revenue', 'ad_spend'])
    }

    const compiled = compileAnyWidget(chart, filters, { region: 'EMEA' }, TODAY, {
      breakdown: 'region',
      metrics: ctx,
    })
    expect(compiled.query.grain).toBe('week')
    expect(compiled.query.grainFilter).toBe('grain')
    expect(compiled.query.breakdown).toBe('region')
    expect(compiled.query.filters).toEqual(['grain', 'period', 'region'])
    expect(compiled.query.sql).toContain('FULL OUTER JOIN')

    const badBreakdown = resolveWidget({ ...chart, breakdown: 'channel' }, filters, ctx)
    expect(badBreakdown.ok).toBe(false)
    if (!badBreakdown.ok) expect(badBreakdown.error).toMatch(/shared.*region/i)

    const multi: WidgetDef = {
      id: 'rev_spend',
      title: 'Revenue vs Ad Spend',
      type: 'line',
      metrics: ['won_revenue', 'ad_spend'],
    }
    const multiRes = resolveWidget(multi, filters, ctx)
    expect(multiRes.ok).toBe(true)
    if (multiRes.ok) {
      const eff = effectiveWidget(multiRes.widget)
      expect(eff.x).toBe('period')
      expect(eff.y).toEqual(['won_revenue', 'ad_spend'])
      expect(eff.breakdowns).toEqual([{ column: 'region', label: 'Region' }])
      expect(eff.columns?.won_revenue?.label).toBe('Won Revenue')
      expect(eff.columns?.ad_spend?.label).toBe('Ad Spend')
    }
    const multiCompiled = compileAnyWidget(multi, filters, {}, TODAY, { metrics: ctx })
    expect(multiCompiled.query.sql).toContain('FULL OUTER JOIN')
    expect(multiCompiled.query.sql).toContain('"won_revenue"')
    expect(multiCompiled.query.sql).toContain('"ad_spend"')
    expect(() =>
      compileAnyWidget({ ...multi, breakdown: 'owner' }, filters, {}, TODAY, { metrics: ctx }),
    ).toThrow(/shared.*region/i)
  })

  test('resolves SQL widgets through the same opaque handle and builds standalone metric dashboards', () => {
    const ctx = makeCtx()
    const sqlWithRows = resolveWidget(
      {
        id: 'sql_w',
        title: 'SQL',
        type: 'kpi',
        rows: 'select amount from models.deals',
        sql: 'select sum(amount) as value from rows',
      },
      [],
    )
    expect(sqlWithRows.ok).toBe(true)
    if (sqlWithRows.ok) {
      expect(widgetDisplay(sqlWithRows.widget)).toBeNull()
      expect(widgetDependencies(sqlWithRows.widget)).toBeUndefined()
      expect(widgetCacheSnapshots(sqlWithRows.widget)).toBeNull()
      expect(widgetRowSource(sqlWithRows.widget).kind).toBe('sql')
    }

    const sqlWithoutRows = resolveWidget(
      { id: 'sql_plain', title: 'Plain', type: 'kpi', sql: 'select 1 as value' },
      [],
    )
    expect(sqlWithoutRows.ok && widgetRowSource(sqlWithoutRows.widget).kind).toBe('none')

    const standalone = buildStandaloneMetricDashboard(WON_REVENUE, ctx)
    expect(standalone.dashboard.id).toBe('__metric_won_revenue')
    expect(standalone.leafTables).toEqual(['models.deals'])
    expect(standalone.dashboard.filters?.map((f) => f.id)).toEqual(['period', 'grain', 'owner', 'region'])
  })

  test('fails closed with isolated error for unreadable or unknown metrics', () => {
    const ctx = makeCtx([['broken_m', 'Metric "broken_m" has invalid SQL']])
    const badUnreadable = resolveWidget({ id: 'w1', title: '', type: 'kpi', metric: 'broken_m' }, [], ctx)
    expect(badUnreadable.ok).toBe(false)
    if (!badUnreadable.ok) expect(badUnreadable.error).toContain('invalid SQL')

    const badMissing = resolveWidget({ id: 'w2', title: '', type: 'kpi', metric: 'ghost' }, [], ctx)
    expect(badMissing.ok).toBe(false)
    if (!badMissing.ok) expect(badMissing.error).toMatch(/Unknown metric "ghost"/i)
  })

  test('clears breakdowns on categorical, pie, and kpi metric widgets instead of leaking input breakdowns', () => {
    const ctx = makeCtx()
    const filters: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
    ]
    const declared = [{ column: 'region' }, { column: 'owner' }]

    const catSingle = resolveWidget(
      {
        id: 'rev_by_region',
        title: 'Net revenue by region',
        type: 'bar',
        metric: 'won_revenue',
        grain: null,
        breakdown: 'region',
        breakdowns: declared,
      },
      filters,
      ctx,
    )
    expect(catSingle.ok).toBe(true)
    if (catSingle.ok) {
      const eff = effectiveWidget(catSingle.widget)
      expect(eff.x).toBe('region')
      expect(eff.series).toBeUndefined()
      expect(eff.breakdowns).toBeUndefined()
      expect(eff.breakdown).toBeUndefined()
    }

    const catDerived = resolveWidget(
      {
        id: 'roas_by_region',
        title: 'ROAS by region',
        type: 'bar',
        metric: 'roas',
        grain: null,
        breakdown: 'region',
        breakdowns: [{ column: 'region' }],
      },
      filters,
      ctx,
    )
    expect(catDerived.ok).toBe(true)
    if (catDerived.ok) {
      const eff = effectiveWidget(catDerived.widget)
      expect(eff.x).toBe('region')
      expect(eff.breakdowns).toBeUndefined()
      expect(eff.breakdown).toBeUndefined()
    }

    const catMulti = resolveWidget(
      {
        id: 'rev_vs_spend_by_region',
        title: 'Rev vs Spend by Region',
        type: 'bar',
        metrics: ['won_revenue', 'ad_spend'],
        grain: null,
        breakdown: 'region',
        breakdowns: [{ column: 'region' }],
      },
      filters,
      ctx,
    )
    expect(catMulti.ok).toBe(true)
    if (catMulti.ok) {
      const eff = effectiveWidget(catMulti.widget)
      expect(eff.x).toBe('region')
      expect(eff.breakdowns).toBeUndefined()
    }

    const pieByRegion = resolveWidget(
      {
        id: 'rev_pie',
        title: 'Revenue share',
        type: 'pie',
        metric: 'won_revenue',
        breakdown: 'region',
        breakdowns: declared,
      },
      filters,
      ctx,
    )
    expect(pieByRegion.ok).toBe(true)
    if (pieByRegion.ok) {
      const eff = effectiveWidget(pieByRegion.widget)
      expect(eff.x).toBe('region')
      expect(eff.series).toBeUndefined()
      expect(eff.breakdowns).toBeUndefined()
      expect(eff.breakdown).toBeUndefined()
    }

    const pieByPeriod = resolveWidget(
      {
        id: 'rev_pie_period',
        title: 'Revenue by month',
        type: 'pie',
        metric: 'won_revenue',
      },
      filters,
      ctx,
    )
    expect(pieByPeriod.ok).toBe(true)
    if (pieByPeriod.ok) {
      const eff = effectiveWidget(pieByPeriod.widget)
      expect(eff.x).toBe('period')
      expect(eff.series).toBeUndefined()
      expect(eff.breakdowns).toBeUndefined()
    }

    const kpiWithBreakdowns = resolveWidget(
      {
        id: 'rev_kpi',
        title: 'Revenue',
        type: 'kpi',
        metric: 'won_revenue',
        breakdowns: declared,
      },
      filters,
      ctx,
    )
    expect(kpiWithBreakdowns.ok).toBe(true)
    if (kpiWithBreakdowns.ok) {
      expect(effectiveWidget(kpiWithBreakdowns.widget).breakdowns).toBeUndefined()
    }
  })

  test('refuses invalid metric widget axis and breakdown combinations with actionable errors', () => {
    const ctx = makeCtx()
    const filters: DashboardFilter[] = [
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
    ]
    const expectFail = (widget: WidgetDef, pattern: RegExp, customCtx = ctx, f = filters) => {
      const res = resolveWidget(widget, f, customCtx)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error).toMatch(pattern)
    }

    expectFail(
      { id: 'k1', title: 'KPI', type: 'kpi', metric: 'won_revenue', breakdown: 'region' },
      /kpi.*breakdown/i,
    )
    expectFail(
      { id: 'p1', title: 'Pie', type: 'pie', metric: 'won_revenue', grain: 'month', breakdown: 'region' },
      /pie.*grain.*breakdown/i,
    )
    expectFail(
      { id: 'b1', title: 'Bar', type: 'bar', metric: 'won_revenue', grain: null },
      /no time grain and no breakdown.*region/i,
    )
    expectFail(
      { id: 'p2', title: 'Pie', type: 'pie', metric: 'won_revenue', grain: null },
      /no time grain and no breakdown/i,
    )
    expectFail(
      { id: 'd1', title: 'ROAS', type: 'line', metric: 'roas', breakdown: 'region', breakdowns: [] },
      /empty/i,
    )
    expectFail(
      {
        id: 's1',
        title: 'Rev',
        type: 'line',
        metric: 'won_revenue',
        breakdown: 'region',
        breakdowns: [{ column: 'owner' }],
      },
      /not in breakdowns/i,
    )
    expectFail(
      {
        id: 'dup1',
        title: 'ROAS',
        type: 'line',
        metric: 'roas',
        breakdowns: [{ column: 'region' }, { column: 'region' }],
      },
      /more than once/i,
    )

    const noTimeModel: ModelFile = {
      name: 'accounts',
      sql: 'select 1',
      sidecar: { kind: 'valid', checks: [] },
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
      modelColumnsByName: new Map([[noTimeModel.name, ['id']]]),
    }
    expect(
      resolveWidget({ id: 'nt_kpi', title: '', type: 'kpi', metric: 'account_count' }, [], noTimeCtx).ok,
    ).toBe(true)
    expect(
      resolveWidget({ id: 'nt_tbl', title: '', type: 'table', metric: 'account_count' }, [], noTimeCtx).ok,
    ).toBe(true)
    expectFail(
      { id: 'nt_bar', title: '', type: 'bar', metric: 'account_count' },
      /no time grain and no breakdown.*none/i,
      noTimeCtx,
      [],
    )
  })
})
