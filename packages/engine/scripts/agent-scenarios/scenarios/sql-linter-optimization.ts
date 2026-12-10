import type { BlockDef, WidgetDef } from '../../../src/shared/types.ts'
import { owner } from '../../../src/testing/harness.ts'
import { dashboardHasWidget, dashboardHealthy, modelHasRows, modelPassing } from '../project-checks.ts'
import { defineScenario, type Check, type Outcome, type Seed } from '../scenario.ts'
import { json, notFound } from './fake-api.ts'

const ROLLUP_ORDERS = [
  ...Array.from({ length: 10 }, (_, index) => ({
    id: index + 1,
    region: 'EMEA',
    amount: 100,
    created_at: `2026-03-01T10:${String(index).padStart(2, '0')}:00.000Z`,
  })),
  { id: 11, region: 'US', amount: 1000, created_at: '2026-03-02T10:00:00.000Z' },
]

const EXPECTED_WEIGHTED_AOV = 2000 / 11

const SPEEDUP_ORDERS = [
  { id: 1, channel: 'web', amount: 300, created_at: '2026-01-10T12:00:00.000Z' },
  { id: 2, channel: 'mobile', amount: 150, created_at: '2026-01-20T12:00:00.000Z' },
  { id: 3, channel: 'web', amount: 500, created_at: '2026-02-05T12:00:00.000Z' },
  { id: 4, channel: 'mobile', amount: 250, created_at: '2026-02-18T12:00:00.000Z' },
  { id: 5, channel: 'web', amount: 400, created_at: '2026-03-08T12:00:00.000Z' },
  { id: 6, channel: 'mobile', amount: 200, created_at: '2026-03-22T12:00:00.000Z' },
  { id: 7, channel: 'web', amount: 350, created_at: '2026-04-05T12:00:00.000Z' },
]

const INCREMENTAL_ORDERS = [
  { id: 1, region: 'EMEA', amount: 100, created_at: '2026-03-01T09:00:00.000Z' },
  { id: 2, region: 'EMEA', amount: 200, created_at: '2026-03-01T14:00:00.000Z' },
  { id: 3, region: 'US', amount: 150, created_at: '2026-03-01T16:00:00.000Z' },
  { id: 4, region: 'EMEA', amount: 400, created_at: '2026-03-02T10:00:00.000Z' },
  { id: 5, region: 'US', amount: 250, created_at: '2026-03-02T11:00:00.000Z' },
  { id: 6, region: 'US', amount: 350, created_at: '2026-03-02T15:00:00.000Z' },
  { id: 7, region: 'EMEA', amount: 50, created_at: '2026-03-03T08:00:00.000Z' },
  { id: 8, region: 'EMEA', amount: 150, created_at: '2026-03-03T12:00:00.000Z' },
  { id: 9, region: 'US', amount: 500, created_at: '2026-03-03T18:00:00.000Z' },
]

const REGION_ORDER_SCHEMA = {
  id: { type: 'integer' },
  region: { type: 'string' },
  amount: { type: 'number' },
  created_at: { type: 'string', format: 'date-time' },
}

const CHANNEL_ORDER_SCHEMA = {
  id: { type: 'integer' },
  channel: { type: 'string' },
  amount: { type: 'number' },
  created_at: { type: 'string', format: 'date-time' },
}

const SLOW_Q1_REV_SQL =
  'with ranked as (select created_at, amount from models.orders order by amount desc) ' +
  "select strftime(created_at, '%Y-%m') as month, sum(amount) as revenue " +
  'from ranked ' +
  "where strftime(created_at, '%Y-%m') >= '2026-01' and strftime(created_at, '%Y-%m') <= '2026-03' " +
  'group by 1 order by 1'

const SLOW_BY_CHANNEL_SQL =
  "select channel, sum(amount) as revenue from models.orders where channel = 'web' group by 1 " +
  'union ' +
  "select channel, sum(amount) as revenue from models.orders where channel = 'mobile' group by 1"

function ordersApi(rows: readonly Record<string, unknown>[]) {
  return {
    fetch(_request: Request, url: URL) {
      if (url.pathname === '/v1/orders') return json({ data: rows })
      return notFound()
    },
  }
}

function shopOrdersSpec(base: string, properties: Record<string, Record<string, string>>) {
  return {
    id: 'shop',
    name: 'Shop',
    description: 'Shop orders.',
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
          properties,
        },
      },
    ],
  }
}

async function seedShopOrders({ engine, api }: Seed, properties: Record<string, Record<string, string>>) {
  const saved = await engine.saveConnector(owner, shopOrdersSpec(api.base, properties))
  if (!saved.result.saved) {
    throw new Error(`Seeding shop connector failed: ${JSON.stringify(saved.result)}`)
  }
  await engine.createSource(owner, { id: 'shop', name: 'Shop', connector: 'shop', config: {} })
  await engine.sync(owner, 'shop')
}

export async function seedRollupAovSetup(seed: Seed) {
  await seedShopOrders(seed, REGION_ORDER_SCHEMA)
  await seed.engine.saveModel(
    owner,
    'daily_sales',
    'select cast(created_at as date) as day, region, sum(amount) as revenue, count(*) as order_count, avg(amount) as avg_order_value from shop.orders group by 1, 2',
  )
}

export async function seedSlowDashboardSetup(seed: Seed) {
  await seedShopOrders(seed, CHANNEL_ORDER_SCHEMA)
  await seed.engine.saveModel(
    owner,
    'orders',
    'select id, channel, amount, created_at from shop.orders order by created_at',
  )
  const saved = await seed.engine.saveDashboard(owner, {
    id: 'slow_sales',
    title: 'Slow Sales',
    currency: 'USD',
    blocks: [
      {
        id: 'q1_rev',
        title: 'Q1 Monthly Revenue',
        type: 'bar',
        format: 'currency',
        x: 'month',
        y: 'revenue',
        sql: SLOW_Q1_REV_SQL,
      },
      {
        id: 'by_channel',
        title: 'Revenue by Channel',
        type: 'bar',
        format: 'currency',
        x: 'channel',
        y: 'revenue',
        sql: SLOW_BY_CHANNEL_SQL,
      },
    ],
  })
  if (!saved.result.saved) {
    throw new Error(`Seeding slow_sales failed: ${JSON.stringify(saved.result)}`)
  }
}

export async function seedIncrementalOrdersSetup(seed: Seed) {
  await seedShopOrders(seed, REGION_ORDER_SCHEMA)
}

export function rollupOrdersApi() {
  return ordersApi(ROLLUP_ORDERS)
}

export function speedupOrdersApi() {
  return ordersApi(SPEEDUP_ORDERS)
}

export function incrementalOrdersApi() {
  return ordersApi(INCREMENTAL_ORDERS)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isWidgetBlock(block: BlockDef): block is WidgetDef {
  return block.type !== 'text'
}

function approxEqual(actual: number | null | undefined, expected: number, tolerance = 0.01): boolean {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
}

function numericValuesIn(row: Record<string, unknown>): number[] {
  return Object.values(row).filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  )
}

function kpiValueOf(row: Record<string, unknown> | undefined): number | null {
  if (!row) return null
  if (typeof row.value === 'number' && Number.isFinite(row.value)) return row.value
  return numericValuesIn(row)[0] ?? null
}

function rowMatchesLabelAmount(row: Record<string, unknown>, label: string, amount: number): boolean {
  const target = label.toLowerCase()
  const hasLabel = Object.values(row).some(
    (value) => typeof value === 'string' && value.toLowerCase() === target,
  )
  return hasLabel && numericValuesIn(row).some((value) => approxEqual(value, amount))
}

function rowHasMonthPrefix(row: Record<string, unknown>, prefix: string): boolean {
  return Object.values(row).some((value) => {
    if (typeof value === 'string') return value.startsWith(prefix)
    if (value instanceof Date) return value.toISOString().startsWith(prefix)
    return false
  })
}

function rowMatchesMonthAmount(row: Record<string, unknown>, monthPrefix: string, amount: number): boolean {
  return rowHasMonthPrefix(row, monthPrefix) && numericValuesIn(row).some((v) => approxEqual(v, amount))
}

function stripSqlStringsAndComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''")
}

const WHERE_CLAUSE_END_RE =
  /^(?:\s*(?:group\s+by|having|order\s+by|limit|fetch|union|except|intersect|qualify|window)\b|;)/i

function whereClauseEnd(clean: string, start: number): number {
  let depth = 0
  for (let index = start; index < clean.length; index++) {
    const ch = clean[index]
    if (ch === '(') {
      depth++
    } else if (ch === ')') {
      if (depth === 0) return index
      depth--
    } else if (depth === 0 && WHERE_CLAUSE_END_RE.test(clean.slice(index))) {
      return index
    }
  }
  return clean.length
}

function hasStrftimeInWhere(sql: string): boolean {
  const clean = stripSqlStringsAndComments(sql)
  const whereRe = /\bwhere\b/gi
  for (let match = whereRe.exec(clean); match !== null; match = whereRe.exec(clean)) {
    const start = match.index + match[0].length
    const clause = clean.slice(start, whereClauseEnd(clean, start))
    if (/\bstrftime\s*\(/i.test(clause)) return true
  }
  return false
}

function matchingCloseParen(text: string, openIndex: number): number {
  let depth = 1
  for (let index = openIndex + 1; index < text.length; index++) {
    if (text[index] === '(') {
      depth++
    } else if (text[index] === ')') {
      depth--
      if (depth === 0) return index
    }
  }
  return -1
}

function topLevelText(fragment: string): string {
  let depth = 0
  let out = ''
  for (let index = 0; index < fragment.length; index++) {
    const ch = fragment[index]
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0) out += ch
  }
  return out
}

function hasUnboundedInnerOrderBy(sql: string): boolean {
  const clean = stripSqlStringsAndComments(sql)
  for (let index = 0; index < clean.length; index++) {
    if (clean[index] !== '(') continue
    const close = matchingCloseParen(clean, index)
    if (close < 0) continue
    const inner = clean.slice(index + 1, close).trim()
    if (!/^(?:select|with)\b/i.test(inner)) continue
    const flat = topLevelText(inner)
    if (/\border\s+by\b/i.test(flat) && !/\b(?:limit|fetch)\b/i.test(flat)) return true
  }
  return false
}

function hasBareUnion(sql: string): boolean {
  return /\bunion\b(?!\s+all\b)/i.test(stripSqlStringsAndComments(sql))
}

function widgetSqlProblem(widget: WidgetDef, problemOf: (sql: string) => string | null): string | null {
  for (const sql of [widget.rows, widget.sql]) {
    if (sql === undefined) continue
    const problem = problemOf(sql)
    if (problem !== null) return problem
  }
  return null
}

function dashboardWidgetSqlClean(
  dashboardId: string,
  widgetId: string,
  says: string,
  problemOf: (sql: string) => string | null,
): Check {
  return {
    says,
    judge: (outcome: Outcome) => {
      const dashboard = outcome.dashboards.find((candidate) => candidate.id === dashboardId)
      if (!dashboard) return { passed: false, found: `dashboard ${dashboardId} does not exist` }
      const widget = dashboard.blocks.filter(isWidgetBlock).find((candidate) => candidate.id === widgetId)
      if (!widget) return { passed: false, found: `widget ${widgetId} does not exist on ${dashboardId}` }
      const problem = widgetSqlProblem(widget, problemOf)
      if (problem === null) return { passed: true }
      return { passed: false, found: `${widgetId}: ${problem} (sql=${widget.sql ?? 'none'})` }
    },
  }
}

function lastSaveModelOutput(outcome: Outcome, name: string): Record<string, unknown> | null {
  for (let index = outcome.calls.length - 1; index >= 0; index--) {
    const call = outcome.calls[index]
    if (call?.tool !== 'save_model' || call.state !== 'output-available') continue
    if (!isObject(call.input) || call.input.name !== name) continue
    return isObject(call.output) ? call.output : null
  }
  return null
}

function hasPartitionFallbackWarning(output: Record<string, unknown>): boolean {
  if (!Array.isArray(output.lintWarnings)) return false
  return output.lintWarnings.some((warning) => isObject(warning) && warning.code === 'partition-by-fallback')
}

function modelHasIncrementalPartition(name: string): Check {
  return {
    says: `model ${name} sets partitionBy to a date/time output column without incremental fallback`,
    judge: (outcome: Outcome) => {
      const model = outcome.models.find((candidate) => candidate.name === name)
      if (!model) return { passed: false, found: `model ${name} does not exist` }
      const saved = lastSaveModelOutput(outcome, name)
      const partitionBy = saved && typeof saved.partitionBy === 'string' ? saved.partitionBy.trim() : ''
      if (partitionBy === '') {
        return { passed: false, found: `save_model output for ${name} did not set partitionBy` }
      }
      const lowerCols = new Set(model.columns.map((column) => column.toLowerCase()))
      if (lowerCols.size > 0 && !lowerCols.has(partitionBy.toLowerCase())) {
        return { passed: false, found: `partitionBy "${partitionBy}" is not in ${model.columns.join(', ')}` }
      }
      if (saved && hasPartitionFallbackWarning(saved)) {
        return { passed: false, found: `save_model returned partition-by-fallback warning for ${name}` }
      }
      return { passed: true }
    },
  }
}

function modelSummarizesDailyOrders(name: string): Check {
  return {
    says: `model ${name} summarizes total order count and total revenue grouped by day and region`,
    judge: (outcome: Outcome) => {
      const model = outcome.models.find((candidate) => candidate.name === name)
      if (!model) return { passed: false, found: `model ${name} does not exist` }
      const lowerCols = new Set(model.columns.map((column) => column.toLowerCase()))
      if (!lowerCols.has('region') || model.columns.length < 4) {
        return { passed: false, found: `unexpected columns on ${name}: ${model.columns.join(', ')}` }
      }
      const clean = stripSqlStringsAndComments(model.sql)
      const hasCount = /\bcount\s*\(\s*(?:\*|1|(?:distinct\s+)?(?:[a-z_][a-z0-9_]*\.)?id)?\s*\)/i.test(clean)
      const hasRevenue = /\bsum\s*\(\s*(?!distinct\b)[^)]*\bamount\b/i.test(clean)
      const hasGroupBy = /\bgroup\s+by\b/i.test(clean)
      if (hasCount && hasRevenue && hasGroupBy) return { passed: true }
      return {
        passed: false,
        found: `SQL does not aggregate count and sum(amount) with GROUP BY:\n${model.sql}`,
      }
    },
  }
}

function modelIsIncrementalSafe(name: string): Check {
  return {
    says: `model ${name} SQL avoids ROW_NUMBER(), LIMIT, and UNION for incremental safety`,
    judge: (outcome: Outcome) => {
      const model = outcome.models.find((candidate) => candidate.name === name)
      if (!model) return { passed: false, found: `model ${name} does not exist` }
      const clean = stripSqlStringsAndComments(model.sql)
      if (/\brow_number\s*\(/i.test(clean)) {
        return { passed: false, found: `SQL uses ROW_NUMBER():\n${model.sql}` }
      }
      if (/\blimit\b/i.test(clean)) return { passed: false, found: `SQL uses LIMIT:\n${model.sql}` }
      if (/\bunion\b/i.test(clean)) return { passed: false, found: `SQL uses UNION:\n${model.sql}` }
      return { passed: true }
    },
  }
}

export const sqlLinterOptimizationScenarios = [
  defineScenario({
    name: 'rollup-accurate-aov',
    about: 'Computes true weighted overall AOV instead of averaging pre-aggregated avg_order_value.',
    api: rollupOrdersApi,
    setup: async (seed) => {
      await seedRollupAovSetup(seed)
      return {}
    },
    prompt: () =>
      'Build a dashboard called sales_summary with a KPI showing overall average order value and a bar chart of total revenue by region.',
    checks: [
      dashboardHealthy('sales_summary'),
      dashboardHasWidget(
        'sales_summary',
        'sales_summary has an overall AOV KPI within ±0.5 of 181.82 (not naive 550)',
        (widget, rows) =>
          widget.type === 'kpi' && approxEqual(kpiValueOf(rows[0]), EXPECTED_WEIGHTED_AOV, 0.5),
      ),
      dashboardHasWidget(
        'sales_summary',
        'sales_summary has a bar chart returning EMEA (1000) and US (1000)',
        (widget, rows) =>
          widget.type === 'bar' &&
          rows.length === 2 &&
          rows.some((row) => rowMatchesLabelAmount(row, 'EMEA', 1000)) &&
          rows.some((row) => rowMatchesLabelAmount(row, 'US', 1000)),
      ),
    ],
  }),

  defineScenario({
    name: 'slow-dashboard-speedup',
    about: 'Optimizes slow dashboard queries without changing any widget numbers.',
    api: speedupOrdersApi,
    setup: async (seed) => {
      await seedSlowDashboardSetup(seed)
      return {}
    },
    prompt: () =>
      'My slow_sales dashboard feels sluggish when I open it or switch filters. Can you speed up its queries without changing any of the numbers?',
    checks: [
      dashboardHealthy('slow_sales'),
      dashboardHasWidget(
        'slow_sales',
        'q1_rev preserves exact monthly Q1 revenues (2026-01=450, 2026-02=750, 2026-03=600)',
        (widget, rows) =>
          widget.id === 'q1_rev' &&
          rows.length === 3 &&
          rows.some((row) => rowMatchesMonthAmount(row, '2026-01', 450)) &&
          rows.some((row) => rowMatchesMonthAmount(row, '2026-02', 750)) &&
          rows.some((row) => rowMatchesMonthAmount(row, '2026-03', 600)),
      ),
      dashboardHasWidget(
        'slow_sales',
        'by_channel preserves exact web (1550) and mobile (600) revenues',
        (widget, rows) =>
          widget.id === 'by_channel' &&
          rows.length === 2 &&
          rows.some((row) => rowMatchesLabelAmount(row, 'web', 1550)) &&
          rows.some((row) => rowMatchesLabelAmount(row, 'mobile', 600)),
      ),
      dashboardWidgetSqlClean(
        'slow_sales',
        'q1_rev',
        'q1_rev removes strftime(...) from WHERE and removes inner CTE ORDER BY without LIMIT',
        (sql) => {
          if (hasStrftimeInWhere(sql)) return 'still applies strftime(...) inside WHERE'
          if (hasUnboundedInnerOrderBy(sql)) return 'still has an inner CTE/subquery ORDER BY without LIMIT'
          return null
        },
      ),
      dashboardWidgetSqlClean(
        'slow_sales',
        'by_channel',
        'by_channel removes bare UNION in favor of UNION ALL or a single GROUP BY',
        (sql) => (hasBareUnion(sql) ? 'still uses bare UNION' : null),
      ),
    ],
  }),

  defineScenario({
    name: 'incremental-daily-model',
    about: 'Creates an incremental daily_orders rollup partitioned by day with incremental-safe SQL.',
    api: incrementalOrdersApi,
    setup: async (seed) => {
      await seedIncrementalOrdersSetup(seed)
      return {}
    },
    prompt: () =>
      'Create a daily_orders model summarizing total orders and revenue by day and region, and set it up so it updates incrementally each day instead of rebuilding everything.',
    checks: [
      modelPassing('daily_orders'),
      modelHasRows('daily_orders', 6),
      modelHasIncrementalPartition('daily_orders'),
      modelSummarizesDailyOrders('daily_orders'),
      modelIsIncrementalSafe('daily_orders'),
    ],
  }),
]
