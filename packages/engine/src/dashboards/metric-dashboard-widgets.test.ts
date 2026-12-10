import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { converse, scriptedModel, step, toolOutput, user } from '../agent/agent-fixtures.ts'
import type { DashboardDef } from '../shared/types.ts'
import { cleanup, historyOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

async function setupMetricEngine() {
  const engine = await openTestEngine({ clock: () => new Date('2026-02-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-01-10', 'EMEA', 'Alice', true,  1000.0),
      (2, date '2026-01-20', 'US',   'Bob',   true,  2000.0),
      (3, date '2026-01-25', 'EMEA', 'Alice', false, 500.0),
      (4, date '2026-02-05', 'EMEA', 'Alice', true,  3000.0),
      (5, date '2026-02-10', 'US',   'Bob',   true,  4000.0)
    ) t(id, closed_at, geo_region, owner, is_won, amount)`,
    {
      timeColumn: 'closed_at',
      dimensions: {
        region: { label: 'Region', column: 'geo_region' },
        owner: { label: 'Owner' },
      },
    },
  )
  await engine.saveModel(
    owner,
    'ad_spend_daily',
    `select * from (values
      (date '2026-01-10', 'EMEA', 'google', 500.0),
      (date '2026-01-20', 'US',   'meta',   1000.0),
      (date '2026-02-05', 'EMEA', 'google', 1000.0),
      (date '2026-02-10', 'US',   'meta',   1000.0)
    ) t(spend_date, mkt_region, channel, spend)`,
    {
      timeColumn: 'spend_date',
      dimensions: {
        region: { label: 'Region', column: 'mkt_region' },
        channel: { label: 'Channel' },
      },
    },
  )
  await engine.saveMetric(owner, {
    id: 'won_revenue',
    label: 'Won Revenue',
    description: 'Closed-won deal value',
    model: 'deals',
    sql: 'sum(amount)',
    rows: 'is_won',
    defaultPeriod: 'year_to_date',
    defaultGrain: 'month',
    target: 10000,
    format: 'currency',
    decimals: 0,
  })
  await engine.saveMetric(owner, {
    id: 'ad_spend',
    label: 'Ad Spend',
    description: 'Paid acquisition spend',
    model: 'ad_spend_daily',
    sql: 'sum(spend)',
    defaultPeriod: 'year_to_date',
    defaultGrain: 'month',
    format: 'currency',
    decimals: 0,
  })
  await engine.saveMetric(owner, {
    id: 'roas',
    label: 'ROAS',
    description: 'Won Revenue per dollar of Ad Spend',
    metrics: { rev: 'won_revenue', spend: 'ad_spend' },
    sql: 'rev / nullif(spend, 0)',
    defaultPeriod: 'year_to_date',
    defaultGrain: 'month',
    target: 3,
    format: 'number',
    decimals: 2,
    unit: 'x',
  })
  return engine
}

describe('metric-backed and multi-metric dashboard widgets', () => {
  test('saves, reads, streams, resolves live values, and serves widgetRead/widgetSql for metric, derived, multi-metric, and plain SQL widgets', async () => {
    const engine = await setupMetricEngine()
    const dashboard: DashboardDef = {
      id: 'exec_metrics',
      title: 'Executive Metrics',
      currency: 'USD',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-02-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
        { id: 'country', label: 'Country', type: 'select', multiple: true, options: ['EMEA', 'US'] },
      ],
      blocks: [
        {
          id: 'summary',
          type: 'text',
          markdown: 'Revenue is {{rev_kpi.value}} ({{rev_kpi.change}}).',
        },
        {
          id: 'rev_kpi',
          title: '',
          type: 'kpi',
          metric: 'won_revenue',
          filterMap: { country: 'region' },
        },
        {
          id: 'rev_unfiltered',
          title: 'All-time Revenue',
          type: 'kpi',
          metric: 'won_revenue',
          goal: 20000,
          ignoresFilters: true,
        },
        {
          id: 'rev_trend',
          title: '',
          type: 'line',
          metric: 'won_revenue',
          filterMap: { country: 'region' },
        },
        {
          id: 'roas_trend',
          title: '',
          type: 'line',
          metric: 'roas',
          filterMap: { country: 'region' },
        },
        {
          id: 'rev_vs_spend',
          title: 'Revenue vs Spend',
          type: 'bar',
          metrics: ['won_revenue', 'ad_spend'],
          filterMap: { country: 'region' },
        },
        {
          id: 'plain_sql',
          title: 'Total Deals',
          type: 'kpi',
          sql: 'select count(*) as value from models.deals',
        },
      ],
    }

    const saved = await engine.saveDashboard(owner, dashboard)
    expect(saved.result).toMatchObject({ saved: true })

    const read = await engine.dashboard(owner, 'exec_metrics')
    const byId = new Map(read.widgets.map((w) => [w.id, w]))

    const revKpi = byId.get('rev_kpi')!
    expect(revKpi.error).toBeNull()
    expect(revKpi.result?.rows).toEqual([{ value: 7000, previous: 3000 }])
    expect(revKpi.resolved?.title).toBe('Won Revenue')
    expect(revKpi.resolved?.format).toBe('currency')
    expect(revKpi.resolved?.goal).toBe(10000)
    expect(revKpi.rowsBehind).toBe(true)
    expect(revKpi.metricInfo?.metrics[0]?.description).toBe('Closed-won deal value')
    expect(revKpi.metricInfo?.compiledSql).toContain('models."deals"')

    const revUnfiltered = byId.get('rev_unfiltered')!
    expect(revUnfiltered.resolved?.goal).toBe(20000)
    expect(revUnfiltered.ignoresFilters).toBe(true)

    const revTrend = byId.get('rev_trend')!
    expect(revTrend.error).toBeNull()
    expect(revTrend.resolved?.referenceLines).toEqual([{ value: 10000, label: 'Target' }])
    expect(revTrend.rowsBehind).toBe(true)

    const roasTrend = byId.get('roas_trend')!
    expect(roasTrend.error).toBeNull()
    expect(roasTrend.result?.rows[0]?.value).toBeCloseTo(3.5, 5)
    expect(roasTrend.resolved?.referenceLines).toEqual([{ value: 3, label: 'Target' }])

    const multi = byId.get('rev_vs_spend')!
    expect(multi.error).toBeNull()
    expect(multi.result?.rows[0]?.won_revenue).toBe(7000)
    expect(multi.result?.rows[0]?.ad_spend).toBe(2000)
    expect(multi.resolved?.y).toEqual(['won_revenue', 'ad_spend'])

    const plainSql = byId.get('plain_sql')!
    expect(plainSql.error).toBeNull()
    expect(plainSql.result?.rows).toEqual([{ value: 5 }])
    expect(plainSql.metricInfo).toBeUndefined()

    const filtered = await engine.dashboard(owner, 'exec_metrics', { country: ['EMEA'] })
    const filteredById = new Map(filtered.widgets.map((w) => [w.id, w]))
    expect(filteredById.get('rev_kpi')?.result?.rows).toEqual([{ value: 3000, previous: 1000 }])
    expect(filteredById.get('rev_unfiltered')?.result?.rows).toEqual([{ value: 7000, previous: 3000 }])
    expect(filteredById.get('rev_vs_spend')?.result?.rows[0]?.won_revenue).toBe(3000)
    expect(filteredById.get('rev_vs_spend')?.result?.rows[0]?.ad_spend).toBe(1000)

    const live = await engine.dashboardLiveValues(owner, 'exec_metrics')
    expect(live.unresolved).toEqual([])
    expect(live.liveValues).toContainEqual({
      block: 'summary',
      liveValue: '{{rev_kpi.value}}',
      state: 'value',
      value: 7000,
      format: 'currency',
    })
    expect(live.liveValues).toContainEqual({
      block: 'summary',
      liveValue: '{{rev_kpi.change}}',
      state: 'change',
      value: 7000,
      previous: 3000,
      format: 'currency',
      comparison: { kind: 'previous', from: '2026-01-04', to: '2026-02-01' },
    })

    const stream = await engine.streamDashboard(owner, 'exec_metrics')
    const streamed = new Map(stream.meta.widgets.map((w) => [w.id, w]))
    await stream.streamWidgets((frame) => {
      if (frame.type === 'widget') streamed.set(frame.widget.id, frame.widget)
    })
    expect(streamed.get('rev_kpi')?.result?.rows).toEqual([{ value: 7000, previous: 3000 }])
    expect(streamed.get('rev_kpi')?.resolved?.goal).toBe(10000)
    expect(streamed.get('rev_vs_spend')?.result?.rows[0]?.won_revenue).toBe(7000)

    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Net Won Revenue',
      description: 'Doubled revenue test',
      model: 'deals',
      sql: 'sum(amount) * 2',
      rows: 'is_won',
      defaultPeriod: 'year_to_date',
      defaultGrain: 'month',
      target: 15000,
      format: 'currency',
      decimals: 0,
    })
    const afterEdit = await engine.dashboard(owner, 'exec_metrics')
    const afterById = new Map(afterEdit.widgets.map((w) => [w.id, w]))
    expect(afterById.get('rev_kpi')?.result?.rows).toEqual([{ value: 14000, previous: 6000 }])
    expect(afterById.get('rev_kpi')?.resolved?.title).toBe('Net Won Revenue')
    expect(afterById.get('rev_kpi')?.resolved?.goal).toBe(15000)
    expect(afterById.get('roas_trend')?.result?.rows[0]?.value).toBeCloseTo(7, 5)

    const widgetSql = await engine.widgetSql(owner, 'exec_metrics', 'rev_vs_spend', { country: ['EMEA'] })
    expect(widgetSql.sql).toContain('FULL OUTER JOIN')
    expect(widgetSql.filters).toContain('country')

    const widgetRead = await engine.widgetRead(owner, 'exec_metrics', 'roas_trend', { country: ['EMEA'] })
    expect(widgetRead.read.result?.rows[0]?.value).toBeCloseTo(6, 5)
    expect(widgetRead.sql).toContain('FULL OUTER JOIN')

    expect(read.tables).toContain('models.deals')
    expect(read.tables).toContain('models.ad_spend_daily')
  })

  test('refuses saving multi-metric widget with unshared breakdown and isolates unreadable metrics at read time', async () => {
    const engine = await setupMetricEngine()
    const invalidMulti: DashboardDef = {
      id: 'bad_multi',
      title: 'Bad Multi',
      blocks: [
        {
          id: 'bad',
          title: 'Bad Breakdown',
          type: 'bar',
          metrics: ['won_revenue', 'ad_spend'],
          breakdown: 'channel',
        },
      ],
    }
    const rejected = await engine.saveDashboard(owner, invalidMulti)
    expect(rejected.result.saved).toBe(false)
    if (!rejected.result.saved) {
      expect(rejected.result.errors[0]?.error).toMatch(/shared.*region/i)
    }

    const validDash: DashboardDef = {
      id: 'isolated',
      title: 'Isolated',
      blocks: [
        { id: 'rev_kpi', title: 'Won Revenue', type: 'kpi', metric: 'won_revenue' },
        { id: 'spend_kpi', title: 'Ad Spend', type: 'kpi', metric: 'ad_spend' },
        { id: 'plain', title: 'Plain', type: 'kpi', sql: 'select 42 as value' },
      ],
    }
    const saved = await engine.saveDashboard(owner, validDash)
    expect(saved.result.saved).toBe(true)

    await writeFile(join(workspaceOf(engine).root, 'metrics', 'won_revenue.json'), '{not valid json')

    const read = await engine.dashboard(owner, 'isolated')
    const byId = new Map(read.widgets.map((w) => [w.id, w]))
    expect(byId.get('rev_kpi')?.error).toMatch(/unreadable|JSON/i)
    expect(byId.get('spend_kpi')?.error).toBeNull()
    expect(byId.get('spend_kpi')?.result?.rows).toEqual([{ value: 3500, previous: null }])
    expect(byId.get('plain')?.error).toBeNull()
    expect(byId.get('plain')?.result?.rows).toEqual([{ value: 42 }])
  })

  test('editing a metric during an agent turn computes Value Changes for all affected metric-backed widgets', async () => {
    const { model, prompts } = scriptedModel([
      step({
        tool: 'save_metric',
        input: {
          id: 'won_revenue',
          label: 'Won Revenue',
          model: 'deals',
          sql: 'sum(amount) * 2',
          rows: 'is_won',
          defaultPeriod: 'year_to_date',
          defaultGrain: 'month',
        },
      }),
      step({ text: 'Updated won_revenue.' }),
    ])
    const engine = await openTestEngine({
      blank: false,
      clock: () => new Date('2026-02-15T12:00:00Z'),
      languageModel: async () => model,
    })
    await engine.saveModel(
      owner,
      'deals',
      `select * from (values
        (1, date '2026-01-10', 'EMEA', true,  1000.0),
        (2, date '2026-02-05', 'EMEA', true,  3000.0)
      ) t(id, closed_at, geo_region, is_won, amount)`,
      { timeColumn: 'closed_at', dimensions: { region: { label: 'Region', column: 'geo_region' } } },
    )
    await engine.saveModel(
      owner,
      'ad_spend_daily',
      `select * from (values
        (date '2026-01-10', 'EMEA', 500.0),
        (date '2026-02-05', 'EMEA', 1000.0)
      ) t(spend_date, mkt_region, spend)`,
      { timeColumn: 'spend_date', dimensions: { region: { label: 'Region', column: 'mkt_region' } } },
    )
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: 'is_won',
      defaultPeriod: 'year_to_date',
      defaultGrain: 'month',
    })
    await engine.saveMetric(owner, {
      id: 'ad_spend',
      label: 'Ad Spend',
      model: 'ad_spend_daily',
      sql: 'sum(spend)',
      defaultPeriod: 'year_to_date',
      defaultGrain: 'month',
    })
    await engine.saveMetric(owner, {
      id: 'roas',
      label: 'ROAS',
      metrics: { rev: 'won_revenue', spend: 'ad_spend' },
      sql: 'rev / nullif(spend, 0)',
      defaultPeriod: 'year_to_date',
      defaultGrain: 'month',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'vc_dash',
      title: 'Value Change Dashboard',
      blocks: [
        { id: 'rev_kpi', title: 'Won Revenue', type: 'kpi', metric: 'won_revenue', period: 'year_to_date' },
        { id: 'roas_kpi', title: 'ROAS', type: 'kpi', metric: 'roas', period: 'year_to_date' },
        { id: 'spend_kpi', title: 'Ad Spend', type: 'kpi', metric: 'ad_spend', period: 'year_to_date' },
      ],
    })
    expect(saved.result.saved).toBe(true)

    await converse(engine, { messages: [user('Double won_revenue')] })

    const out = toolOutput(prompts[1], 'save_metric') as {
      type: 'json'
      value: {
        valueChanges: {
          changed: { widget: { id: string } }[]
          unchanged: number
          othersMoved: { widgets: number }
        }
      }
    }
    expect(out.value.valueChanges.othersMoved.widgets).toBe(0)
    expect(out.value.valueChanges.changed.map((w) => w.widget.id).sort()).toEqual([
      'monthly_revenue',
      'rev_kpi',
      'roas_kpi',
    ])
    expect(out.value.valueChanges.changed.some((w) => w.widget.id === 'spend_kpi')).toBe(false)
    expect(out.value.valueChanges.unchanged).toBeGreaterThanOrEqual(1)

    const [latest] = await historyOf(engine).log(1)
    expect(latest?.turnId).toBeTruthy()
    const kept = await engine.keptValueChanges(owner, latest!.turnId!)
    expect(kept.kind).toBe('kept')
    if (kept.kind === 'kept') {
      expect(kept.changes.changed.map((w) => w.widget.id).sort()).toEqual([
        'monthly_revenue',
        'rev_kpi',
        'roas_kpi',
      ])
    }
  })

  test('supports Explore view (grain, breakdown, comparison, calculation, single-model rows behind) on metric widgets and standalone metric Explore', async () => {
    const engine = await setupMetricEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'explore_metrics',
      title: 'Explore Metrics',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-02-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
      ],
      blocks: [
        { id: 'rev_line', title: 'Won Revenue', type: 'line', metric: 'won_revenue' },
        { id: 'roas_line', title: 'ROAS', type: 'line', metric: 'roas' },
        { id: 'rev_spend', title: 'Revenue vs Spend', type: 'bar', metrics: ['won_revenue', 'ad_spend'] },
      ],
    })
    expect(saved.result.saved).toBe(true)

    const revExplored = await engine.explore(owner, 'explore_metrics', {
      widgetId: 'rev_line',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'region',
    })
    expect(revExplored.widget.error).toBeNull()
    expect(revExplored.breakdown).toBe('region')
    expect(revExplored.breakdowns.map((b) => b.column)).toEqual(['owner', 'region'])
    expect(revExplored.hasRows).toBe(true)
    expect(revExplored.widget.result?.rows.length).toBe(4)
    expect(revExplored.widget.metricInfo?.metrics[0]?.id).toBe('won_revenue')

    const revCompared = await engine.explore(owner, 'explore_metrics', {
      widgetId: 'rev_line',
      filters: { period: '2026-02-01..2026-02-28', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    expect(revCompared.widget.error).toBeNull()
    expect(revCompared.comparison).toBe('previous')
    expect(revCompared.comparisonData).not.toBeNull()
    expect(revCompared.calculation).toEqual({ kind: 'cumulative' })

    const rowsBehind = await engine.exploreRows(owner, 'explore_metrics', {
      widgetId: 'rev_line',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'region',
      point: { x: '2026-01-01', series: 'EMEA' },
    })
    expect(rowsBehind.total).toBe(1)
    expect(rowsBehind.rows[0]?.id).toBe(1)

    const roasCompared = await engine.explore(owner, 'explore_metrics', {
      widgetId: 'roas_line',
      filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
      comparison: 'previous',
    })
    expect(roasCompared.widget.error).toBeNull()
    expect(roasCompared.comparisonData).not.toBeNull()
    expect(roasCompared.breakdowns.map((b) => b.column)).toEqual(['region'])

    await expect(
      engine.explore(owner, 'explore_metrics', {
        widgetId: 'rev_spend',
        breakdown: 'channel',
      }),
    ).rejects.toThrow(/shared|not in breakdowns|not allowed/i)

    const standalone = await engine.exploreMetric(owner, 'won_revenue', {
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'region',
    })
    expect(standalone.widget.error).toBeNull()
    expect(standalone.dashboard.filters?.map((f) => f.id)).toEqual(['period', 'grain', 'owner', 'region'])
    expect(standalone.widget.result?.rows.length).toBe(4)

    const standaloneRows = await engine.exploreMetricRows(owner, 'won_revenue', {
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      breakdown: 'region',
      point: { x: '2026-02-01', series: 'US' },
    })
    expect(standaloneRows.total).toBe(1)
    expect(standaloneRows.rows[0]?.id).toBe(5)

    const physNarrow = await engine.explore(owner, 'explore_metrics', {
      widgetId: 'rev_line',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      narrowings: [{ column: 'amount', value: 3000 }],
    })
    expect(physNarrow.widget.error).toBeNull()
    expect(physNarrow.widget.result?.rows).toEqual([
      { period: '2026-02-01 00:00:00', series: null, value: 3000 },
    ])
    const physRows = await engine.exploreRows(owner, 'explore_metrics', {
      widgetId: 'rev_line',
      filters: { period: '2026-01-01..2026-02-28', grain: 'month' },
      narrowings: [{ column: 'amount', value: 3000 }],
      point: { x: '2026-02-01' },
    })
    expect(physRows.rows.map((r) => Number(r.id))).toEqual([4])
  })
})
