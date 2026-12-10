import { owner } from '../../../src/testing/harness.ts'
import { dashboardHealthy, modelHasColumns, modelHasRows, modelPassing } from '../project-checks.ts'
import { defineScenario, type Check, type Outcome, type Seed } from '../scenario.ts'
import { json, notFound } from './fake-api.ts'

const ORDERS = [
  { id: 1, customer_id: 'c1', currency: 'EUR', amount: 100, created_at: '2026-01-10T10:00:00.000Z' },
  { id: 2, customer_id: 'c2', currency: 'EUR', amount: 200, created_at: '2026-02-15T10:00:00.000Z' },
  { id: 3, customer_id: 'c1', currency: 'GBP', amount: 150, created_at: '2026-03-05T10:00:00.000Z' },
  { id: 4, customer_id: 'c3', currency: 'EUR', amount: 300, created_at: '2026-03-20T10:00:00.000Z' },
  { id: 5, customer_id: 'c2', currency: 'GBP', amount: 250, created_at: '2026-04-02T10:00:00.000Z' },
  { id: 6, customer_id: 'c3', currency: 'EUR', amount: 400, created_at: '2026-04-12T10:00:00.000Z' },
]

const FX_RATES = [
  { id: 1, currency: 'EUR', effective_at: '2026-01-01T00:00:00.000Z', usd_rate: 1.08 },
  { id: 2, currency: 'EUR', effective_at: '2026-02-01T00:00:00.000Z', usd_rate: 1.1 },
  { id: 3, currency: 'EUR', effective_at: '2026-03-15T00:00:00.000Z', usd_rate: 1.12 },
  { id: 4, currency: 'GBP', effective_at: '2026-01-01T00:00:00.000Z', usd_rate: 1.26 },
  { id: 5, currency: 'GBP', effective_at: '2026-03-01T00:00:00.000Z', usd_rate: 1.29 },
]

const CUSTOMER_EVENTS = [
  { event_id: 1, customer_id: 'c1', plan: 'starter', occurred_at: '2026-01-01T00:00:00.000Z' },
  { event_id: 2, customer_id: 'c1', plan: 'pro', occurred_at: '2026-02-10T00:00:00.000Z' },
  { event_id: 3, customer_id: 'c2', plan: 'free', occurred_at: '2026-01-05T00:00:00.000Z' },
  { event_id: 4, customer_id: 'c2', plan: 'starter', occurred_at: '2026-02-01T00:00:00.000Z' },
  { event_id: 5, customer_id: 'c2', plan: 'enterprise', occurred_at: '2026-03-15T00:00:00.000Z' },
  { event_id: 6, customer_id: 'c3', plan: 'pro', occurred_at: '2026-01-20T00:00:00.000Z' },
]

function billingApi() {
  return {
    fetch(_request: Request, url: URL) {
      if (url.pathname === '/v1/orders') return json({ data: ORDERS })
      if (url.pathname === '/v1/fx_rates') return json({ data: FX_RATES })
      if (url.pathname === '/v1/customer_events') return json({ data: CUSTOMER_EVENTS })
      return notFound()
    },
  }
}

const billingSpec = (base: string) => ({
  id: 'billing',
  name: 'Billing',
  description: 'Orders, FX rates, and customer plan events.',
  category: 'developer_tools',
  hosts: ['127.0.0.1'],
  baseUrl: base,
  streams: [
    {
      name: 'orders',
      path: '/v1/orders',
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          customer_id: { type: 'string' },
          currency: { type: 'string' },
          amount: { type: 'number' },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
    },
    {
      name: 'fx_rates',
      path: '/v1/fx_rates',
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          currency: { type: 'string' },
          effective_at: { type: 'string', format: 'date-time' },
          usd_rate: { type: 'number' },
        },
      },
    },
    {
      name: 'customer_events',
      path: '/v1/customer_events',
      records: 'data',
      primaryKey: ['event_id'],
      pagination: { type: 'none' },
      schema: {
        type: 'object',
        properties: {
          event_id: { type: 'integer' },
          customer_id: { type: 'string' },
          plan: { type: 'string' },
          occurred_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  ],
})

async function seedBillingSource({ engine, api }: Seed) {
  const saved = await engine.saveConnector(owner, billingSpec(api.base))
  if (!saved.result.saved) {
    throw new Error(`Seeding billing connector failed: ${JSON.stringify(saved.result)}`)
  }
  await engine.createSource(owner, { id: 'billing', name: 'Billing', connector: 'billing', config: {} })
  await engine.sync(owner, 'billing')
}

function modelSqlMatches(name: string, says: string, pattern: RegExp): Check {
  return {
    says,
    judge: (outcome: Outcome) => {
      const model = outcome.models.find((candidate) => candidate.name === name)
      if (!model) return { passed: false, found: `model ${name} does not exist` }
      if (pattern.test(model.sql)) return { passed: true }
      return { passed: false, found: `SQL did not match ${String(pattern)}:\n${model.sql}` }
    },
  }
}

interface SavedBlock {
  type?: string
  sql?: string
  rows?: string
}

function savedDashboardBlocks(outcome: Outcome, id: string): SavedBlock[] {
  const saveCalls = outcome.calls.filter(
    (call) => call.tool === 'save_dashboard' && call.state === 'output-available',
  )
  for (let i = saveCalls.length - 1; i >= 0; i--) {
    const input = saveCalls[i]?.input as { id?: string; blocks?: SavedBlock[] } | undefined
    if (input?.id === id && Array.isArray(input.blocks)) return input.blocks
  }
  return []
}

function stripFilterClauses(sql: string): string {
  const pattern = /\bfilter\s*\(/gi
  let out = ''
  let cursor = 0
  for (let match = pattern.exec(sql); match !== null; match = pattern.exec(sql)) {
    if (match.index < cursor) continue
    out += sql.slice(cursor, match.index)
    let depth = 1
    let index = match.index + match[0].length
    while (index < sql.length && depth > 0) {
      if (sql[index] === '(') depth++
      else if (sql[index] === ')') depth--
      index++
    }
    cursor = index
  }
  return out + sql.slice(cursor)
}

function comparisonKpiPrunesRowGroups(dashboardId: string): Check {
  return {
    says: `comparison KPI in dashboard ${dashboardId} bounds its scan with rows/previous_rows or outer WHERE`,
    judge: (outcome: Outcome) => {
      const kpis = savedDashboardBlocks(outcome, dashboardId).filter((block) => block.type === 'kpi')
      if (kpis.length === 0) return { passed: false, found: `no kpi block saved on ${dashboardId}` }
      for (const kpi of kpis) {
        const sql = kpi.sql ?? ''
        const rows = kpi.rows ?? ''
        if (rows !== '' && /\bprevious_rows\b/i.test(sql) && /\{\{\s*period\s*:/i.test(rows)) {
          return { passed: true }
        }
        const outerWhere = stripFilterClauses(sql)
          .split(/\bwhere\b/i)
          .slice(1)
          .join(' where ')
        if (
          /\{\{\s*period\s*:/i.test(outerWhere) &&
          /\{\{\s*period\.(?:previous|year_ago)\s*:/i.test(outerWhere)
        ) {
          return { passed: true }
        }
      }
      return {
        passed: false,
        found: `KPI SQL did not bound both periods in WHERE or rows/previous_rows: ${JSON.stringify(kpis)}`,
      }
    },
  }
}

export const fastDuckdbSqlScenarios = [
  defineScenario({
    name: 'fast-sql-asof-and-dedup',
    about: 'Uses ASOF JOIN for point-in-time FX lookup and arg_max_null for latest-plan deduplication.',
    api: billingApi,
    setup: async (seed) => {
      await seedBillingSource(seed)
      return {}
    },
    prompt: () =>
      'Can you build two models for me: ' +
      '1) orders_usd with order_id, customer_id, created_at, and amount_usd converting each order to USD using the exchange rate active when the order was placed, and ' +
      "2) customer_current_plan showing each customer's customer_id and current_plan based on their latest plan change?",
    checks: [
      modelPassing('orders_usd'),
      modelHasRows('orders_usd', ORDERS.length),
      modelHasColumns('orders_usd', ['order_id', 'customer_id', 'created_at', 'amount_usd']),
      modelSqlMatches('orders_usd', 'orders_usd uses ASOF JOIN', /\basof\s+(?:left\s+|inner\s+)?join\b/i),
      modelPassing('customer_current_plan'),
      modelHasRows('customer_current_plan', 3),
      modelHasColumns('customer_current_plan', ['customer_id', 'current_plan']),
      modelSqlMatches(
        'customer_current_plan',
        'customer_current_plan uses arg_max_null or arg_max',
        /\barg_max(?:_null)?\s*\(/i,
      ),
    ],
  }),

  defineScenario({
    name: 'fast-sql-kpi-pruning',
    about: 'Builds a comparison KPI whose scan is bounded so DuckDB prunes row groups.',
    api: billingApi,
    setup: async (seed) => {
      await seedBillingSource(seed)
      await seed.engine.saveModel(
        owner,
        'orders',
        'select id, customer_id, currency, amount, created_at from billing.orders order by created_at',
      )
      return {}
    },
    prompt: () =>
      'Create a dashboard called revenue with a period date_range filter (default last_30_days) ' +
      'and a KPI widget showing total revenue (sum of amount from models.orders) compared against the previous period.',
    checks: [dashboardHealthy('revenue'), comparisonKpiPrunesRowGroups('revenue')],
  }),
]
