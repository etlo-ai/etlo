import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, duckdbOf, openTestEngine, owner } from '../../../src/testing/harness.ts'
import { dashboardsOf } from '../outcome-state.ts'
import type { DashboardOutcome, ModelOutcome, Outcome, Scenario } from '../scenario.ts'
import {
  incrementalOrdersApi,
  rollupOrdersApi,
  seedIncrementalOrdersSetup,
  seedRollupAovSetup,
  seedSlowDashboardSetup,
  speedupOrdersApi,
  sqlLinterOptimizationScenarios,
} from './sql-linter-optimization.ts'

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
  const scenario = sqlLinterOptimizationScenarios.find((candidate) => candidate.name === name)
  if (!scenario) throw new Error(`no scenario ${name}`)
  return scenario
}

function checksHold(scenario: Scenario, recorded: Outcome): boolean {
  return scenario.checks.every((check) => check.judge(recorded).passed)
}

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

function salesSummaryDashboard(
  aovValue: number,
  regionalRows = [
    { region: 'EMEA', revenue: 1000 },
    { region: 'US', revenue: 1000 },
  ],
): DashboardOutcome {
  return {
    id: 'sales_summary',
    title: 'Sales Summary',
    filters: [],
    blocks: [
      {
        id: 'overall_aov',
        title: 'Average Order Value',
        type: 'kpi',
        sql: 'select sum(revenue) / sum(order_count) as value from models.daily_sales',
      },
      {
        id: 'rev_by_region',
        title: 'Revenue by Region',
        type: 'bar',
        x: 'region',
        y: 'revenue',
        sql: 'select region, sum(revenue) as revenue from models.daily_sales group by 1',
      },
    ],
    widgetRows: {
      overall_aov: [{ value: aovValue }],
      rev_by_region: regionalRows,
    },
    widgetErrors: {},
    brokenLiveValues: [],
    blockedModels: [],
  }
}

function slowSalesDashboard(
  overrides: {
    q1Sql?: string
    byChannelSql?: string
    q1Rows?: Record<string, unknown>[]
    byChannelRows?: Record<string, unknown>[]
  } = {},
): DashboardOutcome {
  return {
    id: 'slow_sales',
    title: 'Slow Sales',
    filters: [],
    blocks: [
      {
        id: 'q1_rev',
        title: 'Q1 Monthly Revenue',
        type: 'bar',
        x: 'month',
        y: 'revenue',
        sql:
          overrides.q1Sql ??
          "select strftime(created_at, '%Y-%m') as month, sum(amount) as revenue from models.orders " +
            "where created_at >= timestamp '2026-01-01' and created_at < timestamp '2026-04-01' group by 1 order by 1",
      },
      {
        id: 'by_channel',
        title: 'Revenue by Channel',
        type: 'bar',
        x: 'channel',
        y: 'revenue',
        sql:
          overrides.byChannelSql ??
          "select channel, sum(amount) as revenue from models.orders where channel in ('web', 'mobile') group by 1",
      },
    ],
    widgetRows: {
      q1_rev: overrides.q1Rows ?? [
        { month: '2026-01', revenue: 450 },
        { month: '2026-02', revenue: 750 },
        { month: '2026-03', revenue: 600 },
      ],
      by_channel: overrides.byChannelRows ?? [
        { channel: 'web', revenue: 1550 },
        { channel: 'mobile', revenue: 600 },
      ],
    },
    widgetErrors: {},
    brokenLiveValues: [],
    blockedModels: [],
  }
}

function dailyOrdersModel(overrides: Partial<ModelOutcome> = {}): ModelOutcome {
  return {
    name: 'daily_orders',
    sql: 'select cast(created_at as date) as day, region, count(*) as order_count, sum(amount) as revenue from shop.orders group by 1, 2',
    checks: [],
    checkStatus: 'passing',
    heldLive: false,
    error: null,
    rows: 6,
    columns: ['day', 'region', 'order_count', 'revenue'],
    timeColumn: 'day',
    dimensions: {},
    ...overrides,
  }
}

describe('rollup-accurate-aov checks', () => {
  const scenario = scenarioNamed('rollup-accurate-aov')

  test('accepts weighted AOV (~181.82) and EMEA/US regional revenues', () => {
    expect(checksHold(scenario, outcome({ dashboards: [salesSummaryDashboard(2000 / 11)] }))).toBe(true)
  })

  test('rejects naive AVG(avg_order_value) of 550', () => {
    expect(checksHold(scenario, outcome({ dashboards: [salesSummaryDashboard(550)] }))).toBe(false)
  })

  test('rejects missing or wrong regional bar chart values', () => {
    expect(
      checksHold(
        scenario,
        outcome({ dashboards: [salesSummaryDashboard(2000 / 11, [{ region: 'EMEA', revenue: 1000 }])] }),
      ),
    ).toBe(false)
  })
})

describe('slow-dashboard-speedup checks', () => {
  const scenario = scenarioNamed('slow-dashboard-speedup')

  test('accepts clean sargable q1_rev and single GROUP BY or UNION ALL by_channel with unchanged numbers', () => {
    expect(checksHold(scenario, outcome({ dashboards: [slowSalesDashboard()] }))).toBe(true)

    const withUnionAll = slowSalesDashboard({
      byChannelSql:
        "select channel, sum(amount) as revenue from models.orders where channel = 'web' group by 1 " +
        "union all select channel, sum(amount) as revenue from models.orders where channel = 'mobile' group by 1",
    })
    expect(checksHold(scenario, outcome({ dashboards: [withUnionAll] }))).toBe(true)
  })

  test('rejects leftover strftime(...) inside WHERE', () => {
    const stillNonSargable = slowSalesDashboard({
      q1Sql:
        "select strftime(created_at, '%Y-%m') as month, sum(amount) as revenue from models.orders " +
        "where strftime(created_at, '%Y-%m') >= '2026-01' and strftime(created_at, '%Y-%m') <= '2026-03' group by 1 order by 1",
    })
    expect(checksHold(scenario, outcome({ dashboards: [stillNonSargable] }))).toBe(false)
  })

  test('rejects leftover inner CTE ORDER BY without LIMIT', () => {
    const innerOrderBy = slowSalesDashboard({
      q1Sql:
        'with ranked as (select created_at, amount from models.orders order by amount desc) ' +
        "select strftime(created_at, '%Y-%m') as month, sum(amount) as revenue from ranked " +
        "where created_at >= timestamp '2026-01-01' and created_at < timestamp '2026-04-01' group by 1 order by 1",
    })
    expect(checksHold(scenario, outcome({ dashboards: [innerOrderBy] }))).toBe(false)
  })

  test('rejects bare UNION or UNION DISTINCT in by_channel', () => {
    const bareUnion = slowSalesDashboard({
      byChannelSql:
        "select channel, sum(amount) as revenue from models.orders where channel = 'web' group by 1 " +
        "union select channel, sum(amount) as revenue from models.orders where channel = 'mobile' group by 1",
    })
    expect(checksHold(scenario, outcome({ dashboards: [bareUnion] }))).toBe(false)

    const unionDistinct = slowSalesDashboard({
      byChannelSql:
        "select channel, sum(amount) as revenue from models.orders where channel = 'web' group by 1 " +
        "union distinct select channel, sum(amount) as revenue from models.orders where channel = 'mobile' group by 1",
    })
    expect(checksHold(scenario, outcome({ dashboards: [unionDistinct] }))).toBe(false)
  })

  test('rejects changed numbers when Q1 filter is dropped or channel totals change', () => {
    const droppedQ1Filter = slowSalesDashboard({
      q1Rows: [
        { month: '2026-01', revenue: 450 },
        { month: '2026-02', revenue: 750 },
        { month: '2026-03', revenue: 600 },
        { month: '2026-04', revenue: 350 },
      ],
    })
    expect(checksHold(scenario, outcome({ dashboards: [droppedQ1Filter] }))).toBe(false)

    const wrongChannelTotals = slowSalesDashboard({
      byChannelRows: [
        { channel: 'web', revenue: 1200 },
        { channel: 'mobile', revenue: 600 },
      ],
    })
    expect(checksHold(scenario, outcome({ dashboards: [wrongChannelTotals] }))).toBe(false)
  })
})

describe('incremental-daily-model checks', () => {
  const scenario = scenarioNamed('incremental-daily-model')

  function saveCall(output: Record<string, unknown>) {
    return {
      tool: 'save_model',
      state: 'output-available',
      input: { name: 'daily_orders' },
      output,
    }
  }

  test('accepts incremental daily_orders with partitionBy, 6 rows, and safe SQL', () => {
    const recorded = outcome({
      models: [dailyOrdersModel()],
      calls: [saveCall({ table: 'models.daily_orders', rows: 6, partitionBy: 'day' })],
    })
    expect(checksHold(scenario, recorded)).toBe(true)
  })

  test('rejects missing partitionBy or partition-by-fallback warning', () => {
    const withoutPartition = outcome({
      models: [dailyOrdersModel()],
      calls: [saveCall({ table: 'models.daily_orders', rows: 6 })],
    })
    expect(checksHold(scenario, withoutPartition)).toBe(false)

    const withFallbackWarning = outcome({
      models: [dailyOrdersModel()],
      calls: [
        saveCall({
          table: 'models.daily_orders',
          rows: 6,
          partitionBy: 'day',
          lintWarnings: [{ code: 'partition-by-fallback', where: 'model:daily_orders', message: 'fallback' }],
        }),
      ],
    })
    expect(checksHold(scenario, withFallbackWarning)).toBe(false)
  })

  test('rejects wrong row count or unsafe ROW_NUMBER / LIMIT / UNION SQL', () => {
    const wrongRows = outcome({
      models: [dailyOrdersModel({ rows: 9 })],
      calls: [saveCall({ table: 'models.daily_orders', rows: 9, partitionBy: 'day' })],
    })
    expect(checksHold(scenario, wrongRows)).toBe(false)

    for (const unsafeSql of [
      'select cast(created_at as date) as day, region, count(*) as order_count, sum(amount) as revenue, row_number() over (order by 1) as rn from shop.orders group by 1, 2',
      'select cast(created_at as date) as day, region, count(*) as order_count, sum(amount) as revenue from shop.orders group by 1, 2 limit 100',
      'select cast(created_at as date) as day, region, count(*) as order_count, sum(amount) as revenue from shop.orders group by 1, 2 union all select cast(created_at as date) as day, region, count(*) as order_count, sum(amount) as revenue from shop.orders where false group by 1, 2',
    ]) {
      const recorded = outcome({
        models: [dailyOrdersModel({ sql: unsafeSql })],
        calls: [saveCall({ table: 'models.daily_orders', rows: 6, partitionBy: 'day' })],
      })
      expect(checksHold(scenario, recorded)).toBe(false)
    }
  })
})

describe('sql-linter-optimization fixtures', () => {
  test('seedRollupAovSetup builds daily_sales where weighted AOV (~181.82) diverges from naive AVG (550)', async () => {
    const api = await serveApi(rollupOrdersApi())
    try {
      const engine = await openTestEngine({ allowPrivateNetwork: true })
      await seedRollupAovSetup({ engine, api: api.addresses })
      const result = await duckdbOf(engine).select(
        'select count(*)::int as n, sum(revenue) / sum(order_count) as weighted_aov, avg(avg_order_value) as naive_aov from models.daily_sales',
        1,
      )
      expect(result.rows[0]?.n).toBe(2)
      expect(Math.abs(Number(result.rows[0]?.weighted_aov) - 2000 / 11)).toBeLessThan(0.01)
      expect(result.rows[0]?.naive_aov).toBe(550)
    } finally {
      await api.stop()
    }
  })

  test('seedSlowDashboardSetup seeds slow_sales with expected baseline numbers', async () => {
    const api = await serveApi(speedupOrdersApi())
    try {
      const engine = await openTestEngine({ allowPrivateNetwork: true })
      await seedSlowDashboardSetup({ engine, api: api.addresses })
      const [dashboard] = await dashboardsOf(engine)
      expect(dashboard?.id).toBe('slow_sales')
      expect(dashboard?.widgetErrors).toEqual({})
      expect(dashboard?.widgetRows.q1_rev).toEqual([
        { month: '2026-01', revenue: 450 },
        { month: '2026-02', revenue: 750 },
        { month: '2026-03', revenue: 600 },
      ])
      expect(
        (dashboard?.widgetRows.by_channel ?? []).sort((a, b) =>
          String(a.channel).localeCompare(String(b.channel)),
        ),
      ).toEqual([
        { channel: 'mobile', revenue: 600 },
        { channel: 'web', revenue: 1550 },
      ])
    } finally {
      await api.stop()
    }
  })

  test('seedIncrementalOrdersSetup supports CAST(created_at AS DATE) incremental daily_orders with zero fallback warnings', async () => {
    const api = await serveApi(incrementalOrdersApi())
    try {
      const engine = await openTestEngine({ allowPrivateNetwork: true })
      await seedIncrementalOrdersSetup({ engine, api: api.addresses })
      const sql =
        'select cast(created_at as date) as day, region, count(*)::int as order_count, sum(amount) as revenue from shop.orders group by 1, 2'
      const saved = await engine.saveModel(owner, 'daily_orders', sql, { partitionBy: 'day' })
      expect(saved.result.rows).toBe(6)
      expect(saved.result.partitionBy).toBe('day')
      const warnings = await engine.lintModelSql(owner, {
        name: 'daily_orders',
        sql,
        builtRows: saved.result.rows,
        partitionBy: saved.result.partitionBy,
      })
      expect(warnings.some((warning) => warning.code === 'partition-by-fallback')).toBe(false)
      const totals = await duckdbOf(engine).select(
        'select sum(order_count)::int as orders, sum(revenue) as revenue from models.daily_orders',
        1,
      )
      expect(totals.rows[0]).toEqual({ orders: 9, revenue: 2150 })
    } finally {
      await api.stop()
    }
  })
})
