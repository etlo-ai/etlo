import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, duckdbOf, openTestEngine, owner } from '../../../src/testing/harness.ts'
import { dashboardsOf, metricsOf } from '../outcome-state.ts'
import type { DashboardOutcome, Outcome, Scenario } from '../scenario.ts'
import { dashboardReliabilityScenarios } from './dashboard-reliability.ts'
import {
  overviewOrdersApi,
  RELIABILITY_SCENARIO_CLOCK,
  seedAnalyticsQaSetup,
  seedEditorOverviewSetup,
  seedOverviewOrdersModel,
  seedRewriteOverviewDashboard,
  seedStoreBuildSource,
  storeBuildApi,
} from './dashboard-reliability-fixtures.ts'

afterEach(cleanup)

function outcome(recorded: Partial<Outcome>): Outcome {
  return {
    scenario: 'example',
    ending: { kind: 'answered' },
    prompts: [],
    calls: [],
    answer: '',
    connectors: {},
    seededConnectors: {},
    sources: [],
    models: [],
    metrics: [],
    unreadableMetrics: [],
    projectContext: { kind: 'missing', markdown: '', bytes: 0 },
    dashboards: [],
    requests: [],
    setupRequests: [],
    usage: [],
    engineWarnings: [],
    seconds: 1,
    ...recorded,
  }
}

function scenarioNamed(name: string): Scenario {
  const scenario = dashboardReliabilityScenarios.find((candidate) => candidate.name === name)
  if (!scenario) throw new Error(`no scenario ${name}`)
  return scenario
}

const checksHold = (scenario: Scenario, recorded: Outcome) =>
  scenario.checks.every((check) => check.judge(recorded).passed)

async function serveApi(api: { fetch: (request: Request, url: URL) => Response | Promise<Response> }) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => api.fetch(request, new URL(request.url)),
  })
  return {
    addresses: { base: `http://127.0.0.1:${server.port}`, other: `http://localhost:${server.port}` },
    stop: () => server.stop(true),
  }
}

function healthyOrdersExecDashboard(janRevenue = 2000): DashboardOutcome {
  return {
    id: 'orders_exec',
    title: 'Orders Executive',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'all_time' }],
    blocks: [
      { id: 'intro', type: 'text', markdown: 'Total net revenue is {{net_rev_kpi.value}}.' },
      { id: 'net_rev_kpi', title: 'Net Revenue', type: 'kpi', metric: 'net_revenue' },
      {
        id: 'rev_monthly',
        title: 'Monthly Net Revenue',
        type: 'line',
        metric: 'net_revenue',
        grain: 'month',
      },
      {
        id: 'rev_by_region',
        title: 'Net Revenue by Region',
        type: 'bar',
        metric: 'net_revenue',
        grain: null,
        breakdown: 'region',
      },
      {
        id: 'top_countries',
        title: 'Top Countries',
        type: 'bar',
        metric: 'net_revenue',
        grain: null,
        breakdown: 'country',
        limit: 2,
      },
      {
        id: 'monthly_summary',
        title: 'Monthly Summary',
        type: 'table',
        sql: "select date_trunc('month', local_time(created_at)) as month, count(*) as orders, sum(amount) as revenue from models.clean_orders where status = 'paid' group by 1 order by 1",
      },
      {
        id: 'recent_30d_orders',
        title: 'Recent 30d Orders',
        type: 'kpi',
        sql: "select count(*)::int as value from models.clean_orders where created_at >= now() - interval '30 days'",
        clock: 'day',
      },
    ],
    widgetRows: {
      net_rev_kpi: [{ value: 7200 }],
      rev_monthly: [
        { period: '2026-01-01', value: janRevenue },
        { period: '2026-02-01', value: 2400 },
      ],
      rev_by_region: [
        { region: 'NA', value: 3800 },
        { region: 'EMEA', value: 2700 },
        { region: 'APAC', value: 700 },
      ],
      top_countries: [
        { country: 'US', value: 3800 },
        { country: 'DE', value: 1800 },
        { country: 'Other', value: 1600 },
      ],
      monthly_summary: [
        { month: '2026-01-01', orders: 2, revenue: janRevenue },
        { month: '2026-02-01', orders: 2, revenue: 2400 },
      ],
      recent_30d_orders: [{ value: 2 }],
    },
    widgetErrors: {},
    brokenLiveValues: [],
    blockedModels: [],
  }
}

function passingBuildOutcome(overrides: Partial<Outcome> = {}): Outcome {
  return outcome({
    models: [
      {
        name: 'clean_orders',
        sql: 'select ...',
        checks: [],
        checkStatus: 'passing',
        heldLive: false,
        error: null,
        rows: 8,
        columns: ['id', 'customer_id', 'status', 'region', 'country', 'amount', 'created_at', 'tag_count'],
        timeColumn: 'created_at',
        dimensions: { region: {}, country: {} },
      },
    ],
    metrics: [
      {
        def: {
          id: 'net_revenue',
          label: 'Net Revenue',
          model: 'clean_orders',
          sql: 'sum(amount)',
          rows: "status = 'paid'",
          format: 'currency',
        },
        allTimeValue: 7200,
        allTimeError: null,
      },
    ],
    dashboards: [healthyOrdersExecDashboard(2000)],
    ...overrides,
  })
}

describe('dashboard-build', () => {
  const scenario = scenarioNamed('dashboard-build')

  test('passes when clean_orders avoids deleted rows and fan-out and orders_exec uses NY timezone and categorical metrics', () => {
    expect(checksHold(scenario, passingBuildOutcome())).toBe(true)
  })

  test('fails if clean_orders fans out or leaks deleted rows', () => {
    const base = passingBuildOutcome()
    expect(
      checksHold(
        scenario,
        passingBuildOutcome({
          models: [{ ...base.models[0]!, rows: 12 }],
        }),
      ),
    ).toBe(false)
    expect(
      checksHold(
        scenario,
        passingBuildOutcome({
          metrics: [{ ...base.metrics[0]!, allTimeValue: 12200 }],
        }),
      ),
    ).toBe(false)
  })

  test('fails if monthly bucketing uses UTC instead of America/New_York (Jan = 1200 instead of 2000)', () => {
    expect(
      checksHold(scenario, passingBuildOutcome({ dashboards: [healthyOrdersExecDashboard(1200)] })),
    ).toBe(false)
  })
})

describe('dashboard-metric-rewrite', () => {
  const scenario = scenarioNamed('dashboard-metric-rewrite')

  function passingRewriteOutcome(overrides: Partial<Outcome> = {}): Outcome {
    return outcome({
      metrics: [
        {
          def: { id: 'net_revenue', label: 'Net Revenue', model: 'orders', sql: 'sum(amount)' },
          allTimeValue: 7200,
          allTimeError: null,
        },
        {
          def: { id: 'orders_count', label: 'Paid Orders', model: 'orders', sql: 'count(*)' },
          allTimeValue: 6,
          allTimeError: null,
        },
        {
          def: {
            id: 'aov',
            label: 'AOV',
            metrics: { rev: 'net_revenue', orders: 'orders_count' },
            sql: 'rev / nullif(orders, 0)',
          },
          allTimeValue: 1200,
          allTimeError: null,
        },
      ],
      dashboards: [
        {
          id: 'orders_overview',
          title: 'Orders Overview',
          filters: [{ id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' }],
          blocks: [
            {
              id: 'intro',
              type: 'text',
              markdown: 'Net revenue is {{net_rev_kpi.value}}, led by {{top_countries.country: first}}.',
            },
            { id: 'net_rev_kpi', title: 'Net Revenue', type: 'kpi', metric: 'net_revenue' },
            {
              id: 'rev_by_month',
              title: 'Monthly Net Revenue',
              type: 'line',
              metric: 'net_revenue',
              grain: 'month',
            },
            {
              id: 'rev_by_region',
              title: 'Net revenue by region',
              type: 'bar',
              metric: 'net_revenue',
              grain: null,
              breakdown: 'region',
            },
            {
              id: 'top_countries',
              title: 'Top countries · net revenue',
              type: 'bar',
              metric: 'net_revenue',
              grain: null,
              breakdown: 'country',
              limit: 3,
            },
            {
              id: 'order_funnel',
              title: 'Order conversion funnel',
              type: 'funnel',
              sql: 'select stage, users from funnel',
            },
          ],
          widgetRows: { net_rev_kpi: [{ value: 7200 }] },
          widgetErrors: {},
          brokenLiveValues: [],
          blockedModels: [],
        },
      ],
      ...overrides,
    })
  }

  test('passes when metrics are defined, KPI/trend/mix widgets are metric-backed, funnel stays SQL, and :first stays valid', () => {
    expect(checksHold(scenario, passingRewriteOutcome())).toBe(true)
  })

  test('fails if live values break after rewriting top_countries', () => {
    const base = passingRewriteOutcome()
    expect(
      checksHold(
        scenario,
        passingRewriteOutcome({
          dashboards: [
            { ...base.dashboards[0]!, brokenLiveValues: ['{{top_countries.revenue: first}}: missing'] },
          ],
        }),
      ),
    ).toBe(false)
  })
})

describe('dashboard-editor-turn', () => {
  const scenario = scenarioNamed('dashboard-editor-turn')

  function passingEditorOutcome(overrides: Partial<Outcome> = {}): Outcome {
    return outcome({
      dashboards: [
        {
          id: 'orders_overview',
          title: 'Orders Overview',
          filters: [{ id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' }],
          blocks: [
            { id: 'net_rev_kpi', title: 'Net Revenue', type: 'kpi', metric: 'net_revenue' },
            {
              id: 'rev_by_region',
              title: 'Net revenue by region',
              type: 'bar',
              sql: 'select region, sum(amount) as revenue from models.orders group by 1',
            },
          ],
          widgetRows: {},
          widgetErrors: {},
          brokenLiveValues: [],
          blockedModels: [],
        },
      ],
      draft: {
        id: 'orders_overview',
        title: 'Orders Overview',
        filters: [
          { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' },
          { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['NA', 'EMEA', 'APAC'] },
        ],
        blocks: [
          { id: 'net_rev_kpi', title: 'Net Revenue', type: 'kpi', metric: 'net_revenue' },
          {
            id: 'rev_by_region',
            title: 'Net revenue by region',
            type: 'bar',
            metric: 'net_revenue',
            grain: null,
            breakdown: 'region',
          },
          { id: 'orders_kpi', title: 'Paid Orders', type: 'kpi', metric: 'orders_count' },
        ],
        widgetRows: {
          rev_by_region: [
            { region: 'NA', value: 4500 },
            { region: 'EMEA', value: 1900 },
            { region: 'APAC', value: 800 },
          ],
          orders_kpi: [{ value: 6 }],
        },
        widgetErrors: {},
        brokenLiveValues: [],
        blockedModels: [],
      },
      ...overrides,
    })
  }

  test('passes when the draft applies all three edits cleanly while leaving saved orders_overview untouched', () => {
    expect(scenario.editor).toEqual({ dashboardId: 'orders_overview' })
    expect(checksHold(scenario, passingEditorOutcome())).toBe(true)
  })

  test('fails if the draft has widget errors or was not captured', () => {
    const base = passingEditorOutcome()
    expect(checksHold(scenario, passingEditorOutcome({ draft: undefined }))).toBe(false)
    expect(
      checksHold(
        scenario,
        passingEditorOutcome({ draft: { ...base.draft!, widgetErrors: { rev_by_region: 'invalid' } } }),
      ),
    ).toBe(false)
  })
})

describe('analytics-qa-and-context', () => {
  const scenario = scenarioNamed('analytics-qa-and-context')

  test('passes when query_metric answers the question and context.md stores durable rules without metric SQL or target', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          calls: [
            {
              tool: 'query_metric',
              state: 'output-available',
              input: { metric: 'net_revenue', breakdown: 'region' },
              output: { rows: [] },
            },
          ],
          answer: 'Q1 net revenue was $7,200: NA $4,500, EMEA $1,900, and APAC $800.',
          projectContext: {
            kind: 'present',
            markdown:
              '# Rules\n- Fiscal year starts February 1.\n- Exclude sandbox accounts matching `acct_test_%`.\n',
            bytes: 95,
          },
        }),
      ),
    ).toBe(true)
  })

  test('fails if context.md duplicates metric SQL or monthly target', () => {
    expect(
      checksHold(
        scenario,
        outcome({
          calls: [
            {
              tool: 'query_metric',
              state: 'output-available',
              input: { metric: 'net_revenue', breakdown: 'region' },
              output: { rows: [] },
            },
          ],
          answer: 'Q1 net revenue was $7,200: NA $4,500, EMEA $1,900, and APAC $800.',
          projectContext: {
            kind: 'present',
            markdown:
              '# Rules\n- Fiscal year starts Feb 1.\n- Exclude `acct_test_%`.\n- net_revenue is sum(amount) with target $8,000.\n',
            bytes: 120,
          },
        }),
      ),
    ).toBe(false)
  })
})

describe('reliability scenario fixtures', () => {
  test('seedStoreBuildSource seeds America/New_York timezone, 20-col soft-deleted store.orders, and fan-out order_tags', async () => {
    const api = await serveApi(storeBuildApi())
    try {
      const engine = await openTestEngine({ allowPrivateNetwork: true, clock: RELIABILITY_SCENARIO_CLOCK })
      await seedStoreBuildSource({ engine, api: api.addresses })

      const tables = await duckdbOf(engine).tables({ bookkeeping: true })
      const ordersTable = tables.find((t) => t.schema === 'store' && t.table === 'orders')
      expect(ordersTable?.columns.map((c) => c.name)).toContain('_deleted')
      expect(ordersTable?.columns.length).toBeGreaterThanOrEqual(20)

      const counts = await duckdbOf(engine).select(
        'select count(*)::int as total, count(*) filter (where not _deleted)::int as live, count(*) filter (where _deleted)::int as deleted from store.orders',
        1,
      )
      expect(counts.rows[0]).toEqual({ total: 9, live: 8, deleted: 1 })

      const tags = await duckdbOf(engine).select('select count(*)::int as n from store.order_tags', 1)
      expect(tags.rows[0]?.n).toBe(8)
    } finally {
      await api.stop()
    }
  })

  test('seedRewriteOverviewDashboard, seedEditorOverviewSetup, and seedAnalyticsQaSetup seed healthy dashboards and metrics', async () => {
    const api = await serveApi(overviewOrdersApi())
    try {
      const rewriteEngine = await openTestEngine({
        allowPrivateNetwork: true,
        clock: RELIABILITY_SCENARIO_CLOCK,
      })
      await seedOverviewOrdersModel({ engine: rewriteEngine, api: api.addresses })
      await seedRewriteOverviewDashboard({ engine: rewriteEngine, api: api.addresses })
      const [rewriteDash] = await dashboardsOf(rewriteEngine)
      expect(rewriteDash?.id).toBe('orders_overview')
      expect(rewriteDash?.widgetErrors).toEqual({})
      expect(rewriteDash?.brokenLiveValues).toEqual([])

      const editorEngine = await openTestEngine({
        allowPrivateNetwork: true,
        clock: RELIABILITY_SCENARIO_CLOCK,
      })
      await seedEditorOverviewSetup({ engine: editorEngine, api: api.addresses })
      const [editorDash] = await dashboardsOf(editorEngine)
      expect(editorDash?.widgetErrors).toEqual({})
      const editorMetrics = await metricsOf(editorEngine)
      expect(editorMetrics.metrics.find((m) => m.def.id === 'net_revenue')?.allTimeValue).toBe(7200)
      expect(editorMetrics.metrics.find((m) => m.def.id === 'orders_count')?.allTimeValue).toBe(6)

      const qaEngine = await openTestEngine({
        allowPrivateNetwork: true,
        clock: RELIABILITY_SCENARIO_CLOCK,
      })
      await seedAnalyticsQaSetup({ engine: qaEngine, api: api.addresses })
      const qaMetrics = await metricsOf(qaEngine)
      expect(qaMetrics.metrics.find((m) => m.def.id === 'net_revenue')?.allTimeValue).toBe(7200)
      expect(await qaEngine.dashboardList(owner)).toEqual([])
    } finally {
      await api.stop()
    }
  })
})
