import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { defineConnector } from '@etlo/connector-sdk'
import type { EngineEvent } from '../shared/types.ts'
import {
  cleanup,
  closeTestEngine,
  demoEngine,
  duckdbOf,
  inProcess,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  until,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

function insertRunningRun(root: string, sourceId: string, startedAt = new Date().toISOString()) {
  const db = new Database(join(root, 'meta.sqlite'))
  try {
    db.query(
      `insert into sync_runs (id, source_id, started_by, started_at, status, records)
       values (?, ?, 'scheduler', ?, 'running', 0)`,
    ).run(`cut-${sourceId}-${Date.now()}`, sourceId, startedAt)
  } finally {
    db.close()
  }
}

function ageRuns(root: string, sourceId: string, startedAt: string) {
  const db = new Database(join(root, 'meta.sqlite'))
  try {
    db.query(`update sync_runs set started_at = ?, finished_at = ? where source_id = ?`).run(
      startedAt,
      startedAt,
      sourceId,
    )
  } finally {
    db.close()
  }
}

function tinyConnector(id: string) {
  return defineConnector({
    id,
    name: id,
    version: '0.0.0',
    description: id,
    hosts: [],
    configFields: [],
    discover: async () => [
      {
        name: 'items',
        primaryKey: ['id'],
        syncMode: 'snapshot',
        columns: { id: 'BIGINT' },
      },
    ],
    async *read() {
      yield { type: 'records', records: [{ id: 1 }] }
    },
  })
}

describe('startup catch-up', () => {
  test('answers HTTP overview and cached dashboard reads before an interrupted sync finishes catching up, then emits data-changed', async () => {
    const first = await demoEngine({ allowInconsistentState: true })
    const before = await first.dashboard(owner, 'sales')
    const beforePipeline = before.widgets.find((widget) => widget.id === 'open_pipeline')!.result!.rows[0]!
      .value
    const { root } = workspaceOf(first)
    await duckdbOf(first).write((conn) => conn.run('update demo.deal set amount = amount * 2'))
    await closeTestEngine(first)
    insertRunningRun(root, 'demo')

    const engine = await openTestEngine({ root, catchUp: 'manual' })
    const server = serveTestEngine(engine, 't')
    const db = duckdbOf(engine)
    const original = db.fingerprint.bind(db)
    const atFingerprint = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const spy = spyOn(db, 'fingerprint').mockImplementation(async (schema, table) => {
      if (schema === 'demo' && table === 'deal') {
        atFingerprint.resolve()
        await letGo.promise
      }
      return original(schema, table)
    })
    onCleanup(() => {
      letGo.resolve()
      spy.mockRestore()
    })

    const events: EngineEvent[] = []
    engine.on((event) => events.push(event))
    engine.startCatchUp()
    await atFingerprint.promise

    const headers = { authorization: 'Bearer t' }
    const overviewRes = await fetch(`http://127.0.0.1:${server.port}/api/overview`, { headers })
    expect(overviewRes.status).toBe(200)
    const overview = (await overviewRes.json()) as { dashboards: { id: string }[] }
    expect(overview.dashboards.some((dashboard) => dashboard.id === 'sales')).toBe(true)

    const dashboardRes = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/sales`, { headers })
    expect(dashboardRes.status).toBe(200)
    const during = (await dashboardRes.json()) as Awaited<ReturnType<typeof engine.dashboard>>
    expect(during.widgets.every((widget) => widget.cached)).toBe(true)
    expect(during.widgets.find((widget) => widget.id === 'open_pipeline')!.result!.rows[0]!.value).toBe(
      beforePipeline,
    )

    const unrelated = await engine.query(owner, 'select 1 as ok')
    expect(unrelated.rows).toEqual([{ ok: 1 }])

    let catalogAnswered = false
    const catalogRead = engine.catalog(owner).then((items) => {
      catalogAnswered = true
      return items
    })
    let tableRowsAnswered = false
    const tableRead = engine.tableRows(owner, 'demo.deal').then((rows) => {
      tableRowsAnswered = true
      return rows
    })
    let queryAnswered = false
    const sourceQuery = engine.query(owner, 'select sum(amount) as total from demo.deal').then((res) => {
      queryAnswered = true
      return res
    })

    await Promise.resolve()
    expect({ catalogAnswered, tableRowsAnswered, queryAnswered }).toEqual({
      catalogAnswered: false,
      tableRowsAnswered: false,
      queryAnswered: false,
    })

    letGo.resolve()
    const [catalog, rows, queried] = await Promise.all([catalogRead, tableRead, sourceQuery])
    expect(catalog.find((entry) => entry.table === 'demo.deal')?.rows).toBeGreaterThan(0)
    expect(rows.total).toBeGreaterThan(0)
    expect(Number(queried.rows[0]!.total)).toBeGreaterThan(0)

    await until(
      () => events.some((event) => event.type === 'data-changed'),
      (announced) => announced,
    )

    const after = await engine.dashboard(owner, 'sales')
    expect(after.widgets.find((widget) => widget.id === 'open_pipeline')!.result!.rows[0]!.value).toBe(
      Number(beforePipeline) * 2,
    )
  }, 5_000)

  test('keeps the scheduler from syncing a source while its catch-up is running, while other due sources still sync', async () => {
    const connectors = [tinyConnector('alpha_c'), tinyConnector('beta_c')]
    const first = await openTestEngine({ ...inProcess(connectors), inMemory: false })
    const { root } = workspaceOf(first)
    await workspaceOf(first).saveSource({
      id: 'alpha',
      name: 'Alpha',
      connector: 'alpha_c',
      config: {},
      schedule: { everyMinutes: 60 },
    })
    await workspaceOf(first).saveSource({
      id: 'beta',
      name: 'Beta',
      connector: 'beta_c',
      config: {},
      schedule: { everyMinutes: 60 },
    })
    expect((await first.sync(owner, 'alpha')).status).toBe('succeeded')
    await closeTestEngine(first)
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    ageRuns(root, 'alpha', twoHoursAgo)
    insertRunningRun(root, 'alpha', twoHoursAgo)

    const engine = await openTestEngine({ root, ...inProcess(connectors), catchUp: 'manual' })
    const db = duckdbOf(engine)
    const original = db.fingerprint.bind(db)
    const atFingerprint = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const spy = spyOn(db, 'fingerprint').mockImplementation(async (schema, table) => {
      if (schema === 'alpha') {
        atFingerprint.resolve()
        await letGo.promise
      }
      return original(schema, table)
    })
    onCleanup(() => {
      letGo.resolve()
      spy.mockRestore()
    })

    engine.startCatchUp()
    await atFingerprint.promise

    const during = await engine.tick(owner)
    expect(during.started).toContain('beta')
    expect(during.started).not.toContain('alpha')

    letGo.resolve()
    await engine.catchUp()

    const after = await engine.tick(owner)
    expect(after.started).toContain('alpha')
  }, 5_000)

  test('closes cleanly while background catch-up is in flight', async () => {
    const first = await demoEngine()
    const { root } = workspaceOf(first)
    await closeTestEngine(first)
    insertRunningRun(root, 'demo')

    const engine = await openTestEngine({ root, catchUp: 'manual' })
    const db = duckdbOf(engine)
    const original = db.fingerprint.bind(db)
    const atFingerprint = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const spy = spyOn(db, 'fingerprint').mockImplementation(async (schema, table) => {
      atFingerprint.resolve()
      await letGo.promise
      return original(schema, table)
    })
    onCleanup(() => {
      letGo.resolve()
      spy.mockRestore()
    })

    engine.startCatchUp()
    await atFingerprint.promise
    const closing = closeTestEngine(engine)
    letGo.resolve()
    await closing
  })

  test('re-checks an interrupted source on the next restart if shutdown stops catch-up early', async () => {
    const first = await demoEngine()
    const { root } = workspaceOf(first)
    await closeTestEngine(first)
    insertRunningRun(root, 'demo')

    const second = await openTestEngine({ root, catchUp: 'manual' })
    const db = duckdbOf(second)
    const original = db.fingerprint.bind(db)
    const atFingerprint = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const spy = spyOn(db, 'fingerprint').mockImplementation(async (schema, table) => {
      atFingerprint.resolve()
      await letGo.promise
      return original(schema, table)
    })
    onCleanup(() => {
      letGo.resolve()
      spy.mockRestore()
    })

    second.startCatchUp()
    await atFingerprint.promise
    const closing = closeTestEngine(second)
    letGo.resolve()
    await closing

    const third = await openTestEngine({ root, catchUp: 'manual' })
    const thirdFingerprints: string[] = []
    const thirdDb = duckdbOf(third)
    const thirdOriginal = thirdDb.fingerprint.bind(thirdDb)
    const thirdSpy = spyOn(thirdDb, 'fingerprint').mockImplementation(async (schema, table) => {
      thirdFingerprints.push(`${schema}.${table}`)
      return thirdOriginal(schema, table)
    })
    onCleanup(() => thirdSpy.mockRestore())

    await third.catchUp()
    expect(thirdFingerprints.some((name) => name.startsWith('demo.'))).toBe(true)
  })

  test('stopping a sync waiting on startup catch-up emits a terminal stopped event', async () => {
    const first = await demoEngine()
    const { root } = workspaceOf(first)
    await closeTestEngine(first)
    insertRunningRun(root, 'demo')

    const engine = await openTestEngine({ root, catchUp: 'manual' })
    const db = duckdbOf(engine)
    const original = db.fingerprint.bind(db)
    const atFingerprint = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const spy = spyOn(db, 'fingerprint').mockImplementation(async (schema, table) => {
      atFingerprint.resolve()
      await letGo.promise
      return original(schema, table)
    })
    onCleanup(() => {
      letGo.resolve()
      spy.mockRestore()
    })

    const syncEvents: string[] = []
    engine.on((event) => {
      if (event.type === 'sync' && event.sourceId === 'demo') syncEvents.push(event.status)
    })

    engine.startCatchUp()
    await atFingerprint.promise

    const syncing = engine.sync(owner, 'demo')
    const stopped = await engine.stopSync(owner, 'demo')
    expect(stopped?.status).toBe('stopped')
    expect((await syncing).status).toBe('stopped')
    expect(syncEvents.at(-1)).toBe('stopped')

    letGo.resolve()
    await engine.catchUp()
  })

  test('saveDashboard and saveModel wait for interrupted-sync catch-up before reading or building', async () => {
    const first = await demoEngine()
    const { root } = workspaceOf(first)
    await closeTestEngine(first)
    insertRunningRun(root, 'demo')

    const engine = await openTestEngine({ root, catchUp: 'manual' })
    const db = duckdbOf(engine)
    const original = db.fingerprint.bind(db)
    const atFingerprint = Promise.withResolvers<void>()
    const letGo = Promise.withResolvers<void>()
    const spy = spyOn(db, 'fingerprint').mockImplementation(async (schema, table) => {
      atFingerprint.resolve()
      await letGo.promise
      return original(schema, table)
    })
    onCleanup(() => {
      letGo.resolve()
      spy.mockRestore()
    })

    engine.startCatchUp()
    await atFingerprint.promise

    let modelSaved = false
    const savingModel = engine
      .saveModel(owner, 'after_catchup', 'select count(*) as n from demo.deal')
      .then(() => {
        modelSaved = true
      })
    let dashboardSaved = false
    const savingDashboard = engine
      .saveDashboard(owner, {
        id: 'after_catchup',
        title: 'After catchup',
        blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select count(*) as value from demo.deal' }],
      })
      .then(() => {
        dashboardSaved = true
      })

    await new Promise((resolve) => setImmediate(resolve))
    expect(modelSaved).toBe(false)
    expect(dashboardSaved).toBe(false)

    letGo.resolve()
    await Promise.all([savingModel, savingDashboard, engine.catchUp()])
    expect(modelSaved).toBe(true)
    expect(dashboardSaved).toBe(true)
  })

  test('saveModel and saveDashboard build unbuilt upstream models during catch-up before validating SQL', async () => {
    const first = await demoEngine()
    const { root } = workspaceOf(first)
    await closeTestEngine(first)
    await workspaceOf(first).saveModel({ name: 'totals', sql: 'select count(*) as n from demo.deal' })

    const engine = await openTestEngine({ root, catchUp: 'manual' })
    const savedModel = await engine.saveModel(owner, 'totals_copy', 'select n from models.totals')
    expect(savedModel.result.table).toBe('models.totals_copy')
    const savedDashboard = await engine.saveDashboard(owner, {
      id: 'totals_dash',
      title: 'Totals',
      blocks: [{ id: 'k', title: 'K', type: 'kpi', sql: 'select n as value from models.totals' }],
    })
    expect(savedDashboard.result.saved).toBe(true)
  })
})
