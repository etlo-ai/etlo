import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { UnconfirmedReaders } from '../shared/readers.ts'
import { cleanup, demoEngine, owner, streamRecordsOf, workspaceOf } from '../testing/harness.ts'

afterEach(async () => {
  setSystemTime()
  await cleanup()
})

describe('metric readers and column lineage', () => {
  test('refuses deleting a model read by a metric and lists the metric as a reader', async () => {
    const engine = await demoEngine()
    await engine.saveModel(
      owner,
      'won_deals',
      'select id, amount, closed_at, owner from models.deals where is_won',
    )
    await engine.saveMetric(owner, {
      id: 'won_amount',
      label: 'Won Amount',
      model: 'won_deals',
      sql: 'sum(amount)',
    })

    let caught: unknown
    try {
      await engine.deleteModel(owner, 'won_deals')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(UnconfirmedReaders)
    expect((caught as UnconfirmedReaders).readers).toEqual([{ kind: 'metric', id: 'won_amount' }])

    await engine.deleteMetric(owner, 'won_amount')
    await engine.deleteModel(owner, 'won_deals')
  })

  test('traces column and table lineage from source stream through model to metric (sql and rows)', async () => {
    const engine = await demoEngine()
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: 'is_won',
    })

    const sourceAmount = await engine.lineage(owner, 'demo.deal', 'amount')
    expect(sourceAmount.downstream.metrics).toContainEqual({
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      via: 'projection',
      clauses: [],
      partial: false,
    })

    const modelIsWon = await engine.lineage(owner, 'models.deals', 'is_won')
    expect(modelIsWon.downstream.metrics).toContainEqual({
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      via: 'filter',
      clauses: ['where'],
      partial: false,
    })

    const modelTable = await engine.lineage(owner, 'models.deals')
    expect(modelTable.downstream.metrics).toContainEqual({
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      via: 'projection',
      clauses: [],
      partial: false,
    })
  })

  test('blocks deleting an input metric read by a derived metric and traces transitive lineage through derived metrics', async () => {
    const engine = await demoEngine()
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: 'is_won',
    })
    await engine.saveMetric(owner, {
      id: 'won_deals',
      label: 'Won Deals',
      model: 'deals',
      sql: 'count(*)',
      rows: 'is_won',
    })
    await engine.saveMetric(owner, {
      id: 'avg_deal_size',
      label: 'Average Deal Size',
      metrics: { rev: 'won_revenue', deals: 'won_deals' },
      sql: 'rev / nullif(deals, 0)',
    })
    await engine.saveMetric(owner, {
      id: 'scaled_deal_size',
      label: 'Scaled Deal Size',
      metrics: { avg: 'avg_deal_size', deals: 'won_deals' },
      sql: 'avg + deals * 0',
    })

    expect(await engine.metricReaders(owner, 'won_revenue')).toEqual([
      { kind: 'dashboard', id: 'sales' },
      { kind: 'metric', id: 'avg_deal_size' },
      { kind: 'metric', id: 'revenue_per_closed_deal' },
    ])
    expect(await engine.metricReaders(owner, 'won_deals')).toEqual([
      { kind: 'metric', id: 'avg_deal_size' },
      { kind: 'metric', id: 'scaled_deal_size' },
    ])

    let caught: unknown
    try {
      await engine.deleteMetric(owner, 'won_revenue')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(UnconfirmedReaders)
    expect((caught as UnconfirmedReaders).readers).toEqual([
      { kind: 'dashboard', id: 'sales' },
      { kind: 'metric', id: 'avg_deal_size' },
      { kind: 'metric', id: 'revenue_per_closed_deal' },
    ])

    const sourceAmount = await engine.lineage(owner, 'demo.deal', 'amount')
    expect(sourceAmount.downstream.metrics).toContainEqual({
      id: 'avg_deal_size',
      label: 'Average Deal Size',
      model: null,
      via: 'projection',
      clauses: [],
      partial: false,
    })
    expect(sourceAmount.downstream.metrics).toContainEqual({
      id: 'scaled_deal_size',
      label: 'Scaled Deal Size',
      model: null,
      via: 'projection',
      clauses: [],
      partial: false,
    })

    const modelIsWon = await engine.lineage(owner, 'models.deals', 'is_won')
    expect(modelIsWon.downstream.metrics).toContainEqual({
      id: 'avg_deal_size',
      label: 'Average Deal Size',
      model: null,
      via: 'filter',
      clauses: ['where'],
      partial: false,
    })

    await engine.deleteMetric(owner, 'scaled_deal_size')
    await engine.deleteMetric(owner, 'avg_deal_size')
    await engine.deleteDashboard(owner, 'sales')
    await engine.deleteMetric(owner, 'revenue_per_closed_deal')
    await engine.deleteMetric(owner, 'won_revenue')
    expect((await engine.metricList(owner)).metrics.map((m) => m.id)).toContain('won_deals')
    expect((await engine.metricList(owner)).metrics.map((m) => m.id)).not.toContain('won_revenue')
  })

  test('unions trust envelopes across all legs: oldest upstream sync asOf and combined stream + model check warnings', async () => {
    const engine = await demoEngine()
    const initialRecords = await streamRecordsOf(engine).of('demo')
    const dealSyncedAt = initialRecords.find((r) => r.stream === 'deal')?.lastSucceededAt
    expect(dealSyncedAt).toBeTruthy()

    const workspace = workspaceOf(engine)
    const demoSource = (await workspace.sources()).find((source) => source.id === 'demo')!
    await workspace.saveSource({ ...demoSource, streams: { deal: { enabled: false } } })
    setSystemTime(new Date(Date.parse(dealSyncedAt!) + 3_600_000))
    await engine.sync(owner, 'demo')

    const updatedRecords = await streamRecordsOf(engine).of('demo')
    const companySyncedAt = updatedRecords.find((r) => r.stream === 'company')?.lastSucceededAt
    expect(companySyncedAt).toBeTruthy()
    expect(companySyncedAt! > dealSyncedAt!).toBe(true)

    await engine.saveModel(owner, 'deal_totals', 'select id, amount from demo.deal')
    await engine.saveModel(owner, 'company_totals', 'select id, name from demo.company', {
      checks: [
        {
          id: 'always_warn_company',
          kind: 'sql',
          sql: 'select id from {{this}}',
          description: 'Warning check on company_totals',
          onFail: 'warn',
        },
      ],
    })

    await engine.saveMetric(owner, {
      id: 'deal_sum',
      label: 'Deal Sum',
      model: 'deal_totals',
      sql: 'sum(amount)',
    })
    await engine.saveMetric(owner, {
      id: 'company_count',
      label: 'Company Count',
      model: 'company_totals',
      sql: 'count(*)',
    })
    await engine.saveMetric(owner, {
      id: 'revenue_per_company',
      label: 'Revenue per Company',
      metrics: { revenue: 'deal_sum', companies: 'company_count' },
      sql: 'revenue / nullif(companies, 0)',
    })

    const companyOnly = await engine.queryMetric(owner, { metric: 'company_count' })
    expect(companyOnly.trust.asOf).toBe(companySyncedAt!)

    const result = await engine.queryMetric(owner, { metric: 'revenue_per_company' })
    expect(result.rows).toHaveLength(1)
    expect(typeof result.rows[0]!.value).toBe('number')
    expect(result.tables).toEqual(['models.company_totals', 'models.deal_totals'])
    expect(result.trust.asOf).toBe(dealSyncedAt!)
    expect(result.trust.warnings?.some((w) => w.kind === 'stream' && w.stream === 'deal')).toBe(true)
    expect(
      result.trust.warnings?.some(
        (w) =>
          w.kind === 'model_checks' &&
          w.model === 'company_totals' &&
          w.failedChecks.includes('always_warn_company'),
      ),
    ).toBe(true)
  })

  test('blocks deleting a metric read by dashboard widgets and traces lineage through metrics to widgets and live values', async () => {
    const engine = await demoEngine()
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: 'is_won',
    })
    await engine.saveMetric(owner, {
      id: 'won_deals',
      label: 'Won Deals',
      model: 'deals',
      sql: 'count(*)',
      rows: 'is_won',
    })
    await engine.saveMetric(owner, {
      id: 'avg_deal_size',
      label: 'Avg Deal Size',
      metrics: { rev: 'won_revenue', deals: 'won_deals' },
      sql: 'rev / nullif(deals, 0)',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'exec_board',
      title: 'Executive Board',
      blocks: [
        { id: 'headline', type: 'text', markdown: 'Won revenue is {{rev_kpi.value}}.' },
        { id: 'rev_kpi', title: 'Won Revenue', type: 'kpi', metric: 'won_revenue' },
        { id: 'avg_kpi', title: 'Avg Deal Size', type: 'kpi', metric: 'avg_deal_size' },
        { id: 'combo', title: 'Revenue and Deals', type: 'table', metrics: ['won_revenue', 'won_deals'] },
      ],
    })
    expect(saved.result.saved).toBe(true)

    expect(await engine.metricReaders(owner, 'won_revenue')).toEqual([
      { kind: 'dashboard', id: 'exec_board' },
      { kind: 'dashboard', id: 'sales' },
      { kind: 'metric', id: 'avg_deal_size' },
      { kind: 'metric', id: 'revenue_per_closed_deal' },
    ])
    expect(await engine.metricReaders(owner, 'avg_deal_size')).toEqual([
      { kind: 'dashboard', id: 'exec_board' },
    ])

    let caught: unknown
    try {
      await engine.deleteMetric(owner, 'avg_deal_size')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(UnconfirmedReaders)
    expect((caught as UnconfirmedReaders).readers).toEqual([{ kind: 'dashboard', id: 'exec_board' }])

    const sourceAmount = await engine.lineage(owner, 'demo.deal', 'amount')
    expect(sourceAmount.downstream.metrics.map((m) => m.id)).toContain('won_revenue')
    expect(sourceAmount.downstream.metrics.map((m) => m.id)).toContain('avg_deal_size')
    expect(sourceAmount.downstream.widgets).toContainEqual(
      expect.objectContaining({ dashboardId: 'exec_board', widgetId: 'rev_kpi', via: 'projection' }),
    )
    expect(sourceAmount.downstream.widgets).toContainEqual(
      expect.objectContaining({ dashboardId: 'exec_board', widgetId: 'avg_kpi', via: 'projection' }),
    )
    expect(sourceAmount.downstream.widgets).toContainEqual(
      expect.objectContaining({ dashboardId: 'exec_board', widgetId: 'combo', via: 'projection' }),
    )
    expect(sourceAmount.downstream.liveValues).toContainEqual(
      expect.objectContaining({
        dashboardId: 'exec_board',
        blockId: 'headline',
        widgetId: 'rev_kpi',
        liveValue: '{{rev_kpi.value}}',
      }),
    )

    const upstream = await engine.widgetUpstream(owner, 'exec_board', 'avg_kpi', ['models.deals'])
    expect(upstream.sourceTables).toContain('demo.deal')
    expect(upstream.models.map((m) => m.name)).toContain('deals')

    await engine.deleteDashboard(owner, 'exec_board')
    expect(await engine.metricReaders(owner, 'avg_deal_size')).toEqual([])
    await engine.deleteMetric(owner, 'avg_deal_size')
  })
})
