import { afterEach, expect, test } from 'bun:test'
import type { LanguageModel } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { BlockDef, DashboardDef } from '../shared/types.ts'
import type { Engine } from '../engine.ts'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  cleanup,
  closeTestEngine,
  onceForAllTests,
  openTestEngine,
  owner,
  temporaryFolder,
  workspaceOf,
} from '../testing/harness.ts'
import { snapshotDir, stampSnapshot } from '../testing/git-template.ts'
import { converse, scriptedModel, step, toolOutput, user } from './agent-fixtures.ts'

afterEach(cleanup)

const KPI = { widgetType: 'kpi', lowerIsBetter: false } as const
const TABLE = { widgetType: 'table', lowerIsBetter: false } as const
const ordersSql = (rows: string) => `select * from (values ${rows}) t(id, owner, amount)`

const TWO_ORDERS = ordersSql("(1, 'ana', 100.0), (2, 'bo', 50.0)")
const THREE_ORDERS = ordersSql("(1, 'ana', 200.0), (2, 'bo', 50.0), (3, 'cy', 10.0)")

const revenue: BlockDef = {
  id: 'revenue',
  title: 'Revenue',
  type: 'kpi',
  sql: 'select sum(amount) as value from models.orders',
}

const byOwner: BlockDef = {
  id: 'by_owner',
  title: 'Revenue by owner',
  type: 'table',
  sql: 'select owner, sum(amount) as won from models.orders group by 1 order by 1',
}

const orderCount: BlockDef = {
  id: 'order_count',
  title: 'Orders',
  type: 'kpi',
  sql: 'select count(*) as value from models.orders',
}

const target: BlockDef = { id: 'target', title: 'Target', type: 'kpi', sql: 'select 7 as value' }

const sales: DashboardDef = { id: 'sales', title: 'Sales', blocks: [revenue, byOwner] }
const team: DashboardDef = { id: 'team', title: 'Team', blocks: [orderCount, target] }

const ordersTemplate = onceForAllTests(async () => {
  const engine = await openTestEngine({ blank: true })
  await engine.saveModel(owner, 'orders', TWO_ORDERS)
  for (const dashboard of [sales, team]) {
    const saved = await engine.saveDashboard(owner, dashboard)
    if (!saved.result.saved) throw new Error(`${dashboard.id} didn't save: ${JSON.stringify(saved.result)}`)
  }
  await closeTestEngine(engine)
  return snapshotDir(engine.root)
})

async function ordersProject(model: LanguageModel | (() => LanguageModel)) {
  const languageModel = typeof model === 'function' ? model : () => model
  const root = await temporaryFolder('etlo-orders-')
  await stampSnapshot(root, await ordersTemplate())
  return openTestEngine({ root, languageModel: async () => languageModel() })
}

interface ToolResult {
  valueChanges?: unknown
  rowCount?: unknown
  cost?: unknown
  deleted?: string
  saved?: boolean
}

function resultOf(prompt: unknown, tool: string) {
  return toolOutput(prompt, tool).value as ToolResult
}

async function turnOf(engine: Engine, text: string) {
  return converse(engine, { messages: [user(text)] })
}

test("a save's result lists each widget, on any dashboard, whose value it changed", async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Updated the orders.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Double the first order and add a third')

  expect(resultOf(prompts[1], 'save_model').valueChanges).toEqual({
    changed: [
      {
        dashboard: { id: 'sales', title: 'Sales' },
        widget: { id: 'revenue', title: 'Revenue' },
        changes: [{ kind: 'values', columns: [{ column: 'value', before: 150, after: 260 }] }],
      },
      {
        dashboard: { id: 'sales', title: 'Sales' },
        widget: { id: 'by_owner', title: 'Revenue by owner' },
        changes: [
          {
            kind: 'rows',
            rowsBefore: 2,
            rowsAfter: 3,
            onlyBefore: 1,
            onlyAfter: 2,
            differing: [
              { side: 'before', row: { owner: 'ana', won: 100 } },
              { side: 'after', row: { owner: 'ana', won: 200 } },
              { side: 'after', row: { owner: 'cy', won: 10 } },
            ],
          },
        ],
      },
      {
        dashboard: { id: 'team', title: 'Team' },
        widget: { id: 'order_count', title: 'Orders' },
        changes: [{ kind: 'values', columns: [{ column: 'value', before: 2, after: 3 }] }],
      },
    ],
    failingModels: [],
    notListed: 0,
    unchanged: 1,
    stillFailing: 0,
    added: 0,
    removed: 0,
    othersMoved: { widgets: 0, causes: [] },
  })
})

test('a second save in the turn is compared against the same before: undoing the first reports no change', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
    step({ text: 'Put the orders back.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Try a third order, then undo it')

  expect(resultOf(prompts[1], 'save_model').valueChanges).toMatchObject({ unchanged: 1 })
  expect(resultOf(prompts[2], 'save_model').valueChanges).toEqual({
    changed: [],
    failingModels: [],
    notListed: 0,
    unchanged: 4,
    stillFailing: 0,
    added: 0,
    removed: 0,
    othersMoved: { widgets: 0, causes: [] },
  })
})

test('saving a dashboard pairs its widgets by id: an added and a removed widget are counted, not compared', async () => {
  const forecast: BlockDef = { id: 'forecast', title: 'Forecast', type: 'kpi', sql: 'select 9 as value' }
  const edited = { ...team, blocks: [{ ...orderCount, title: 'Order count' }, forecast] }
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_dashboard', input: edited }),
    step({ text: 'Swapped the target for a forecast.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Replace the target with a forecast')

  expect(resultOf(prompts[1], 'save_dashboard').valueChanges).toEqual({
    changed: [],
    failingModels: [],
    notListed: 0,
    unchanged: 3,
    stillFailing: 0,
    added: 1,
    removed: 1,
    othersMoved: { widgets: 0, causes: [] },
  })
})

test('a save that is refused returns no value changes', async () => {
  const broken: BlockDef = { ...target, sql: 'select value from models.missing' }
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_dashboard', input: { ...team, blocks: [orderCount, broken] } }),
    step({ text: 'That widget does not work.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Point the target at the missing table')

  const result = resultOf(prompts[1], 'save_dashboard')
  expect(result.saved).toBe(false)
  expect(result).not.toHaveProperty('valueChanges')
})

test('at most 20 changed widgets come in full, and the rest are counted', async () => {
  const counters: BlockDef[] = Array.from({ length: 23 }, (_, index) => ({
    id: `counter_${index}`,
    title: `Counter ${index}`,
    type: 'kpi',
    sql: `select count(*) + ${index} as value from models.orders`,
  }))
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Added an order.' }),
  ])
  const engine = await ordersProject(model)
  await engine.saveDashboard(owner, { id: 'counters', title: 'Counters', blocks: counters })

  await turnOf(engine, 'Add an order')

  const changes = resultOf(prompts[1], 'save_model').valueChanges as { changed: unknown[] }
  expect(changes.changed).toHaveLength(20)
  expect(changes).toMatchObject({ notListed: 6, unchanged: 1 })
})

test('the before is taken at the turn’s first change: a hand edit earlier in the turn lands in it', async () => {
  const script = [
    step({ tool: 'run_query', input: { sql: 'select count(*) from models.orders' } }),
    step({ tool: 'save_dashboard', input: { ...team, title: 'The team' } }),
    step({ text: 'Renamed the dashboard.' }),
  ]
  const prompts: unknown[] = []
  let engine: Engine | undefined
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      if (prompts.length === 2) await engine!.saveModel(owner, 'orders', THREE_ORDERS)
      return script[prompts.length - 1]!
    },
  })
  engine = await ordersProject(model)

  await turnOf(engine, 'Rename the team dashboard')

  expect(resultOf(prompts[2], 'save_dashboard').valueChanges).toMatchObject({ changed: [], unchanged: 4 })
})

test('the before is dropped when the turn ends, also when the turn fails', async () => {
  const turns = [
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      { stream: new ReadableStream({ start: (controller) => controller.error(new Error('model down')) }) },
    ],
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: ordersSql("(1, 'ana', 1.0)") } }),
      step({ text: 'One order left.' }),
    ],
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      const turn = prompts.length <= 2 ? turns[0]! : turns[1]!
      return turn[(prompts.length - 1) % 2]! as ReturnType<typeof step>
    },
  })
  const engine = await ordersProject(model)

  await expect(turnOf(engine, 'Add an order')).rejects.toThrow('model down')
  await turnOf(engine, 'Keep only the first order')

  const changes = resultOf(prompts[3], 'save_model').valueChanges as { changed: { widget: { id: string } }[] }
  expect(changes.changed.find((change) => change.widget.id === 'revenue')).toMatchObject({
    changes: [{ kind: 'values', columns: [{ column: 'value', before: 260, after: 1 }] }],
  })
})

test('saving a model returns its row count before and after and whether its contents changed', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Added an order.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Add an order')

  expect(resultOf(prompts[1], 'save_model').rowCount).toEqual({
    kind: 'existed',
    rowsBefore: 2,
    rowsAfter: 3,
    contentsChanged: true,
  })
})

test('a model no widget reads reports its row count too, and the same rows in another order are no change', async () => {
  const { model, prompts } = scriptedModel([
    step({
      tool: 'save_model',
      input: { name: 'owners', sql: "select * from (values ('bo'), ('ana')) t(owner)" },
    }),
    step({ text: 'Reordered the owners.' }),
  ])
  const engine = await ordersProject(model)
  await engine.saveModel(owner, 'owners', "select * from (values ('ana'), ('bo')) t(owner)")

  await turnOf(engine, 'List bo first')

  expect(resultOf(prompts[1], 'save_model')).toMatchObject({
    valueChanges: { changed: [] },
    rowCount: { kind: 'existed', rowsBefore: 2, rowsAfter: 2, contentsChanged: false },
  })
})

test('a model new in the turn has no row count before', async () => {
  const { model, prompts } = scriptedModel([
    step({
      tool: 'save_model',
      input: { name: 'big_orders', sql: 'select * from models.orders where amount > 60' },
    }),
    step({ text: 'Added the big orders.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Keep the big orders apart')

  expect(resultOf(prompts[1], 'save_model').rowCount).toEqual({ kind: 'new-in-turn', rowsAfter: 1 })
})

test("a model saved twice in a turn reports its row count against the turn's before, not the first save", async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
    step({ text: 'Put the orders back.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Try a third order, then undo it')

  expect(resultOf(prompts[2], 'save_model').rowCount).toEqual({
    kind: 'existed',
    rowsBefore: 2,
    rowsAfter: 2,
    contentsChanged: false,
  })
})

test('deleting a dashboard returns the value changes so far, its widgets counted as removed', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'delete_dashboard', input: { id: 'team' } }),
    step({ text: 'Deleted the team dashboard.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Delete the team dashboard')

  expect(resultOf(prompts[1], 'delete_dashboard')).toEqual({
    deleted: 'team',
    valueChanges: {
      changed: [],
      failingModels: [],
      notListed: 0,
      unchanged: 2,
      stillFailing: 0,
      added: 0,
      removed: 2,
      othersMoved: { widgets: 0, causes: [] },
    },
  })
})

test('deleting a model returns the value changes so far: what the earlier saves in the turn moved', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ tool: 'delete_model', input: { name: 'owners' } }),
    step({ text: 'Added an order and dropped the owners.' }),
  ])
  const engine = await ordersProject(model)
  await engine.saveModel(owner, 'owners', "select * from (values ('ana'), ('bo')) t(owner)")

  await turnOf(engine, 'Add an order and drop the owners model')

  expect(resultOf(prompts[2], 'delete_model')).toMatchObject({
    deleted: 'models.owners',
    valueChanges: { notListed: 0, unchanged: 1, added: 0, removed: 0 },
  })
  const changes = resultOf(prompts[2], 'delete_model').valueChanges as {
    changed: { widget: { id: string } }[]
  }
  expect(changes.changed.map((change) => change.widget.id)).toEqual(['revenue', 'by_owner', 'order_count'])
})

const WITHOUT_OWNER = 'select * from (values (1, 200.0), (2, 50.0)) t(id, amount)'

test('a widget that fails after the save is listed before every other change, with its error', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: WITHOUT_OWNER } }),
    step({ text: 'Dropped the owner.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Drop the owner column and double the first order')

  expect(resultOf(prompts[1], 'save_model').valueChanges).toMatchObject({
    changed: [
      {
        dashboard: { id: 'sales', title: 'Sales' },
        widget: { id: 'by_owner', title: 'Revenue by owner' },
        changes: [{ kind: 'fails', error: expect.stringContaining('"owner"') }],
      },
      {
        widget: { id: 'revenue' },
        changes: [{ kind: 'values', columns: [{ column: 'value', before: 150, after: 250 }] }],
      },
    ],
    unchanged: 2,
  })
})

test('a widget that failed before the turn and works after is "works again"; one failing throughout is still failing, not unchanged', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
    step({ text: 'Put the owner back.' }),
  ])
  const engine = await ordersProject(model)
  await engine.saveModel(owner, 'orders', WITHOUT_OWNER)
  const missing: BlockDef = {
    ...target,
    id: 'missing',
    title: 'Missing',
    sql: 'select nope from models.orders',
  }
  await workspaceOf(engine).saveDashboard({ id: 'broken', title: 'Broken', blocks: [missing] })

  await turnOf(engine, 'Bring the owner back')

  expect(resultOf(prompts[1], 'save_model').valueChanges).toEqual({
    changed: [
      {
        dashboard: { id: 'sales', title: 'Sales' },
        widget: { id: 'revenue', title: 'Revenue' },
        changes: [{ kind: 'values', columns: [{ column: 'value', before: 250, after: 150 }] }],
      },
      {
        dashboard: { id: 'sales', title: 'Sales' },
        widget: { id: 'by_owner', title: 'Revenue by owner' },
        changes: [{ kind: 'works-again' }],
      },
    ],
    failingModels: [],
    notListed: 0,
    unchanged: 2,
    stillFailing: 1,
    added: 0,
    removed: 0,
    othersMoved: { widgets: 0, causes: [] },
  })
})

test('a failing widget takes one of the 20 places listed in full before any other kind of change', async () => {
  const counters: BlockDef[] = Array.from({ length: 23 }, (_, index) => ({
    id: `counter_${index}`,
    title: `Counter ${index}`,
    type: 'kpi',
    sql: `select count(*) + ${index} as value from models.orders`,
  }))
  const threeWithoutOwner = 'select * from (values (1, 200.0), (2, 50.0), (3, 10.0)) t(id, amount)'
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: threeWithoutOwner } }),
    step({ text: 'Dropped the owner and added an order.' }),
  ])
  const engine = await ordersProject(model)
  await engine.saveDashboard(owner, { id: 'counters', title: 'Counters', blocks: counters })

  await turnOf(engine, 'Drop the owner and add an order')

  const changes = resultOf(prompts[1], 'save_model').valueChanges as {
    changed: { widget: { id: string }; changes: { kind: string }[] }[]
  }
  expect(changes.changed).toHaveLength(20)
  expect(changes.changed[0]).toMatchObject({ widget: { id: 'by_owner' }, changes: [{ kind: 'fails' }] })
  expect(changes).toMatchObject({ notListed: 6, unchanged: 1 })
})

test('a save that breaks a widget goes through, and a later save in the turn that repairs it reports it unchanged', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: WITHOUT_OWNER } }),
    step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
    step({ text: 'Put the owner back.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Drop the owner, then put it back')

  expect(resultOf(prompts[1], 'save_model')).toMatchObject({ table: 'models.orders', rows: 2 })
  expect(resultOf(prompts[2], 'save_model').valueChanges).toEqual({
    changed: [],
    failingModels: [],
    notListed: 0,
    unchanged: 4,
    stillFailing: 0,
    added: 0,
    removed: 0,
    othersMoved: { widgets: 0, causes: [] },
  })
})

test('a model built on the saved one that no longer builds is named with its error', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: WITHOUT_OWNER } }),
    step({ text: 'Dropped the owner.' }),
  ])
  const engine = await ordersProject(model)
  await engine.saveModel(owner, 'owners', 'select distinct owner from models.orders')
  await engine.saveModel(owner, 'order_ids', 'select id from models.orders')

  await turnOf(engine, 'Drop the owner column')

  expect(resultOf(prompts[1], 'save_model').valueChanges).toMatchObject({
    failingModels: [{ name: 'owners', error: expect.stringContaining('"owner"') }],
  })
})

test('a widget whose query gains another sort reports the same rows in a different order', async () => {
  const sorted = { ...byOwner, sql: byOwner.sql!.replace('order by 1', 'order by 2') }
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_dashboard', input: { ...sales, blocks: [revenue, sorted] } }),
    step({ text: 'Sorted by revenue.' }),
  ])
  const engine = await ordersProject(model)

  await turnOf(engine, 'Sort the owners by revenue')

  expect(resultOf(prompts[1], 'save_dashboard').valueChanges).toMatchObject({
    changed: [{ widget: { id: 'by_owner' }, changes: [{ kind: 'order' }] }],
    unchanged: 3,
  })
})

test("a turn's value changes are kept when it ends and read by its turn id, without the differing rows", async () => {
  const { model } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Updated the orders.' }),
  ])
  const engine = await ordersProject(model)
  const priced: BlockDef = {
    ...revenue,
    format: 'currency',
    decimals: 2,
    columns: { value: { compact: true } },
  }
  await engine.saveDashboard(owner, { ...sales, currency: 'EUR', blocks: [priced, byOwner] })

  const { turnId } = await turnOf(engine, 'Double the first order and add a third')

  expect(await engine.keptValueChanges(owner, turnId)).toEqual({
    kind: 'kept',
    changes: {
      changed: [
        {
          dashboard: { id: 'sales', title: 'Sales' },
          widget: { id: 'revenue', title: 'Revenue' },
          ...KPI,
          currency: 'EUR',
          changes: [
            {
              kind: 'values',
              columns: [
                {
                  column: 'value',
                  before: 150,
                  after: 260,
                  format: { format: 'currency', decimals: 2, compact: true },
                },
              ],
            },
          ],
        },
        {
          dashboard: { id: 'sales', title: 'Sales' },
          widget: { id: 'by_owner', title: 'Revenue by owner' },
          ...TABLE,
          currency: 'EUR',
          changes: [{ kind: 'rows', rowsBefore: 2, rowsAfter: 3, onlyBefore: 1, onlyAfter: 2 }],
        },
        {
          dashboard: { id: 'team', title: 'Team' },
          widget: { id: 'order_count', title: 'Orders' },
          ...KPI,
          changes: [{ kind: 'values', columns: [{ column: 'value', before: 2, after: 3, format: {} }] }],
        },
      ],
      failingModels: [],
      notListed: 0,
      unchanged: 1,
      stillFailing: 0,
      added: 0,
      removed: 0,
      othersMoved: { widgets: 0, causes: [] },
    },
  })
})

test("a turn's kept value changes carry a change of order and a change of columns as they are", async () => {
  const ranking: BlockDef = { ...byOwner, id: 'ranking', title: 'Owners' }
  const renamed = { ...byOwner, sql: byOwner.sql!.replace('as won', 'as revenue') }
  const sorted = { ...ranking, sql: ranking.sql!.replace('order by 1', 'order by 2') }
  const { model } = scriptedModel([
    step({ tool: 'save_dashboard', input: { ...sales, blocks: [revenue, renamed, sorted] } }),
    step({ text: 'Renamed the column and sorted the owners by revenue.' }),
  ])
  const engine = await ordersProject(model)
  await engine.saveDashboard(owner, { ...sales, blocks: [revenue, byOwner, ranking] })

  const { turnId } = await turnOf(engine, 'Call it revenue and sort the owners by it')

  expect(await engine.keptValueChanges(owner, turnId)).toEqual({
    kind: 'kept',
    changes: {
      changed: [
        {
          dashboard: { id: 'sales', title: 'Sales' },
          widget: { id: 'by_owner', title: 'Revenue by owner' },
          ...TABLE,
          changes: [
            { kind: 'columns', added: [], removed: [], renamed: [{ before: 'won', after: 'revenue' }] },
          ],
        },
        {
          dashboard: { id: 'sales', title: 'Sales' },
          widget: { id: 'ranking', title: 'Owners' },
          ...TABLE,
          changes: [{ kind: 'order' }],
        },
      ],
      failingModels: [],
      notListed: 0,
      unchanged: 3,
      stillFailing: 0,
      added: 0,
      removed: 0,
      othersMoved: { widgets: 0, causes: [] },
    },
  })
})

test("a turn's kept value changes carry a widget that fails with its error, one that works again, the still failing count and the failing models", async () => {
  const missing: BlockDef = {
    ...target,
    id: 'missing',
    title: 'Missing',
    sql: 'select nope from models.orders',
  }
  const { model } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: WITHOUT_OWNER } }),
    step({
      tool: 'save_dashboard',
      input: { ...team, blocks: [orderCount, { ...target, sql: 'select 8 as value' }] },
    }),
    step({ text: 'Dropped the owner and fixed the target.' }),
  ])
  const engine = await ordersProject(model)
  await engine.saveModel(owner, 'owners', 'select distinct owner from models.orders')
  await workspaceOf(engine).saveDashboard({ id: 'broken', title: 'Broken', blocks: [missing] })
  await workspaceOf(engine).saveDashboard({
    ...team,
    blocks: [orderCount, { ...target, sql: 'select value from models.missing' }],
  })

  const { turnId } = await turnOf(engine, 'Drop the owner column and fix the target')

  const kept = await engine.keptValueChanges(owner, turnId)
  expect(kept).toMatchObject({
    kind: 'kept',
    changes: {
      changed: [
        {
          dashboard: { id: 'sales', title: 'Sales' },
          widget: { id: 'by_owner', title: 'Revenue by owner' },
          changes: [{ kind: 'fails', error: expect.stringContaining('"owner"') }],
        },
        { widget: { id: 'revenue' } },
        {
          dashboard: { id: 'team', title: 'Team' },
          widget: { id: 'target' },
          changes: [{ kind: 'works-again' }],
        },
      ],
      failingModels: [{ name: 'owners', error: expect.stringContaining('"owner"') }],
      stillFailing: 1,
    },
  })
})

test("a turn's kept value changes carry the others moved count with its causes, and the note on a listed widget that another cause moved too", async () => {
  const gap: BlockDef = {
    id: 'gap',
    title: 'Gap to goal',
    type: 'kpi',
    sql: 'select (select sum(amount) from models.orders) - (select goal from models.targets) as value',
  }
  const goal: BlockDef = {
    id: 'goal',
    title: 'Goal',
    type: 'kpi',
    sql: 'select goal as value from models.targets',
  }
  const script = [
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Added an order.' }),
  ]
  let engine: Engine | undefined
  let calls = 0
  const model = new MockLanguageModelV4({
    doStream: async () => {
      calls++
      if (calls === 2) await engine!.saveModel(owner, 'targets', 'select 20 as goal')
      return script[calls - 1]!
    },
  })
  engine = await ordersProject(model)
  await engine.saveModel(owner, 'targets', 'select 10 as goal')
  await engine.saveDashboard(owner, { id: 'goals', title: 'Goals', blocks: [gap, goal] })

  const { turnId } = await turnOf(engine, 'Add an order')

  const kept = await engine.keptValueChanges(owner, turnId)
  const savedElsewhere = { kind: 'model-saved-elsewhere', model: 'targets' }
  expect(kept).toMatchObject({
    kind: 'kept',
    changes: {
      changed: expect.arrayContaining([
        {
          dashboard: { id: 'goals', title: 'Goals' },
          widget: { id: 'gap', title: 'Gap to goal' },
          ...KPI,
          changes: [{ kind: 'values', columns: [{ column: 'value', before: 140, after: 240, format: {} }] }],
          alsoMovedBy: [savedElsewhere],
        },
        revenueKept,
      ]),
      othersMoved: { widgets: 1, causes: [{ ...savedElsewhere, widgets: 1 }] },
    },
  })
})

const revenueKept = {
  dashboard: { id: 'sales', title: 'Sales' },
  widget: { id: 'revenue', title: 'Revenue' },
  ...KPI,
  changes: [{ kind: 'values', columns: [{ column: 'value', before: 150, after: 260, format: {} }] }],
}

test('a turn stopped mid tool call keeps the value changes of what it had saved', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let engine: Engine | undefined
  const model = new MockLanguageModelV4({
    doStream: async () => step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
  })
  engine = await ordersProject(model)
  const saveModel = engine.saveModel.bind(engine)
  engine.saveModel = async (principal, name, sql, options) => {
    started.resolve()
    await release.promise
    return saveModel(principal, name, sql, options)
  }

  const stop = new AbortController()
  const turn = await engine.streamAgentTurn(owner, { messages: [user('Add an order')], signal: stop.signal })
  const reading = Array.fromAsync(turn.stream)
  await started.promise
  stop.abort()
  release.resolve()
  await reading
  await turn.ended

  const kept = await engine.keptValueChanges(owner, turn.turnId)
  expect(kept).toMatchObject({ kind: 'kept', changes: { changed: expect.arrayContaining([revenueKept]) } })
})

test('a turn that failed keeps the value changes of what it had saved', async () => {
  const script = [
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    { stream: new ReadableStream({ start: (controller) => controller.error(new Error('model down')) }) },
  ]
  let calls = 0
  const model = new MockLanguageModelV4({
    doStream: async () => script[calls++]! as ReturnType<typeof step>,
  })
  const engine = await ordersProject(model)

  const turn = await engine.streamAgentTurn(owner, { messages: [user('Add an order')] })
  await expect(Array.fromAsync(turn.stream)).rejects.toThrow('model down')
  await turn.ended

  const kept = await engine.keptValueChanges(owner, turn.turnId)
  expect(kept).toMatchObject({ kind: 'kept', changes: { changed: expect.arrayContaining([revenueKept]) } })
})

test('a turn that changed no model or dashboard, one whose only model save failed, and an unknown turn id have nothing to show', async () => {
  const { model } = scriptedModel([
    step({
      tool: 'save_model',
      input: { name: 'orders', sql: "select cast('many' as integer) as id, 'ana' as owner, 1.0 as amount" },
    }),
    step({ text: 'That table does not exist.' }),
  ])
  const engine = await ordersProject(model)

  await engine.beginAgentTurn(owner, 'timezone-only')
  await engine.setProjectTimezone(owner, 'Europe/Berlin', { changes: engine.turnChanges })
  await engine.endAgentTurn(owner, 'timezone-only', 'Use Berlin time')
  const failed = await turnOf(engine, 'Count the orders as a number')

  const nothing = { kind: 'nothing-to-show' } as const
  expect(await engine.keptValueChanges(owner, 'timezone-only')).toEqual(nothing)
  expect(await engine.keptValueChanges(owner, failed.turnId)).toEqual(nothing)
  expect(await engine.keptValueChanges(owner, 'no-such-turn')).toEqual(nothing)
})

test('at most 200 changed widgets are kept, and the rest are counted', async () => {
  const counters: BlockDef[] = Array.from({ length: 203 }, (_, index) => ({
    id: `counter_${index}`,
    title: `Counter ${index}`,
    type: 'kpi',
    sql: `select count(*) + ${index} as value from models.orders`,
  }))
  const { model } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Added an order.' }),
  ])
  const engine = await ordersProject(model)
  await engine.saveDashboard(owner, { id: 'counters', title: 'Counters', blocks: counters })

  const { turnId } = await turnOf(engine, 'Add an order')

  const kept = await engine.keptValueChanges(owner, turnId)
  if (kept.kind !== 'kept') throw new Error('The turn kept no value changes')
  expect(kept.changes.changed).toHaveLength(200)
  expect(kept.changes).toMatchObject({ notListed: 6, unchanged: 1 })
})

test("a turn's kept value changes hold no timing, though its save reported what it cost", async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Updated the orders.' }),
  ])
  const engine = await ordersProject(model)

  const { turnId } = await turnOf(engine, 'Double the first order and add a third')

  expect(resultOf(prompts[1], 'save_model').cost).toMatchObject({
    models: [{ name: 'orders', buildMs: expect.any(Number) }],
  })
  const kept = await engine.keptValueChanges(owner, turnId)
  expect(kept).toMatchObject({ kind: 'kept', changes: { changed: expect.arrayContaining([revenueKept]) } })
  expect(JSON.stringify(kept)).not.toMatch(/Ms"|cost|timing/)
})

test("a turn's value changes are not in its commit or anywhere under the project's files", async () => {
  const { model } = scriptedModel([
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Updated the orders.' }),
  ])
  const engine = await ordersProject(model)

  const { turnId } = await turnOf(engine, 'Double the first order and add a third')

  expect(await engine.keptValueChanges(owner, turnId)).toMatchObject({ kind: 'kept' })
  const entry = (await engine.historyEntries(owner)).find((candidate) => candidate.turnId === turnId)
  const diff = JSON.stringify(await engine.historyDiff(owner, entry!.id))
  expect(diff).toContain('models/orders.sql')
  const root = workspaceOf(engine).root
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = entries
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name))
    .filter((path) => !path.startsWith(join(root, '.git')) && !/\.(duckdb|sqlite)/.test(path))
  const contents = await Promise.all(files.map((path) => readFile(path, 'utf8')))
  for (const text of [diff, ...contents]) {
    expect(text).not.toContain('260')
    expect(text).not.toContain('unchanged')
  }
})
