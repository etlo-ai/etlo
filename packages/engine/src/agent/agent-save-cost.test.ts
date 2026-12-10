import { afterEach, expect, test } from 'bun:test'
import type { LanguageModel } from 'ai'
import type { BlockDef, DashboardDef } from '../shared/types.ts'
import type { Engine } from '../engine.ts'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'
import { converse, scriptedModel, step, toolOutput, user } from './agent-fixtures.ts'

afterEach(cleanup)

const ordersSql = (rows: string) => `select * from (values ${rows}) t(id, owner, amount)`

const TWO_ORDERS = ordersSql("(1, 'ana', 100.0), (2, 'bo', 50.0)")
const THREE_ORDERS = ordersSql("(1, 'ana', 200.0), (2, 'bo', 50.0), (3, 'cy', 10.0)")

const kpi = (id: string, title: string, sql: string): BlockDef => ({ id, title, type: 'kpi', sql })

const revenue = kpi('revenue', 'Revenue', 'select sum(amount) as value from models.orders')
const bigCount = kpi('big_count', 'Big orders', 'select count(*) as value from models.big_orders')
const target = kpi('target', 'Target', 'select 7 as value')

const sales: DashboardDef = { id: 'sales', title: 'Sales', blocks: [revenue, bigCount, target] }

async function ordersProject(model: LanguageModel) {
  const engine = await openTestEngine({ languageModel: async () => model })
  await engine.saveModel(owner, 'orders', TWO_ORDERS)
  await engine.saveModel(owner, 'big_orders', 'select * from models.orders where amount > 60')
  await engine.saveModel(owner, 'regions', "select 'north' as region")
  const saved = await engine.saveDashboard(owner, sales)
  if (!saved.result.saved) throw new Error(`sales didn't save: ${JSON.stringify(saved.result)}`)
  return engine
}

function resultOf(prompt: unknown, tool: string) {
  return toolOutput(prompt, tool).value as Record<string, unknown>
}

async function turnOf(engine: Engine, text: string) {
  return converse(engine, { messages: [user(text)] })
}

test('run_query returns how long the query ran', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'run_query', input: { sql: 'select 1 as one' } }),
    step({ text: 'One.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Count to one')

  expect(resultOf(prompts[1], 'run_query')).toMatchObject({ durationMs: expect.any(Number) })
})

test('saving a model returns the build time of that model and of each model built on it, beside the earlier one; a model it did not rebuild has none', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ tool: 'save_model', input: { name: 'cities', sql: "select 'oslo' as city" } }),
    step({ text: 'Updated the orders and added cities.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Add a third order and a list of cities')

  const timed = { buildMs: expect.any(Number), earlierBuildMs: expect.any(Number) }
  expect(resultOf(prompts[1], 'save_model').cost).toMatchObject({
    models: [
      { name: 'orders', ...timed },
      { name: 'big_orders', ...timed },
    ],
  })
  expect(resultOf(prompts[2], 'save_model').cost).toMatchObject({
    models: [{ name: 'cities', buildMs: expect.any(Number), earlierBuildMs: 'none' }],
  })
})

interface WidgetCost {
  widget: { id: string }
  queryMs: number
  earlierQueryMs: number | 'none'
}

interface Cost {
  widgets: { slowest: WidgetCost[]; others: { count: number; totalQueryMs: number } }
}

const costOf = (prompt: unknown, tool: string) => resultOf(prompt, tool).cost as Cost

const widgetIds = (cost: Cost) => cost.widgets.slowest.map((widget) => widget.widget.id).toSorted()

test('saving a model returns the query time of each widget it computed; a widget from the cache reports none', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Updated the orders.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Add a third order')

  const cost = costOf(prompts[1], 'save_model')
  expect(widgetIds(cost)).toEqual(['big_count', 'revenue'])
  for (const widget of cost.widgets.slowest) {
    expect(widget).toMatchObject({ queryMs: expect.any(Number), earlierQueryMs: expect.any(Number) })
  }
  expect(cost.widgets.others).toEqual({ count: 0, totalQueryMs: 0 })
})

test('saving a dashboard returns the 5 slowest widget queries by name and the rest as a count and a total', async () => {
  const counters = Array.from({ length: 7 }, (_, index) =>
    kpi(`counter_${index}`, `Counter ${index}`, `select count(*) + ${index} as value from models.orders`),
  )
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_dashboard', input: { id: 'counters', title: 'Counters', blocks: counters } }),
    step({ text: 'Added the counters.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Add seven counters')

  const cost = costOf(prompts[1], 'save_dashboard')
  expect(cost.widgets.slowest).toHaveLength(5)
  for (const widget of cost.widgets.slowest) {
    expect(widget).toMatchObject({ queryMs: expect.any(Number), earlierQueryMs: 'none' })
  }
  expect(cost.widgets.others).toEqual({ count: 2, totalQueryMs: expect.any(Number) })
})

test('saving a dashboard reports an edited widget beside its earlier time, and none for one it took from the cache', async () => {
  const edited = {
    ...sales,
    blocks: [{ ...revenue, sql: 'select max(amount) as value from models.orders' }, target],
  }
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_dashboard', input: edited }),
    step({ text: 'Revenue is now the largest order.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Show the largest order instead of revenue')

  const cost = costOf(prompts[1], 'save_dashboard')
  expect(widgetIds(cost)).toEqual(['revenue'])
  expect(cost.widgets.slowest[0]).toMatchObject({ earlierQueryMs: expect.any(Number) })
})

test('the timings sit beside the value changes, not in them', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Updated the orders.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Add a third order')

  const result = resultOf(prompts[1], 'save_model')
  expect(result).toHaveProperty('cost')
  expect(JSON.stringify(result.valueChanges)).not.toMatch(/Ms"|cost/)
})
