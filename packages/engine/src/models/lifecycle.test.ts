import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from '../agent/agent.ts'
import { type Reader, UnconfirmedReaders } from '../shared/readers.ts'
import type { Engine } from '../engine.ts'
import type { DashboardDef, EngineEvent } from '../shared/types.ts'
import {
  cleanup,
  closeTestEngine,
  demoEngine,
  duckdbOf,
  historyOf,
  metaOf,
  openTestEngine,
  owner,
  until,
  workspaceOf,
  writeProjectTimezone,
  onceForAllTests,
  onCleanup,
} from '../testing/harness.ts'

afterEach(cleanup)

const sharedDemo = onceForAllTests(() => demoEngine())

const monthlyRevenue: Reader = { kind: 'model', id: 'monthly_revenue' }
const sales: Reader = { kind: 'dashboard', id: 'sales' }
const dealsMetrics: Reader[] = [
  { kind: 'metric', id: 'new_deals' },
  { kind: 'metric', id: 'open_pipeline' },
  { kind: 'metric', id: 'win_rate' },
  { kind: 'metric', id: 'won_revenue' },
]
const dealsReaders: Reader[] = [monthlyRevenue, ...dealsMetrics, sales]
const dealsReadersList =
  'model monthly_revenue, metric new_deals, metric open_pipeline, metric win_rate, metric won_revenue, dashboard sales'

const modelFile = (engine: Engine, name: string) => join(workspaceOf(engine).root, 'models', `${name}.sql`)

async function rowCount(engine: Engine, table: string) {
  const counted = await engine.query(owner, `select count(*) as n from ${table}`)
  return counted.rows[0]!.n
}

async function stateOf(engine: Engine, name: string) {
  const path = modelFile(engine, name)
  const file = existsSync(path) ? await readFile(path, 'utf8') : null
  const head = await historyOf(engine).head()
  return { file, head }
}

describe('saving a model', () => {
  test('builds it and answers its table, row count and the tables it reads', async () => {
    const engine = await demoEngine()
    const saved = await engine.saveModel(
      owner,
      'won_by_owner',
      'select owner, sum(amount) as won from models.deals where is_won group by owner',
    )
    expect(saved.result).toEqual({ table: 'models.won_by_owner', rows: 8, dependencies: ['models.deals'] })
    expect(saved.commit).not.toBeNull()
  })

  test('a broken edit restores the previous version in the same change, so there is no history entry', async () => {
    const engine = await demoEngine()
    const sql = 'select owner, sum(amount) as won from models.deals where is_won group by owner'
    await engine.saveModel(owner, 'won_by_owner', sql)
    const before = await stateOf(engine, 'won_by_owner')

    await expect(engine.saveModel(owner, 'won_by_owner', 'select nope from models.deals')).rejects.toThrow(
      'nope',
    )
    expect(await stateOf(engine, 'won_by_owner')).toEqual(before)
    expect(await rowCount(engine, 'models.won_by_owner')).toBe(8)
  })

  test('a new model whose SQL fails to build leaves no file and no history entry', async () => {
    const engine = await sharedDemo()
    const before = await stateOf(engine, 'fresh')

    await expect(engine.saveModel(owner, 'fresh', 'select nope from models.deals')).rejects.toThrow('nope')
    expect(await stateOf(engine, 'fresh')).toEqual({ ...before, file: null })
  })

  test('SQL that is not one SELECT is refused before anything is written', async () => {
    const engine = await sharedDemo()
    const before = await stateOf(engine, 'sneaky')

    await expect(
      engine.saveModel(owner, 'sneaky', 'select 1); drop schema demo cascade; select (1'),
    ).rejects.toThrow()
    expect(await stateOf(engine, 'sneaky')).toEqual(before)
    expect(await rowCount(engine, 'demo.owner')).toBe(8)
  })
})

describe('a build of the models', () => {
  test('skips SQLite revision reads when up to date and reads revisions at most once per rebuilt model', async () => {
    const engine = await demoEngine()
    const runtime = engine['modelRuntime']
    await runtime.buildModels()
    const reads = spyOn(metaOf(engine).tables, 'tables')
    onCleanup(() => reads.mockRestore())

    await runtime.buildModels()
    expect(reads).toHaveBeenCalledTimes(0)

    reads.mockClear()
    const deals = (await workspaceOf(engine).model('deals'))!
    await workspaceOf(engine).saveModel({ ...deals, sql: `${deals.sql}\n-- edited` })
    const statuses = await runtime.buildModels()
    expect(statuses.filter((status) => status.rebuilt).map((status) => status.name)).toEqual(['deals'])
    expect(reads.mock.calls.length).toBeLessThanOrEqual(2)
  })

  test('does not treat a CTE shadowing a schema name as a table dependency or trigger a false rebuild', async () => {
    const engine = await demoEngine()
    const saved = await engine.saveModel(
      owner,
      'shadow_cte',
      'with models as (select 1 as deals) select models.deals as n from models',
    )
    expect(saved.result.dependencies).toEqual([])

    const deals = (await workspaceOf(engine).model('deals'))!
    await workspaceOf(engine).saveModel({ ...deals, sql: `${deals.sql} where amount >= 0` })
    const statuses = await engine['modelRuntime'].buildModels()
    const shadow = statuses.find((status) => status.name === 'shadow_cte')
    expect(shadow?.dependencies).toEqual([])
    expect(shadow?.rebuilt).toBe(false)
  })
})

describe('deleting a model', () => {
  test('is refused while read; with its readers gone, its file and table go, and undo restores it', async () => {
    const engine = await demoEngine()
    await expect(engine.deleteModel(owner, 'deals')).rejects.toThrow(
      `Change or delete what reads models.deals first: ${dealsReadersList}.`,
    )

    await engine.deleteDashboard(owner, 'sales')
    expect(await workspaceOf(engine).dashboards()).toEqual([])
    await engine.deleteMetric(owner, 'revenue_per_closed_deal')
    await engine.deleteMetric(owner, 'closed_deals')
    await engine.deleteModel(owner, 'monthly_revenue')
    const models = await workspaceOf(engine).models()
    expect(models.map((model) => model.name)).toEqual(['deals'])
    await expect(engine.query(owner, 'select * from models.monthly_revenue')).rejects.toThrow()

    const [latest] = await engine.historyEntries(owner)
    expect(latest!.title).toBe('Removed model monthly_revenue')
    await engine.undo(owner, { id: latest!.id })
    expect(await rowCount(engine, 'models.monthly_revenue')).toBeGreaterThan(0)
  })

  test('an unknown model says so', async () => {
    const engine = await sharedDemo()
    await expect(engine.deleteModel(owner, 'nope')).rejects.toThrow(
      'Unknown model "nope"; the project\'s models are deals, monthly_revenue',
    )
  })
})

describe('the reader rule', () => {
  test("without a confirmation, a refusal is the same error as a source's, carrying the current readers", async () => {
    const engine = await sharedDemo()
    const before = await stateOf(engine, 'deals')

    const deleted = engine.deleteModel(owner, 'deals')
    const error = (await deleted.catch((caught: unknown) => caught)) as Error
    expect(error).toBeInstanceOf(UnconfirmedReaders)
    expect((error as UnconfirmedReaders).readers).toEqual(dealsReaders)
    expect(error.message).toBe(`Change or delete what reads models.deals first: ${dealsReadersList}.`)
    expect(await stateOf(engine, 'deals')).toEqual(before)
  })

  test('a confirmation that differs from the readers now, as a set, is refused naming the current ones', async () => {
    const engine = await sharedDemo()
    const before = await stateOf(engine, 'deals')
    const differing: Record<string, Reader[]> = {
      added: [...dealsReaders, { kind: 'dashboard', id: 'gone' }],
      removed: [sales],
      swapped: [monthlyRevenue, ...dealsMetrics, { kind: 'dashboard', id: 'other' }],
      kindsSwapped: [
        { kind: 'dashboard', id: 'monthly_revenue' },
        ...dealsMetrics,
        { kind: 'model', id: 'sales' },
      ],
      empty: [],
    }

    for (const readers of Object.values(differing)) {
      const deleted = engine.deleteModel(owner, 'deals', { readers })
      const error = (await deleted.catch((caught: unknown) => caught)) as Error
      expect(error).toBeInstanceOf(UnconfirmedReaders)
      expect((error as UnconfirmedReaders).readers).toEqual(dealsReaders)
      expect(error.message).toBe(
        `What reads models.deals changed since you looked; they are now read by ${dealsReadersList}. ` +
          'Check these, then delete again or change them first.',
      )
    }
    expect(await stateOf(engine, 'deals')).toEqual(before)
  })

  test('confirming the exact readers, in any order, deletes the model and its table', async () => {
    const engine = await demoEngine()

    await engine.deleteModel(owner, 'deals', { readers: [...dealsReaders].reverse() })
    expect(existsSync(modelFile(engine, 'deals'))).toBe(false)
    await expect(engine.query(owner, 'select * from models.deals')).rejects.toThrow()
  })

  test('with no readers, a delete goes ahead with no confirmation or an empty one', async () => {
    const engine = await demoEngine()
    await engine.saveModel(owner, 'one', 'select 1 as x')
    await engine.saveModel(owner, 'two', 'select 2 as x')

    await engine.deleteModel(owner, 'one')
    await engine.deleteModel(owner, 'two', { readers: [] })
    const models = await workspaceOf(engine).models()
    expect(models.map((model) => model.name)).toEqual(['deals', 'monthly_revenue'])
  })

  test('confirmed readers that have since gone are refused, saying nothing reads the model now', async () => {
    const engine = await demoEngine()
    await engine.saveModel(owner, 'one', 'select 1 as x')

    const deleted = engine.deleteModel(owner, 'one', { readers: [sales] })
    await expect(deleted).rejects.toThrow(
      'What reads models.one changed since you looked: there are no readers now. Delete again to remove it.',
    )
  })

  test('a delete behind a dashboard save that reads the model in the commit queue is refused, naming the dashboard', async () => {
    const engine = await demoEngine()
    await engine.saveModel(owner, 'one', 'select 1 as x')
    const dashboard: DashboardDef = {
      id: 'board',
      title: 'Board',
      blocks: [{ id: 'all', title: 'All', type: 'table', sql: 'select * from models.one' }],
    }
    let letGo!: () => void
    const held = new Promise<void>((resolve) => (letGo = resolve))
    const ahead = historyOf(engine).inQueue(async () => {
      await held
      await workspaceOf(engine).saveDashboard(dashboard)
    })

    const queued = spyOn(historyOf(engine), 'commitChange')
    const deleted = engine.deleteModel(owner, 'one')
    try {
      await until(
        () => queued.mock.calls.length,
        (calls) => calls === 1,
      )
    } finally {
      letGo()
    }
    await ahead

    await expect(deleted).rejects.toThrow('Change or delete what reads models.one first: dashboard board.')
    expect(existsSync(modelFile(engine, 'one'))).toBe(true)
  })

  test("the agent's delete tool never confirms, so it is refused while readers exist and names them", async () => {
    const engine = await demoEngine()
    const before = await stateOf(engine, 'deals')
    const agent = buildAgent(engine, new MockLanguageModelV4(), { principal: owner, timezone: UTC })
    const options = {
      toolCallId: 'call',
      messages: [],
      abortSignal: new AbortController().signal,
      context: {},
    }

    await engine.beginAgentTurn(owner, 'turn-1')
    const deleted = agent.tools.delete_model.execute!({ name: 'deals' }, options)
    await expect(deleted).rejects.toThrow(
      `Change or delete what reads models.deals first: ${dealsReadersList}.`,
    )
    await engine.endAgentTurn(owner, 'turn-1', 'Delete deals')
    expect(await stateOf(engine, 'deals')).toEqual(before)
  })
})

describe('a change of project timezone', () => {
  test('rebuilds a model that calls local_time, and a widget reading it shows the new rows; undo rebuilds it back', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'local_hours',
      "select local_time(timestamp '2029-01-01 04:30:00') as shown_at",
    )
    const dashboard: DashboardDef = {
      id: 'hours',
      title: 'Hours',
      blocks: [{ id: 'at', title: 'At', type: 'table', sql: 'select shown_at from models.local_hours' }],
    }
    await engine.saveDashboard(owner, dashboard)
    const shown = async () => (await engine.dashboard(owner, 'hours')).widgets[0]!.result!.rows
    const inTable = async () => (await engine.query(owner, 'select shown_at from models.local_hours')).rows
    expect(await inTable()).toEqual([{ shown_at: '2029-01-01 04:30:00' }])

    const { commit } = await engine.setProjectTimezone(owner, 'America/New_York')
    expect(await inTable()).toEqual([{ shown_at: '2028-12-31 23:30:00' }])
    expect(await shown()).toEqual([{ shown_at: '2028-12-31 23:30:00' }])

    await engine.undo(owner, { id: commit! })
    expect(await inTable()).toEqual([{ shown_at: '2029-01-01 04:30:00' }])
    expect(await shown()).toEqual([{ shown_at: '2029-01-01 04:30:00' }])
  })

  test('written by hand, is read at once but reaches local_time only at the next build', async () => {
    const engine = await openTestEngine()
    await writeProjectTimezone(workspaceOf(engine).root, 'America/New_York')
    const shownAt = async () =>
      (await engine.query(owner, "select local_time(timestamp '2029-01-01 04:30:00') as shown_at")).rows

    expect(await engine.projectTimezone(owner)).toMatchObject({ kind: 'named', timezone: 'America/New_York' })
    expect(await shownAt()).toEqual([{ shown_at: '2029-01-01 04:30:00' }])

    await engine.refresh()
    expect(await shownAt()).toEqual([{ shown_at: '2028-12-31 23:30:00' }])
  })

  test('written by hand while the engine was closed, rebuilds a model that calls local_time when it opens', async () => {
    const closed = await openTestEngine()
    await closed.saveModel(
      owner,
      'local_hours',
      "select local_time(timestamp '2029-01-01 04:30:00') as shown_at",
    )
    const { root } = workspaceOf(closed)
    await closeTestEngine(closed)
    await writeProjectTimezone(root, 'America/New_York')

    const engine = await openTestEngine({ root })
    const inTable = await engine.query(owner, 'select shown_at from models.local_hours')
    expect(inTable.rows).toEqual([{ shown_at: '2028-12-31 23:30:00' }])
  })
})

describe('building the project', () => {
  const modelRuntimeOf = (engine: Engine) => engine['modelRuntime']
  const dashboardRuntimeOf = (engine: Engine) => engine['dashboardRuntime']
  const wonDeals: DashboardDef = {
    id: 'won',
    title: 'Won',
    blocks: [{ id: 'won', title: 'Won', type: 'table', sql: 'select * from models.deals where is_won' }],
  }

  test('two builds started at once each build every model once from its inputs as they were', async () => {
    const engine = await demoEngine()
    const original = await readFile(modelFile(engine, 'deals'), 'utf8')
    await writeFile(modelFile(engine, 'deals'), `${original}\nwhere d.is_won`)
    const built = spyOn(duckdbOf(engine), 'stageModel')

    const [first, second] = await Promise.all([
      modelRuntimeOf(engine).buildModels(),
      modelRuntimeOf(engine).buildModels(),
    ])

    expect(built.mock.calls.map(([name]) => name)).toEqual(['deals', 'monthly_revenue'])
    expect(first.filter((status) => status.rebuilt).map((status) => status.name)).toEqual([
      'deals',
      'monthly_revenue',
    ])
    expect(second.filter((status) => status.rebuilt)).toEqual([])
  })

  test('a close during a widget warm-up resolves only after it, nothing queries the closed warehouse and no data changes are announced', async () => {
    const engine = await demoEngine()
    await workspaceOf(engine).saveDashboard(wonDeals)
    const announced: EngineEvent[] = []
    engine.on((event) => {
      if (event.type === 'data-changed') announced.push(event)
    })
    const db = duckdbOf(engine)
    const select = db.select.bind(db)
    const closeWarehouse = db.close.bind(db)
    let warehouseClosed = false
    const queriedClosed: string[] = []
    const atWarmUp = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    spyOn(db, 'select').mockImplementation(async (...args) => {
      atWarmUp.resolve()
      await letGo.promise
      if (warehouseClosed) queriedClosed.push(args[0])
      return select(...args)
    })
    spyOn(db, 'close').mockImplementation(async () => {
      warehouseClosed = true
      await closeWarehouse()
    })

    const refreshed = engine.refresh()
    await atWarmUp.promise
    let closeResolved = false
    const closed = closeTestEngine(engine).then(() => {
      closeResolved = true
    })
    await setImmediate()
    await setImmediate()
    expect({ closeResolved, warehouseClosed }).toEqual({ closeResolved: false, warehouseClosed: false })

    letGo.resolve()
    await Promise.all([refreshed, closed])
    expect({ queriedClosed, announced }).toEqual({ queriedClosed: [], announced: [] })
  })

  test('a refresh whose build ends after close began computes no widgets', async () => {
    const engine = await demoEngine()
    await workspaceOf(engine).saveDashboard(wonDeals)
    const workspace = workspaceOf(engine)
    const models = workspace.models.bind(workspace)
    const atBuild = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    spyOn(workspace, 'models').mockImplementation(async () => {
      atBuild.resolve()
      await letGo.promise
      return models()
    })
    const selected = spyOn(duckdbOf(engine), 'select')
    const closing = spyOn(dashboardRuntimeOf(engine), 'close')

    const refreshed = engine.refresh()
    await atBuild.promise
    const closed = closeTestEngine(engine)
    await until(
      () => closing.mock.calls.length,
      (calls) => calls === 1,
    )
    letGo.resolve()
    await Promise.all([refreshed, closed])
    expect(selected).not.toHaveBeenCalled()
  })
})
