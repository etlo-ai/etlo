import { afterEach, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { defineConnector } from '@etlo/connector-sdk'
import type { DashboardDef, WidgetDef } from '../shared/types.ts'
import type { Engine } from '../engine.ts'
import {
  cleanup,
  closeTestEngine,
  inProcess,
  onceForAllTests,
  openTestEngine,
  owner,
  temporaryFolder,
  workspaceOf,
} from '../testing/harness.ts'
import { snapshotDir, stampSnapshot } from '../testing/git-template.ts'
import { converse, step, toolOutput, user } from './agent-fixtures.ts'

afterEach(cleanup)

const ordersSql = (rows: string) => `select * from (values ${rows}) t(id, amount)`

const TWO_ORDERS = ordersSql('(1, 100.0), (2, 50.0)')
const THREE_ORDERS = ordersSql('(1, 200.0), (2, 50.0), (3, 10.0)')

const kpi = (id: string, sql: string, extra: Partial<WidgetDef> = {}): WidgetDef => ({
  id,
  title: id,
  type: 'kpi',
  sql,
  ...extra,
})

const revenue = kpi('revenue', 'select sum(amount) as value from models.orders')

let syncs = 0

const shop = defineConnector({
  id: 'shop',
  name: 'Shop',
  version: '0.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  discover: async () => [
    { name: 'visits', syncMode: 'snapshot', primaryKey: ['id'], columns: { id: 'BIGINT' } },
  ],
  async *read() {
    syncs++
    yield { type: 'records', records: Array.from({ length: syncs }, (_, index) => ({ id: index + 1 })) }
  },
})

type Act = (engine: Engine) => Promise<void>

const shopOrdersTemplate = onceForAllTests(async () => {
  syncs = 0
  const engine = await openTestEngine({ ...inProcess([shop]), blank: true, inMemory: false })
  await workspaceOf(engine).saveSource({ id: 'shop', name: 'Shop', connector: 'shop', config: {} })
  await engine.sync(owner, 'shop')
  await engine.saveModel(owner, 'orders', TWO_ORDERS)
  await closeTestEngine(engine)
  return snapshotDir(engine.root)
})

async function turnWith(
  script: ReturnType<typeof step>[],
  between: Record<number, Act>,
  setup: Act,
  clock?: Clock,
) {
  syncs = 1
  const prompts: unknown[] = []
  let engine: Engine | undefined
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      await between[prompts.length]?.(engine!)
      return script[prompts.length - 1]!
    },
  })
  const root = await temporaryFolder('etlo-causes-')
  await stampSnapshot(root, await shopOrdersTemplate())
  engine = await openTestEngine({
    ...inProcess([shop]),
    root,
    ...(clock && { clock: () => clock.now }),
    languageModel: async () => model,
  })
  await setup(engine)
  await converse(engine, { messages: [user('Change the orders')] })
  return prompts
}

async function saveDashboard(engine: Engine, dashboard: DashboardDef) {
  const saved = await engine.saveDashboard(owner, dashboard)
  if (!saved.result.saved) throw new Error(`${dashboard.id} didn't save: ${JSON.stringify(saved.result)}`)
}

async function syncShop(engine: Engine) {
  await engine.sync(owner, 'shop')
}

interface Listed {
  widget: { id: string }
  alsoMovedBy?: unknown
}

interface Changes {
  changed: Listed[]
  notListed: number
  othersMoved: unknown
}

function changesOf(prompt: unknown, tool: string) {
  return (toolOutput(prompt, tool).value as { valueChanges: Changes }).valueChanges
}

const listed = (changes: Changes) => changes.changed.map((change) => change.widget.id)

test('a widget that moved only because a sync landed during the turn is counted under others moved, with the source', async () => {
  const visits = kpi('visits', 'select count(*) as value from shop.visits')
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_model', input: { name: 'orders', sql: ordersSql('(1, 1.0)') } }),
      step({ text: 'Done.' }),
    ],
    { 2: syncShop },
    (engine) => saveDashboard(engine, { id: 'sales', title: 'Sales', blocks: [revenue, visits] }),
  )

  const changes = changesOf(prompts[2], 'save_model')
  expect(listed(changes)).toEqual(['revenue'])
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'sync', source: 'shop', widgets: 1 }] })
})

test('a widget that works again because a source’s first sync landed during the turn is counted under others moved, with the source', async () => {
  syncs = 0
  const visits = kpi('visits', 'select count(*) as value from shop.visits')
  const prompts: unknown[] = []
  const script = [
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ tool: 'save_model', input: { name: 'orders', sql: ordersSql('(1, 1.0)') } }),
    step({ text: 'Done.' }),
  ]
  let engine: Engine | undefined
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      if (prompts.length === 2) await syncShop(engine!)
      return script[prompts.length - 1]!
    },
  })
  engine = await openTestEngine({ ...inProcess([shop]), blank: true, languageModel: async () => model })
  await workspaceOf(engine).saveSource({ id: 'shop', name: 'Shop', connector: 'shop', config: {} })
  await engine.saveModel(owner, 'orders', TWO_ORDERS)
  await workspaceOf(engine).saveDashboard({ id: 'sales', title: 'Sales', blocks: [revenue, visits] })

  await converse(engine, { messages: [user('Change the orders')] })

  const changes = changesOf(prompts[2], 'save_model')
  expect(listed(changes)).toEqual(['revenue'])
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'sync', source: 'shop', widgets: 1 }] })
})

test('a widget whose source’s first sync lands while the turn’s before is taken is counted under others moved, with the source', async () => {
  syncs = 0
  const visits = kpi('visits', 'select count(*) as value from shop.visits')
  const prompts: unknown[] = []
  const script = [
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ text: 'Done.' }),
  ]
  let engine: Engine | undefined
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  engine = await openTestEngine({ ...inProcess([shop]), blank: true, languageModel: async () => model })
  await workspaceOf(engine).saveSource({ id: 'shop', name: 'Shop', connector: 'shop', config: {} })
  await engine.saveModel(owner, 'orders', TWO_ORDERS)
  const workspace = workspaceOf(engine)
  await workspace.deleteDashboard('sales')
  await workspace.saveDashboard({ id: 'a', title: 'A', blocks: [visits] })
  await workspace.saveDashboard({ id: 'b', title: 'B', blocks: [revenue] })
  const revisions = engine['revisions']
  const readRevisions = revisions.all.bind(revisions)
  const readDashboards = workspace.dashboards.bind(workspace)
  let dashboardsKeyed: number | null = null
  workspace.dashboards = async () => {
    dashboardsKeyed ??= 0
    return readDashboards()
  }
  revisions.all = async () => {
    const keyingDashboardB = dashboardsKeyed !== null && ++dashboardsKeyed === 2
    if (keyingDashboardB) await syncShop(engine!)
    return readRevisions()
  }

  await converse(engine, { messages: [user('Change the orders')] })

  const changes = changesOf(prompts[1], 'save_model')
  expect(listed(changes)).toEqual(['revenue'])
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'sync', source: 'shop', widgets: 1 }] })
})

test('a widget the turn only renames a filter of while a sync moves it is counted under others moved, with the source', async () => {
  const region = (label: string): DashboardDef => ({
    id: 'sales',
    title: 'Sales',
    filters: [{ id: 'region', label, type: 'select', options: ['eu', 'us'] }],
    blocks: [kpi('visits', "select count(*) as value from shop.visits where true [[AND 'eu' = {{region}}]]")],
  })
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_dashboard', input: region('Market') }),
      step({ text: 'Done.' }),
    ],
    { 2: syncShop },
    (engine) => saveDashboard(engine, region('Region')),
  )

  const changes = changesOf(prompts[2], 'save_dashboard')
  expect(changes.changed).toEqual([])
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'sync', source: 'shop', widgets: 1 }] })
})

test('a widget a sync moves while its unset optional block’s rolling period crosses midnight names the sync alone', async () => {
  const clock = { now: new Date('2026-11-25T23:30:00Z') }
  const dashboard: DashboardDef = {
    id: 'sales',
    title: 'Sales',
    filters: [
      { id: 'tag', label: 'Tag', type: 'text' },
      { id: 'period', label: 'Period', type: 'date_range', default: 'last_7_days' },
    ],
    blocks: [
      kpi(
        'visits',
        "select count(*) as value from shop.visits where true [[AND 'x' = {{tag}} AND {{period: d}}]]",
      ),
    ],
  }
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
      step({ text: 'Done.' }),
    ],
    {
      2: async (engine) => {
        clock.now = new Date('2026-11-26T00:30:00Z')
        await syncShop(engine)
      },
    },
    (engine) => saveDashboard(engine, dashboard),
    clock,
  )

  const changes = changesOf(prompts[2], 'save_model')
  expect(changes.changed).toEqual([])
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'sync', source: 'shop', widgets: 1 }] })
})

test('a widget that fails only because a sync landed during the turn is counted under others moved, not listed as failing', async () => {
  const oneVisit = kpi(
    'one_visit',
    "select cast(case when count(*) = 1 then '7' else 'many' end as integer) as value from shop.visits",
  )
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_model', input: { name: 'orders', sql: ordersSql('(1, 1.0)') } }),
      step({ text: 'Done.' }),
    ],
    { 2: syncShop },
    (engine) => saveDashboard(engine, { id: 'sales', title: 'Sales', blocks: [revenue, oneVisit] }),
  )

  const changes = changesOf(prompts[2], 'save_model')
  expect(listed(changes)).toEqual(['revenue'])
  expect(changes).toMatchObject({ stillFailing: 0, unchanged: 0 })
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'sync', source: 'shop', widgets: 1 }] })
})

test('a widget that reads the synced source and a model the turn saved is listed, with the note that new data also arrived', async () => {
  const both = kpi(
    'both',
    'select (select count(*) from shop.visits) + (select sum(amount) from models.orders) as value',
  )
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_dashboard', input: { id: 'sales', title: 'Sales', blocks: [revenue, both] } }),
      step({ text: 'Done.' }),
    ],
    { 2: syncShop },
    (engine) => saveDashboard(engine, { id: 'sales', title: 'Sales', blocks: [revenue, both] }),
  )

  const changes = changesOf(prompts[2], 'save_dashboard')
  expect(changes.changed).toEqual([
    expect.objectContaining({ widget: { id: 'revenue', title: 'revenue' } }),
    expect.objectContaining({
      widget: { id: 'both', title: 'both' },
      alsoMovedBy: [{ kind: 'sync', source: 'shop' }],
    }),
  ])
  expect(changes.changed[0]).not.toHaveProperty('alsoMovedBy')
  expect(changes.othersMoved).toEqual({ widgets: 0, causes: [] })
})

test('a widget reading a model built on a model the turn saved is the turn’s; one reading a model built only on the synced source is the sync’s', async () => {
  const bigOrders = kpi('big_orders', 'select count(*) as value from models.big_orders')
  const visitCount = kpi('visit_count', 'select sum(n) as value from models.visit_counts')
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_model', input: { name: 'orders', sql: ordersSql('(1, 200.0), (2, 70.0)') } }),
      step({ text: 'Done.' }),
    ],
    { 2: syncShop },
    async (engine) => {
      await engine.saveModel(owner, 'big_orders', 'select * from models.orders where amount > 60')
      await engine.saveModel(owner, 'visit_counts', 'select id, 1 as n from shop.visits')
      await saveDashboard(engine, { id: 'derived', title: 'Derived', blocks: [bigOrders, visitCount] })
    },
  )

  const changes = changesOf(prompts[2], 'save_model')
  expect(listed(changes)).toEqual(['big_orders'])
  expect(changes.changed[0]).not.toHaveProperty('alsoMovedBy')
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'sync', source: 'shop', widgets: 1 }] })
})

test('a widget whose only change is its clock bucket is counted under others moved, with the clock as cause', async () => {
  let now = new Date('2026-11-26T10:00:00Z')
  const roll = kpi('roll', 'select random() as value', { clock: 'hour' })
  const prompts: unknown[] = []
  const script = [
    step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
    step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
    step({ text: 'Done.' }),
  ]
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      if (prompts.length === 2) now = new Date('2026-11-26T11:30:00Z')
      return script[prompts.length - 1]!
    },
  })
  const engine = await openTestEngine({ blank: true, clock: () => now, languageModel: async () => model })
  await engine.saveModel(owner, 'orders', TWO_ORDERS)
  await saveDashboard(engine, { id: 'sales', title: 'Sales', blocks: [revenue, roll] })

  await converse(engine, { messages: [user('Try a third order, then undo it')] })

  const changes = changesOf(prompts[2], 'save_model')
  expect(changes.changed).toEqual([])
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'clock', widgets: 1 }] })
})

interface Clock {
  now: Date
}

async function clockedTurn(
  clock: Clock,
  script: ReturnType<typeof step>[],
  between: Record<number, Act>,
  setup: Act,
) {
  const prompts: unknown[] = []
  let engine: Engine | undefined
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      await between[prompts.length]?.(engine!)
      return script[prompts.length - 1]!
    },
  })
  engine = await openTestEngine({ clock: () => clock.now, languageModel: async () => model })
  await engine.saveModel(owner, 'orders', TWO_ORDERS)
  await setup(engine)
  await converse(engine, { messages: [user('Change the orders')] })
  return prompts
}

const datedCount = (sql = 'count(*)') =>
  kpi(
    'days',
    `select ${sql} as value from (values (date '2026-11-15'), (date '2026-11-24'), (date '1999-06-01')) t(d) where {{period: d}}`,
  )

const withPeriod = (period: string, blocks: WidgetDef[]): DashboardDef => ({
  id: 'sales',
  title: 'Sales',
  filters: [{ id: 'period', label: 'Period', type: 'date_range', default: period }],
  blocks,
})

test('a widget whose rolling date filter crosses midnight during the turn is counted under others moved, with the clock as cause', async () => {
  const clock = { now: new Date('2026-11-30T23:30:00Z') }
  const prompts = await clockedTurn(
    clock,
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
      step({ text: 'Done.' }),
    ],
    {
      2: async () => {
        clock.now = new Date('2026-12-01T00:30:00Z')
      },
    },
    (engine) => saveDashboard(engine, withPeriod('last_7_days', [revenue, datedCount()])),
  )

  const changes = changesOf(prompts[2], 'save_model')
  expect(changes.changed).toEqual([])
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'clock', widgets: 1 }] })
})

test('a widget the turn edits while its rolling date filter crosses midnight is listed, with the note that the clock moved it too', async () => {
  const clock = { now: new Date('2026-11-30T23:30:00Z') }
  const prompts = await clockedTurn(
    clock,
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_dashboard', input: withPeriod('last_7_days', [datedCount('count(*) * 10')]) }),
      step({ text: 'Done.' }),
    ],
    {
      2: async () => {
        clock.now = new Date('2026-12-01T00:30:00Z')
      },
    },
    (engine) => saveDashboard(engine, withPeriod('last_7_days', [datedCount()])),
  )

  const changes = changesOf(prompts[2], 'save_dashboard')
  expect(changes.changed).toEqual([
    expect.objectContaining({ widget: { id: 'days', title: 'days' }, alsoMovedBy: [{ kind: 'clock' }] }),
  ])
})

test('a widget whose date filter the turn changes from a rolling to a fixed period is the turn’s, not the clock’s', async () => {
  const clock = { now: new Date('2026-11-26T12:00:00Z') }
  const prompts = await clockedTurn(
    clock,
    [
      step({ tool: 'save_dashboard', input: withPeriod('1999-01-01..1999-12-31', [datedCount()]) }),
      step({ text: 'Done.' }),
    ],
    {},
    (engine) => saveDashboard(engine, withPeriod('last_year', [datedCount()])),
  )

  const changes = changesOf(prompts[1], 'save_dashboard')
  expect(changes.changed).toEqual([expect.objectContaining({ widget: { id: 'days', title: 'days' } })])
  expect(changes.changed[0]).not.toHaveProperty('alsoMovedBy')
  expect(changes.othersMoved).toEqual({ widgets: 0, causes: [] })
})

test('a widget whose period the turn swaps for its comparison while the clock stands still is the turn’s, with no clock noted', async () => {
  const clock = { now: new Date('2026-11-26T12:00:00Z') }
  const compared = kpi('days', datedCount().sql!.replace('{{period: d}}', '{{period.previous: d}}'))
  const prompts = await clockedTurn(
    clock,
    [
      step({ tool: 'save_dashboard', input: withPeriod('2026-11-01..2026-11-30', [compared]) }),
      step({ text: 'Done.' }),
    ],
    {},
    (engine) => saveDashboard(engine, withPeriod('2026-11-01..2026-11-30', [datedCount()])),
  )

  const changes = changesOf(prompts[1], 'save_dashboard')
  expect(listed(changes)).toEqual(['days'])
  expect(changes.changed[0]).not.toHaveProperty('alsoMovedBy')
  expect(changes.othersMoved).toEqual({ widgets: 0, causes: [] })
})

test('a widget the turn only reorders the filter bar of while a sync moves it is counted under others moved, with the source', async () => {
  const filters: NonNullable<DashboardDef['filters']> = [
    { id: 'tag', label: 'Tag', type: 'text' },
    { id: 'region', label: 'Region', type: 'text' },
  ]
  const ordered = (bar: DashboardDef['filters']): DashboardDef => ({
    id: 'sales',
    title: 'Sales',
    filters: bar,
    blocks: [
      kpi(
        'visits',
        "select count(*) as value from shop.visits where true [[AND 'eu' = {{region}}]] [[AND 'x' = {{tag}}]]",
      ),
    ],
  })
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_dashboard', input: ordered(filters.toReversed()) }),
      step({ text: 'Done.' }),
    ],
    { 2: syncShop },
    (engine) => saveDashboard(engine, ordered(filters)),
  )

  const changes = changesOf(prompts[2], 'save_dashboard')
  expect(changes.changed).toEqual([])
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'sync', source: 'shop', widgets: 1 }] })
})

test('a widget whose comparison period crosses midnight during the turn is counted under others moved, with the clock as cause', async () => {
  const clock = { now: new Date('2026-11-25T23:30:00Z') }
  const previous = kpi(
    'previous',
    "select count(*) as value from (values (date '2026-10-26')) t(d) where {{period.previous: d}}",
  )
  const prompts = await clockedTurn(
    clock,
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
      step({ text: 'Done.' }),
    ],
    {
      2: async () => {
        clock.now = new Date('2026-11-26T00:30:00Z')
      },
    },
    (engine) => saveDashboard(engine, withPeriod('this_month', [previous])),
  )

  const changes = changesOf(prompts[2], 'save_model')
  expect(changes.changed).toEqual([])
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'clock', widgets: 1 }] })
})

test('a widget the turn makes read a synced source table is the turn’s, with no sync noted', async () => {
  const one = kpi('visits', 'select 0 as value')
  const reads = kpi('visits', 'select count(*) as value from shop.visits')
  const prompts = await turnWith(
    [
      step({ tool: 'save_dashboard', input: { id: 'sales', title: 'Sales', blocks: [reads] } }),
      step({ text: 'Done.' }),
    ],
    {},
    (engine) => saveDashboard(engine, { id: 'sales', title: 'Sales', blocks: [one] }),
  )

  const changes = changesOf(prompts[1], 'save_dashboard')
  expect(listed(changes)).toEqual(['visits'])
  expect(changes.changed[0]).not.toHaveProperty('alsoMovedBy')
})

test('a widget that fails because someone else deleted the model it reads during the turn is counted under others moved, with the model', async () => {
  const owners = kpi('owners', 'select count(*) as value from models.owners')
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
      step({ text: 'Done.' }),
    ],
    {
      2: async (engine) => {
        await workspaceOf(engine).deleteModel('owners')
        await engine.refresh()
      },
    },
    async (engine) => {
      await engine.saveModel(owner, 'owners', "select * from (values ('ana')) t(name)")
      await saveDashboard(engine, { id: 'sales', title: 'Sales', blocks: [revenue, owners] })
    },
  )

  const changes = changesOf(prompts[2], 'save_model')
  expect(changes.changed).toEqual([])
  expect(changes.othersMoved).toEqual({
    widgets: 1,
    causes: [{ kind: 'model-saved-elsewhere', model: 'owners', widgets: 1 }],
  })
})

test('a dashboard someone else saves during the turn moves its widgets to others moved, not to the list', async () => {
  const count = kpi('count', 'select count(*) as value from shop.visits')
  const team: DashboardDef = { id: 'team', title: 'Team', blocks: [count] }
  const savedElsewhere: Act = (engine) =>
    saveDashboard(engine, {
      ...team,
      blocks: [{ ...count, sql: 'select count(*) * 10 as value from shop.visits' }],
    })
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
      step({ text: 'Done.' }),
    ],
    { 2: savedElsewhere },
    (engine) => saveDashboard(engine, team),
  )

  const changes = changesOf(prompts[2], 'save_model')
  expect(changes.changed).toEqual([])
  expect(changes.othersMoved).toEqual({
    widgets: 1,
    causes: [{ kind: 'dashboard-saved-elsewhere', dashboard: 'team', widgets: 1 }],
  })
})

test('the others moved count and its causes are in the result also when the list is cut at 20', async () => {
  const counters = Array.from({ length: 23 }, (_, index) =>
    kpi(`counter_${index}`, `select count(*) + ${index} as value from models.orders`),
  )
  const visits = kpi('visits', 'select count(*) as value from shop.visits')
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: TWO_ORDERS } }),
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({ text: 'Done.' }),
    ],
    { 2: syncShop },
    (engine) => saveDashboard(engine, { id: 'counters', title: 'Counters', blocks: [...counters, visits] }),
  )

  const changes = changesOf(prompts[2], 'save_model')
  expect(changes.changed).toHaveLength(20)
  expect(changes.notListed).toBe(3)
  expect(changes.othersMoved).toEqual({ widgets: 1, causes: [{ kind: 'sync', source: 'shop', widgets: 1 }] })
})

test('a saved model’s row count carries the note that new data also arrived when a sync moved it too', async () => {
  const prompts = await turnWith(
    [
      step({ tool: 'save_model', input: { name: 'orders', sql: THREE_ORDERS } }),
      step({
        tool: 'save_model',
        input: { name: 'visit_list', sql: "select id, 'web' as channel from shop.visits" },
      }),
      step({ text: 'Done.' }),
    ],
    { 2: syncShop },
    (engine) => engine.saveModel(owner, 'visit_list', 'select id from shop.visits').then(() => {}),
  )

  const rowCountOf = (prompt: unknown) =>
    (toolOutput(prompt, 'save_model').value as { rowCount: unknown }).rowCount
  expect(rowCountOf(prompts[1])).toEqual({
    kind: 'existed',
    rowsBefore: 2,
    rowsAfter: 3,
    contentsChanged: true,
  })
  expect(rowCountOf(prompts[2])).toEqual({
    kind: 'existed',
    rowsBefore: 1,
    rowsAfter: 2,
    contentsChanged: true,
    alsoMovedBy: [{ kind: 'sync', source: 'shop' }],
  })
})
