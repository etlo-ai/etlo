import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { stat } from 'node:fs/promises'
import { defineConnector } from '@etlo/connector-sdk'
import { ModelRuntime } from '../models/model-runtime.ts'
import { systemClock } from '../shared/clock.ts'
import type { DashboardDef, EngineEvent } from '../shared/types.ts'
import {
  cleanup,
  closeTestEngine,
  demoEngine,
  duckdbOf,
  inProcess,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  until,
  workspaceOf,
} from '../testing/harness.ts'
import { ProjectClock } from '../workspace/project-clock.ts'
import { DashboardRuntime } from './dashboard-runtime.ts'
import { dashboardScope, draftScope } from './widgets.ts'

afterEach(cleanup)

const ROWS_PAST_THE_WRITE_AHEAD_LOG = 200_000

const wideModel = (version: number) => ({
  name: 'wide',
  sql: `select range as id, hash(range)::varchar || hash(range + 1)::varchar as digest, ${version} as version from range(${ROWS_PAST_THE_WRITE_AHEAD_LOG})`,
})

describe('a refresh that rebuilt a model', () => {
  test('lets the next rebuild reuse the blocks of the table it replaced, so the warehouse file stops growing', async () => {
    const engine = await openTestEngine({ inMemory: false })
    const file = workspaceOf(engine).databasePath
    const sizes: number[] = []
    for (let version = 1; version <= 6; version++) {
      await workspaceOf(engine).saveModel(wideModel(version))
      await engine.refresh()
      sizes.push((await stat(file)).size)
    }
    expect(Math.max(...sizes.slice(2))).toBeLessThanOrEqual(Math.max(...sizes.slice(0, 2)))
  })

  test('checkpoints once at its end, and one that rebuilt nothing does not', async () => {
    const engine = await openTestEngine()
    await workspaceOf(engine).saveModel({ name: 'small', sql: 'select 1 as n' })
    const checkpoint = spyOn(duckdbOf(engine), 'checkpoint')

    await engine.refresh()
    expect(checkpoint).toHaveBeenCalledTimes(1)
    expect(await checkpoint.mock.results[0]!.value).toBe('checkpointed')

    await engine.refresh()
    expect(checkpoint).toHaveBeenCalledTimes(1)
  })

  test('announces changed source tables alongside rebuilt models, and emits nothing when nothing changed', async () => {
    const engine = await openTestEngine()
    await workspaceOf(engine).saveModel({ name: 'numbers', sql: 'select 1 as n' })
    const announced: string[][] = []
    engine.on((event: EngineEvent) => {
      if (event.type === 'data-changed') announced.push(event.tables)
    })

    await engine.refresh(['shop.orders'])
    expect(announced).toEqual([['shop.orders', 'models.numbers']])

    await engine.refresh()
    expect(announced).toEqual([['shop.orders', 'models.numbers']])

    await engine.refresh(['shop.orders'])
    expect(announced).toEqual([['shop.orders', 'models.numbers'], ['shop.orders']])
  })

  test('dashboard returns the direct tables read by its widgets and filter options', async () => {
    const engine = await openTestEngine()
    await workspaceOf(engine).saveModel({ name: 'events', sql: "select 1 as id, 'a' as cat" })
    await workspaceOf(engine).saveModel({ name: 'cats', sql: "select 'a' as cat" })
    await engine.refresh()
    await workspaceOf(engine).saveDashboard({
      id: 'overview',
      title: 'Overview',
      filters: [{ id: 'cat', label: 'Cat', type: 'select', options: 'select cat from models.cats' }],
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select count(*) as value from models.events' }],
    })

    const view = await engine.dashboard(owner, 'overview')
    expect(view.tables).toEqual(['models.cats', 'models.events'])
  })

  test('a sync announces changed source tables and rebuilt models once, and emits no data-changed on a no-change sync', async () => {
    let rows = [{ id: '1', total: 10 }]
    const shop = defineConnector({
      id: 'shop',
      name: 'Shop',
      version: '0.1.0',
      description: 'Test shop',
      hosts: [],
      configFields: [],
      async discover() {
        return [
          {
            name: 'orders',
            primaryKey: ['id'],
            syncMode: 'snapshot',
            columns: { id: 'VARCHAR', total: 'BIGINT' },
          },
        ]
      },
      async *read() {
        yield { type: 'records', records: rows }
      },
    })
    const engine = await openTestEngine(inProcess([shop]))
    await workspaceOf(engine).saveSource({ id: 'shop', name: 'Shop', connector: 'shop', config: {} })
    await workspaceOf(engine).saveModel({
      name: 'revenue',
      sql: 'select sum(total) as total from shop.orders',
    })
    const announced: string[][] = []
    engine.on((event: EngineEvent) => {
      if (event.type === 'data-changed') announced.push(event.tables)
    })

    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(announced).toEqual([['shop.orders', 'models.revenue']])

    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(announced).toEqual([['shop.orders', 'models.revenue']])

    rows = [
      { id: '1', total: 10 },
      { id: '2', total: 20 },
    ]
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(announced).toEqual([
      ['shop.orders', 'models.revenue'],
      ['shop.orders', 'models.revenue'],
    ])
  })
})

describe('a failing model', () => {
  test('is built once across dashboard reads, keeps showing its error, and rebuilds when its SQL or an input changes', async () => {
    const engine = await demoEngine()
    await workspaceOf(engine).saveModel({
      name: 'broken',
      sql: 'select missing_column from demo.deal',
    })
    const built = spyOn(duckdbOf(engine), 'stageModel')
    onCleanup(() => built.mockRestore())

    await engine.dashboard(owner, 'sales')
    await engine.dashboard(owner, 'sales')

    expect(built.mock.calls.map(([name]) => name)).toEqual(['broken'])
    const overview = await engine.overview(owner)
    const broken = overview.models.find((model) => model.name === 'broken')
    expect(broken?.error).toContain('missing_column')

    built.mockClear()
    await workspaceOf(engine).saveModel({
      name: 'broken',
      sql: 'select still_missing from demo.deal',
    })
    await engine.dashboard(owner, 'sales')
    expect(built.mock.calls.map(([name]) => name)).toEqual(['broken'])
    const afterSql = (await engine.overview(owner)).models.find((model) => model.name === 'broken')
    expect(afterSql?.error).toContain('still_missing')

    built.mockClear()
    await duckdbOf(engine).write((conn) => conn.run('update demo.deal set amount = amount + 1'))
    await engine['revisions'].check('demo', 'deal')
    await engine.dashboard(owner, 'sales')
    expect(built.mock.calls.map(([name]) => name)).toContain('broken')
  })

  test('is retried on an explicit refresh or a restart, so a transient failure does not stick', async () => {
    const engine = await demoEngine()
    await workspaceOf(engine).saveModel({ name: 'flaky', sql: 'select count(*) as n from demo.deal' })
    const db = duckdbOf(engine)
    const original = db.stageModel.bind(db)
    let failNext = true
    const built = spyOn(db, 'stageModel').mockImplementation(async (name, sql) => {
      if (name === 'flaky' && failNext) {
        failNext = false
        throw new Error('Out of Memory Error: transient')
      }
      return original(name, sql)
    })
    onCleanup(() => built.mockRestore())

    await engine.dashboard(owner, 'sales')
    expect(built.mock.calls.map(([name]) => name)).toEqual(['flaky'])
    expect((await engine.overview(owner)).models.find((model) => model.name === 'flaky')?.error).toContain(
      'transient',
    )

    built.mockClear()
    await engine.dashboard(owner, 'sales')
    expect(built).not.toHaveBeenCalled()

    await engine.refresh()
    expect(built.mock.calls.map(([name]) => name)).toEqual(['flaky'])
    expect((await engine.overview(owner)).models.find((model) => model.name === 'flaky')?.error).toBeNull()

    built.mockClear()
    failNext = true
    await workspaceOf(engine).saveModel({ name: 'flaky', sql: 'select count(*) as total from demo.deal' })
    await engine.dashboard(owner, 'sales')
    expect((await engine.overview(owner)).models.find((model) => model.name === 'flaky')?.error).toContain(
      'transient',
    )
    await engine.saveModel(owner, 'flaky', 'select count(*) as total from demo.deal')
    expect((await engine.overview(owner)).models.find((model) => model.name === 'flaky')?.error).toBeNull()

    const { root } = workspaceOf(engine)
    failNext = true
    await workspaceOf(engine).saveModel({ name: 'flaky', sql: 'select count(*) as n2 from demo.deal' })
    await engine.dashboard(owner, 'sales')
    expect((await engine.overview(owner)).models.find((model) => model.name === 'flaky')?.error).toContain(
      'transient',
    )
    await closeTestEngine(engine)

    const reopened = await openTestEngine({ root })
    expect((await reopened.overview(owner)).models.find((model) => model.name === 'flaky')?.error).toBeNull()
  })
})

describe('reading a dashboard while a refresh is running', () => {
  const mixedDashboard: DashboardDef = {
    id: 'mixed',
    title: 'Mixed',
    blocks: [
      { id: 'raw_sum', title: 'Raw sum', type: 'kpi', sql: 'select sum(amount) as value from demo.deal' },
      {
        id: 'deals_sum',
        title: 'Deals sum',
        type: 'kpi',
        sql: 'select sum(amount) as value from models.deals',
      },
      {
        id: 'monthly_sum',
        title: 'Monthly sum',
        type: 'kpi',
        sql: 'select sum(won_revenue) as value from models.monthly_revenue',
      },
    ],
  }

  test('returns cached rows from before the refresh without waiting or mixing revisions', async () => {
    const engine = await demoEngine()
    const saved = await engine.saveDashboard(owner, mixedDashboard)
    expect(saved.result.saved).toBe(true)
    const before = await engine.dashboard(owner, 'mixed')
    const beforeValues = before.widgets.map((widget) => widget.result!.rows[0]!.value)

    await duckdbOf(engine).write((conn) => conn.run('update demo.deal set amount = amount * 2'))
    await engine['revisions'].check('demo', 'deal')

    const db = duckdbOf(engine)
    const buildModel = db.stageModel.bind(db)
    const halfway = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const spy = spyOn(db, 'stageModel').mockImplementation(async (name, sql) => {
      if (name === 'monthly_revenue') {
        halfway.resolve()
        await letGo.promise
      }
      return buildModel(name, sql)
    })
    onCleanup(() => {
      letGo.resolve()
      spy.mockRestore()
    })

    let refreshDone = false
    const refreshing = engine.refresh().then(() => {
      refreshDone = true
    })
    await halfway.promise

    const during = await engine.dashboard(owner, 'mixed')
    expect(refreshDone).toBe(false)
    expect(during.widgets.every((widget) => widget.cached)).toBe(true)
    expect(during.widgets.map((widget) => widget.result!.rows[0]!.value)).toEqual(beforeValues)

    letGo.resolve()
    await refreshing

    const after = await engine.dashboard(owner, 'mixed')
    expect(after.widgets.map((widget) => widget.result!.rows[0]!.value)).toEqual(
      beforeValues.map((value) => Number(value) * 2),
    )
  })

  test('hits settled cache for CTE-shadowed widgets and select filters without running DuckDB select', async () => {
    const engine = await demoEngine()
    const cteDashboard: DashboardDef = {
      id: 'cte_settled',
      title: 'CTE Settled',
      filters: [
        {
          id: 'stage',
          label: 'Stage',
          type: 'select',
          options: "with demo as (select 'open' as deal) select demo.deal as stage from demo",
        },
      ],
      blocks: [
        {
          id: 'shadow_kpi',
          title: 'Shadow KPI',
          type: 'kpi',
          sql: 'with demo as (select 42 as deal) select demo.deal as value from demo',
        },
      ],
    }
    await workspaceOf(engine).saveDashboard(cteDashboard)
    const warmDashboard = await engine.dashboard(owner, 'cte_settled')
    expect(warmDashboard.widgets[0]?.result?.rows).toEqual([{ value: 42 }])
    const warmOptions = await engine.filterOptions(owner, 'cte_settled')
    expect(warmOptions.stage).toEqual({ options: [{ value: 'open', label: 'open' }], error: null })

    await duckdbOf(engine).write((conn) => conn.run('update demo.deal set amount = amount * 2'))
    await engine['revisions'].check('demo', 'deal')

    const db = duckdbOf(engine)
    const buildModel = db.stageModel.bind(db)
    const halfway = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const stageSpy = spyOn(db, 'stageModel').mockImplementation(async (name, sql) => {
      if (name === 'monthly_revenue') {
        halfway.resolve()
        await letGo.promise
      }
      return buildModel(name, sql)
    })
    onCleanup(() => {
      letGo.resolve()
      stageSpy.mockRestore()
    })

    let refreshDone = false
    const refreshing = engine.refresh().then(() => {
      refreshDone = true
    })
    await halfway.promise

    const selectSpy = spyOn(db, 'select')
    onCleanup(() => selectSpy.mockRestore())

    const duringDashboard = await engine.dashboard(owner, 'cte_settled')
    const duringOptions = await engine.filterOptions(owner, 'cte_settled')

    expect(refreshDone).toBe(false)
    expect(duringDashboard.widgets[0]?.cached).toBe(true)
    expect(duringDashboard.widgets[0]?.result?.rows).toEqual([{ value: 42 }])
    expect(duringOptions.stage).toEqual({ options: [{ value: 'open', label: 'open' }], error: null })
    expect(selectSpy).not.toHaveBeenCalled()

    letGo.resolve()
    await refreshing
  }, 2_000)

  test('waits for the refresh and returns built rows when the dashboard was never cached', async () => {
    const engine = await demoEngine()
    await workspaceOf(engine).saveDashboard(mixedDashboard)

    await duckdbOf(engine).write((conn) => conn.run('update demo.deal set amount = amount * 2'))
    await engine['revisions'].check('demo', 'deal')

    const db = duckdbOf(engine)
    const buildModel = db.stageModel.bind(db)
    const atBuild = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const spy = spyOn(db, 'stageModel').mockImplementation(async (name, sql) => {
      if (name === 'deals') {
        atBuild.resolve()
        await letGo.promise
      }
      return buildModel(name, sql)
    })
    const builds = spyOn(engine['modelRuntime'], 'buildModels')
    onCleanup(() => {
      letGo.resolve()
      spy.mockRestore()
      builds.mockRestore()
    })

    const refreshing = engine.refresh()
    await atBuild.promise

    let answered = false
    const read = engine.dashboard(owner, 'mixed').then((view) => {
      answered = true
      return view
    })
    await until(
      () => builds.mock.calls.length,
      (calls) => calls === 2,
    )
    expect(answered).toBe(false)

    letGo.resolve()
    const [view] = await Promise.all([read, refreshing])
    expect(view.widgets.every((widget) => widget.error === null)).toBe(true)
    expect(view.widgets.every((widget) => Number(widget.result!.rows[0]!.value) > 0)).toBe(true)
  })
})

describe('DashboardRuntime.checkDashboard', () => {
  test('waits for interrupted catch-up and forwards scope and widget-subset options', async () => {
    const engine = await openTestEngine()
    const workspace = workspaceOf(engine)
    const db = duckdbOf(engine)
    const projectClock = new ProjectClock({ workspace, warehouse: db, clock: systemClock })
    await projectClock.load()

    const catchUpGate = Promise.withResolvers<void>()
    let waitCalls = 0
    const catchUp = {
      isRunning: true,
      waitForInterrupted: () => {
        waitCalls++
        return catchUpGate.promise
      },
    }
    const models = new ModelRuntime({
      workspace,
      db,
      meta: metaOf(engine),
      revisions: engine['revisions'],
      projectClock,
      mask: async (texts) => texts,
      catchUp,
    })
    const dashboards = new DashboardRuntime({
      workspace,
      db,
      meta: metaOf(engine),
      revisions: engine['revisions'],
      projectClock,
      models,
      mask: async (texts) => texts,
      emit: () => {},
      catchUp,
      loadMetrics: () => engine['parts'].metrics.resolutionContext(),
    })
    onCleanup(() => {
      catchUpGate.resolve()
    })

    const selectSpy = spyOn(db, 'select')
    onCleanup(() => selectSpy.mockRestore())

    const dashboard: DashboardDef = {
      id: 'draft_check',
      title: 'Draft check',
      filters: [{ id: 'f', label: 'F', type: 'select', options: 'select nope from missing_options_table' }],
      blocks: [
        { id: 'w1', title: 'W1', type: 'kpi', sql: 'select 11 as value' },
        { id: 'w2', title: 'W2', type: 'kpi', sql: 'select 22 as value from missing_widget_table' },
      ],
    }
    const draft = draftScope('alice', 'draft_check')

    let settled = false
    const pending = dashboards.checkDashboard(dashboard, { scope: draft, only: ['w1'] }).then((result) => {
      settled = true
      return result
    })

    await Promise.resolve()
    expect(waitCalls).toBe(1)
    expect(settled).toBe(false)
    expect(selectSpy).not.toHaveBeenCalled()

    catchUpGate.resolve()
    const checked = await pending
    expect(checked.ok).toBe(true)
    if (!checked.ok) throw new Error('expected ok')
    expect(checked.widgets.map((widget) => widget.id)).toEqual(['w1'])

    await checked.cacheResults()

    const w1Only: DashboardDef = { ...dashboard, blocks: [dashboard.blocks[0]!] }
    const draftRead = await dashboards.widgets(w1Only, {}, draft)
    expect(draftRead).toMatchObject([{ id: 'w1', cached: true, result: { rows: [{ value: 11 }] } }])

    const savedRead = await dashboards.widgets(w1Only, {}, dashboardScope('draft_check'))
    expect(savedRead).toMatchObject([{ id: 'w1', cached: false, result: { rows: [{ value: 11 }] } }])
  })
})
