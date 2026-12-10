import { afterEach, describe, expect, test } from 'bun:test'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineConnector, RepairNeeded, type ConnectorContext, type StreamSchema } from '@etlo/connector-sdk'
import { connectorLimits } from './connector-process/limits.ts'
import { SCHEDULER } from './db/meta/index.ts'
import { DEFAULT_RUN_LIMITS } from './sync/limits.ts'
import type { Engine } from './engine.ts'
import type { EngineEvent } from './shared/types.ts'
import {
  cleanup,
  closeTestEngine,
  duckdbOf,
  fingerprints,
  inProcess,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  recordingLogger,
  serveTestEngine,
  until,
  workspaceOf,
} from './testing/harness.ts'

afterEach(cleanup)

const openEngine = (options: Parameters<typeof openTestEngine>[0] = {}) =>
  openTestEngine({ ...inProcess([testConnector]), ...options })

const behaviour = {
  snapshotRows: 0,
  failSnapshotAfter: Infinity,
  snapshotDelayMs: 0,
  eventPages: 0,
  failEventsAfterPage: Infinity,
  itemsNeedRepair: false,
}

let pauseAt: { point: string; reached: () => void } | undefined

async function pausePoint(ctx: ConnectorContext, point: string) {
  if (pauseAt?.point !== point) return
  pauseAt.reached()
  await new Promise((_, reject) =>
    ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }),
  )
}

const stream = (name: string, syncMode: StreamSchema['syncMode']): StreamSchema => ({
  name,
  syncMode,
  primaryKey: ['id'],
  columns: { id: 'BIGINT', value: 'VARCHAR' },
})

const EVENTS_PER_PAGE = 10

function eventIdsOnPage(page: number) {
  const first = page * EVENTS_PER_PAGE
  const own = Array.from({ length: EVENTS_PER_PAGE }, (_, i) => first + i)
  const previousPageLast = first - 1
  return page === 0 ? own : [previousPageLast, ...own]
}

const recordsOnPages = (...pages: number[]) =>
  pages.reduce((records, page) => records + eventIdsOnPage(page).length, 0)

const testConnector = defineConnector({
  id: 'test',
  name: 'Test',
  version: '0.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  async discover() {
    return [stream('items', 'snapshot'), stream('events', 'incremental')]
  },
  async *read(ctx, { stream, state }) {
    if (stream.name === 'items') {
      if (behaviour.itemsNeedRepair) throw new RepairNeeded('items', 'read no rows where it had some')
      for (let i = 0; i < behaviour.snapshotRows; i++) {
        if (i === behaviour.failSnapshotAfter) throw new Error('connection reset')
        await pausePoint(ctx, `items:${i}`)
        // oxlint-disable-next-line etlo/no-sleep-in-tests -- the connector's simulated time per page
        if (behaviour.snapshotDelayMs > 0) await Bun.sleep(behaviour.snapshotDelayMs)
        yield { type: 'records', records: [{ id: i, value: `item ${i}` }] }
      }
      return
    }
    const start = (state as { page?: number } | undefined)?.page ?? 0
    for (let page = start; page < behaviour.eventPages; page++) {
      if (page === behaviour.failEventsAfterPage) throw new Error('rate limited')
      await pausePoint(ctx, `events:${page}`)
      yield { type: 'records', records: eventIdsOnPage(page).map((id) => ({ id, value: `event ${id}` })) }
      yield { type: 'checkpoint', state: { page: page + 1 } }
    }
  },
})

async function addTestSource(engine: Engine) {
  await workspaceOf(engine).saveSource({ id: 'test', name: 'Test', connector: 'test', config: {} })
}

async function syncAndStopAt(engine: Engine, point: string) {
  const reached = Promise.withResolvers<void>()
  pauseAt = { point, reached: reached.resolve }
  const run = engine.sync(owner, 'test')
  try {
    await Promise.race([
      reached.promise,
      run.then(() => Promise.reject(new Error(`The sync never reached ${point}`))),
    ])
  } finally {
    pauseAt = undefined
  }
  expect(engine.syncProgress('test')).toMatchObject({ stopping: false })
  const stopped = await engine.stopSync(owner, 'test')
  expect(await run).toEqual(stopped!)
  expect(engine.isSyncing(owner, 'test')).toBe(false)
  return stopped!
}

function lastRun(engine: Engine) {
  const run = metaOf(engine)
    .syncRuns.latestRuns()
    .find((r) => r.sourceId === 'test')
  return run && { status: run.status, error: run.error }
}

describe('sync recovery', () => {
  test('an interrupted snapshot keeps the previous table', async () => {
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ log })
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 50, failSnapshotAfter: Infinity, eventPages: 0 })
    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')

    Object.assign(behaviour, { snapshotRows: 80, failSnapshotAfter: 30 })
    const failed = await engine.sync(owner, 'test')
    expect(failed.status).toBe('partial')
    expect(failed.error).toContain('connection reset')
    const logged = lines.find((line) => line.message.startsWith('[test] sync partial:'))
    expect(logged?.message).toContain('connection reset')
    expect(logged!.level).toBe('warn')

    const result = await duckdbOf(engine).rows<{ n: number }>(`select count(*) as n from test.items`)
    expect(result[0]!.n).toBe(50)
  })

  test('an incremental sync resumes from its last checkpoint without duplicates', async () => {
    const engine = await openEngine()
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 0, eventPages: 5, failEventsAfterPage: 3 })
    expect((await engine.sync(owner, 'test')).status).toBe('partial')

    const count = async () =>
      (
        await duckdbOf(engine).rows<{ n: number; distinct_ids: number }>(
          `select count(*) as n, count(distinct id) as distinct_ids from test.events`,
        )
      )[0]!
    expect(await count()).toEqual({ n: 30, distinct_ids: 30 })

    Object.assign(behaviour, { failEventsAfterPage: Infinity })
    const resumed = await engine.sync(owner, 'test')
    expect(resumed.status).toBe('succeeded')
    expect(resumed.records).toBe(recordsOnPages(3, 4))
    expect(await count()).toEqual({ n: 50, distinct_ids: 50 })
  })

  test('a refresh that fails after a sync is logged; the sync stays succeeded', async () => {
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ log })
    await addTestSource(engine)
    Object.assign(behaviour, {
      snapshotRows: 5,
      failSnapshotAfter: Infinity,
      snapshotDelayMs: 0,
      eventPages: 0,
    })
    engine.refresh = () => Promise.reject(new Error('model broke'))
    const events: string[] = []
    engine.on((event) => event.type === 'sync' && event.status !== 'running' && events.push(event.status))

    expect(await engine.sync(owner, 'test')).toMatchObject({ status: 'succeeded', records: 5 })
    expect(await lastRun(engine)).toEqual({ status: 'succeeded', error: null })
    expect(events).toEqual(['succeeded'])
    expect(lines).toContainEqual({ level: 'error', message: '[test] refresh after sync: model broke' })
  })

  async function leaveCutOffRun(engine: Engine, also: string[] = []) {
    await duckdbOf(engine).write((conn) =>
      conn.run(`insert into test.events (id, value) values (999, 'late')`),
    )
    metaOf(engine).syncRuns.startRun('cut-off', 'test', owner.subject.id)
    for (const sourceId of also) {
      metaOf(engine).syncRuns.startRun(`cut-off-${sourceId}`, sourceId, owner.subject.id)
    }
    const root = workspaceOf(engine).root
    await closeTestEngine(engine)
    return root
  }

  const dirty = { inMemory: false, allowInconsistentState: true } as const

  test('reopening after a cut-off run re-checks its source and rebuilds what reads it', async () => {
    const engine = await openEngine(dirty)
    await addTestSource(engine)
    await writeFile(
      join(workspaceOf(engine).root, 'models', 'event_count.sql'),
      'select count(*) as n from test.events',
    )
    Object.assign(behaviour, { snapshotRows: 0, eventPages: 1, failEventsAfterPage: Infinity })
    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    const before = await fingerprints(engine, 'test', 'events')
    expect(before.recorded).toBe(before.current)
    const sourceWithNoSchema = 'gone'
    const root = await leaveCutOffRun(engine, [sourceWithNoSchema])

    const { log, lines } = recordingLogger()
    const reopened = await openEngine({ root, log })
    const after = await fingerprints(reopened, 'test', 'events')
    expect(after.recorded).toBe(after.current)
    expect(after.recorded).not.toBe(before.recorded)
    const [count] = await duckdbOf(reopened).rows<{ n: number }>('select n::int as n from models.event_count')
    expect(count!.n).toBe(11)
    const rechecking = lines.filter((line) => line.message.includes('re-checking'))
    expect(rechecking).toEqual([
      { level: 'info', message: '[test] re-checking 2 tables and views after an interrupted sync' },
    ])
    expect(lines.filter((line) => line.level === 'warn')).toEqual([])
  })

  test('a cut-off run whose source file was deleted since still has its tables re-checked, as models may read them', async () => {
    const engine = await openEngine(dirty)
    await addTestSource(engine)
    await writeFile(
      join(workspaceOf(engine).root, 'models', 'event_count.sql'),
      'select count(*) as n from test.events',
    )
    Object.assign(behaviour, { snapshotRows: 0, eventPages: 1, failEventsAfterPage: Infinity })
    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    const root = await leaveCutOffRun(engine)
    await rm(join(root, 'sources', 'test.json'))

    const { log, lines } = recordingLogger()
    const reopened = await openEngine({ root, log })
    expect(lines.filter((line) => line.message.includes('re-checking'))).toEqual([
      { level: 'info', message: '[test] re-checking 2 tables and views after an interrupted sync' },
    ])
    const [count] = await duckdbOf(reopened).rows<{ n: number }>('select n::int as n from models.event_count')
    expect(count!.n).toBe(11)
  })

  test('a re-check that fails at open is logged, and the workspace still opens', async () => {
    const engine = await openEngine(dirty)
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 0, eventPages: 1, failEventsAfterPage: Infinity })
    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    await duckdbOf(engine).write(async (conn) => {
      await conn.run('create table test.scratch (id BIGINT)')
      await conn.run('create view test.broken as select * from test.scratch')
      await conn.run('drop table test.scratch')
    })
    const root = await leaveCutOffRun(engine)

    const { log, lines } = recordingLogger()
    const reopened = await openEngine({ ...dirty, root, log })
    const warning = lines.find((line) => line.level === 'warn')
    expect(warning?.message).toStartWith("[test] Couldn't re-check the tables of the sync cut off")
    expect((await reopened.sync(owner, 'test')).status).toBe('succeeded')
  })

  test('state survives an engine restart', async () => {
    const engine = await openEngine({ inMemory: false })
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 0, eventPages: 2, failEventsAfterPage: Infinity })
    await engine.sync(owner, 'test')
    const root = workspaceOf(engine).root
    await closeTestEngine(engine)

    const reopened = await openEngine({ root })
    Object.assign(behaviour, { eventPages: 3 })
    const outcome = await reopened.sync(owner, 'test')
    expect(outcome.records).toBe(recordsOnPages(2))
    expect(outcome.changedTables).toEqual(['test.events'])
  })
})

async function failItemsForRepairThenSyncOnSchedule(engine: Engine) {
  await addTestSource(engine)
  Object.assign(behaviour, {
    snapshotRows: 5,
    failSnapshotAfter: Infinity,
    eventPages: 1,
    itemsNeedRepair: true,
  })
  try {
    expect((await engine.sync(owner, 'test')).status).toBe('partial')
    const [failedIn] = await engine.syncHistory(owner, 'test', 1)
    expect((await engine['syncs'].sync('test', SCHEDULER)).status).toBe('succeeded')
    const [latest] = await engine.syncHistory(owner, 'test', 1)
    return { failedIn: failedIn!, latest: latest! }
  } finally {
    behaviour.itemsNeedRepair = false
  }
}

test('a stream that needs repair keeps Fix with agent while scheduled syncs leave it out', async () => {
  const engine = await openEngine()
  await failItemsForRepairThenSyncOnSchedule(engine)

  const status = (await engine.sourceStatuses(owner)).find((source) => source.id === 'test')
  expect(status?.lastRun?.streams?.map((stats) => stats.stream)).toEqual(['events'])
  expect(status?.state).toEqual({ kind: 'needs_you', tables: 1 })
  expect(status?.streamHealth.filter((stream) => stream.fixable)).toEqual([
    {
      stream: 'items',
      health: 'needs_you',
      error: expect.stringContaining('streams.items needs repair'),
      failure: 'repair',
      fixable: true,
    },
  ])
})

test('a repair request starts from the sync the stream failed in, not the latest', async () => {
  const engine = await openEngine()
  const { failedIn, latest } = await failItemsForRepairThenSyncOnSchedule(engine)

  const { message } = await engine.repairRequest(owner, 'test', 'items')
  expect(message).toContain(`Its sync ${failedIn.id}, started ${failedIn.startedAt}, failed in stream items`)
  expect(message).not.toContain(latest.id)
})

test("a sync's history keeps the most memory its connector's process used", async () => {
  const engine = await openTestEngine({ subprocess: true, blank: false })
  await engine.sync(owner, 'demo')
  const [run] = await engine.syncHistory(owner, 'demo', 1)
  const tensOfMegabytes = 10 * 1024 ** 2
  expect(run?.peakMemoryBytes).toBeGreaterThan(tensOfMegabytes)
  expect(run?.peakMemoryBytes).toBeLessThan(connectorLimits().memoryBytes)
})

describe('sync progress events', () => {
  test('are sent at most once per interval per source, ending on the latest before the outcome', async () => {
    const speedUp = 5
    const progressEveryMs = DEFAULT_RUN_LIMITS.progressEveryMs / speedUp
    const pages = 150
    const engine = await openEngine({ limits: { progressEveryMs } })
    await addTestSource(engine)
    const events: { at: number; status: string; message?: string }[] = []
    engine.on((event) => {
      if (event.type === 'sync') {
        events.push({ at: performance.now(), status: event.status, message: event.message })
      }
    })
    Object.assign(behaviour, {
      snapshotRows: pages,
      snapshotDelayMs: 1,
      failSnapshotAfter: Infinity,
      eventPages: 0,
    })
    const started = performance.now()
    try {
      expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    } finally {
      behaviour.snapshotDelayMs = 0
    }
    const elapsed = performance.now() - started

    const progress = events.filter((event) => event.status === 'running' && event.message !== 'Starting')
    expect(progress.length).toBeGreaterThanOrEqual(3)
    const atTheStart = 1
    const onePerWholeInterval = Math.floor(elapsed / progressEveryMs)
    const flushedByTheOutcome = 1
    expect(progress.length).toBeLessThanOrEqual(atTheStart + onePerWholeInterval + flushedByTheOutcome)
    const throttled = progress.slice(0, -flushedByTheOutcome)
    for (let i = 1; i < throttled.length; i++) {
      expect(throttled[i]!.at - throttled[i - 1]!.at).toBeGreaterThanOrEqual(progressEveryMs - 10)
    }
    expect(events.slice(-2).map((event) => [event.status, event.message])).toEqual([
      ['running', `items: ${pages} records, ${pages} pages`],
      ['succeeded', expect.stringContaining(`${pages} records read`)],
    ])
    // oxlint-disable-next-line etlo/no-sleep-in-tests -- a quiet period: a throttled count still pending would arrive in it
    await Bun.sleep(progressEveryMs + 50)
    expect(events.at(-1)!.status).toBe('succeeded')
  })
})

describe('an event listener that throws', () => {
  const throwsAt = (at: (event: EngineEvent) => boolean) => (event: EngineEvent) => {
    if (at(event)) throw new Error('a listener threw')
  }
  const isProgress = (event: EngineEvent) =>
    event.type === 'sync' && event.status === 'running' && event.message !== 'Starting'

  test('at the "running" event leaves the run recorded with its outcome, not running, and is logged by its type alone', async () => {
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ log })
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 3, failSnapshotAfter: Infinity, eventPages: 0 })
    engine.on(throwsAt((event) => event.type === 'sync' && event.message === 'Starting'))

    expect(await engine.sync(owner, 'test')).toMatchObject({ status: 'succeeded', records: 3 })
    expect(await lastRun(engine)).toEqual({ status: 'succeeded', error: null })
    expect(lines).toContainEqual({
      level: 'error',
      message:
        'A listener of the engine\'s events threw (Error) at a "sync" event; the other listeners still heard it.',
    })
    expect(
      lines.filter((line) => line.message.includes('a listener threw') || line.message.includes('Starting')),
    ).toEqual([])
  })

  test('the next listener still hears the event the first one threw on', async () => {
    const engine = await openEngine()
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 3, failSnapshotAfter: Infinity, eventPages: 0 })
    engine.on(throwsAt(() => true))
    const heard: string[] = []
    engine.on((event) => event.type === 'sync' && heard.push(event.status))

    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    expect(heard.at(0)).toBe('running')
    expect(heard.at(-1)).toBe('succeeded')
  })

  test('at a progress event the throttle held back for its timer to send raises nothing outside a caller', async () => {
    onCleanup(() => {
      pauseAt = undefined
    })
    const engine = await openEngine({ limits: { progressEveryMs: 50 } })
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 3, failSnapshotAfter: Infinity, eventPages: 0 })
    let progressHeard = 0
    engine.on((event) => {
      if (isProgress(event)) progressHeard++
    })
    const secondPageHeldBack = (event: EngineEvent) => isProgress(event) && progressHeard === 2
    engine.on(throwsAt(secondPageHeldBack))
    const paused = Promise.withResolvers<void>()
    pauseAt = { point: 'items:2', reached: paused.resolve }

    const run = engine.sync(owner, 'test')
    await paused.promise
    await until(
      () => progressHeard,
      (heard) => heard === 2,
    )
    expect(await engine.stopSync(owner, 'test')).toMatchObject({ status: 'stopped', records: 2 })
    expect((await run).status).toBe('stopped')
  })
})

describe('stopping a sync', () => {
  test('keeps the rows and checkpoint committed so far, and the next sync resumes', async () => {
    const engine = await openEngine()
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 0, eventPages: 5, failEventsAfterPage: Infinity })

    const stopped = await syncAndStopAt(engine, 'events:3')
    expect(stopped).toMatchObject({ status: 'stopped', records: recordsOnPages(0, 1, 2) })
    expect(stopped.error).toBeUndefined()
    expect(stopped.changedTables).toContain('test.events')
    expect(await lastRun(engine)).toEqual({ status: 'stopped', error: null })
    const source = (await engine.overview(owner)).sources.find((s) => s.id === 'test')
    expect(source).toMatchObject({
      syncing: false,
      progress: null,
      lastRun: { status: 'stopped', records: recordsOnPages(0, 1, 2) },
    })

    const count = async () =>
      (
        await duckdbOf(engine).rows<{ n: number; distinct_ids: number }>(
          `select count(*) as n, count(distinct id) as distinct_ids from test.events`,
        )
      )[0]!
    expect(await count()).toEqual({ n: 30, distinct_ids: 30 })
    expect(
      await duckdbOf(engine).rows(`select state from _sync.stream_state where stream = 'events'`),
    ).toEqual([{ state: '{"page":3}' }])

    const resumed = await engine.sync(owner, 'test')
    expect(resumed.status).toBe('succeeded')
    expect(resumed.records).toBe(recordsOnPages(3, 4))
    expect(await count()).toEqual({ n: 50, distinct_ids: 50 })
  })

  test('an overwrite stream keeps its previous table', async () => {
    const engine = await openEngine()
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 50, failSnapshotAfter: Infinity, eventPages: 0 })
    await engine.sync(owner, 'test')
    const before = (await engine.overview(owner)).sources.find((s) => s.id === 'test')!

    Object.assign(behaviour, { snapshotRows: 80 })
    const stopped = await syncAndStopAt(engine, 'items:30')
    expect(stopped).toMatchObject({ status: 'stopped', records: 30, changedTables: [] })

    expect(await duckdbOf(engine).rows(`select count(*)::int as n from test.items`)).toEqual([{ n: 50 }])
    expect(
      await duckdbOf(engine).rows(`select table_name from duckdb_tables() where schema_name = '_sync_stage'`),
    ).toEqual([])
    const after = (await engine.overview(owner)).sources.find((s) => s.id === 'test')!
    expect(after.lastRun?.status).toBe('stopped')
    expect(after.syncedAt).toBe(before.syncedAt)
    expect(after.tables).toEqual(before.tables)
  })

  test('records the stream it was on as stopped and the streams after it as unread', async () => {
    const engine = await openEngine()
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 5, failSnapshotAfter: Infinity, eventPages: 2 })

    await syncAndStopAt(engine, 'items:2')

    const [run] = metaOf(engine).syncRuns.finishedRuns('test', 1)
    expect(run?.streams).toEqual([
      { stream: 'items', status: 'stopped', records: 2, pages: 2, seconds: expect.any(Number) },
      { stream: 'events', status: 'unread', records: 0, pages: 0, seconds: 0 },
    ])
  })

  test('with nothing running is a no-op', async () => {
    const engine = await openEngine()
    await addTestSource(engine)
    Object.assign(behaviour, {
      snapshotRows: 5,
      failSnapshotAfter: Infinity,
      eventPages: 1,
      failEventsAfterPage: Infinity,
    })
    expect(await engine.stopSync(owner, 'test')).toBeNull()
    expect(await engine.stopSync(owner, 'nonexistent')).toBeNull()

    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    expect(await engine.stopSync(owner, 'test')).toBeNull()
    expect(await lastRun(engine)).toEqual({ status: 'succeeded', error: null })
  })

  test('startSync returns at once and does not start a second run', async () => {
    const engine = await openEngine()
    await addTestSource(engine)
    Object.assign(behaviour, { snapshotRows: 0, eventPages: 2, failEventsAfterPage: Infinity })
    const reached = Promise.withResolvers<void>()
    pauseAt = { point: 'events:1', reached: reached.resolve }
    try {
      expect(await engine.startSync(owner, 'test')).toEqual({ started: true })
      await reached.promise
      expect(await engine.startSync(owner, 'test')).toEqual({ started: false })
      expect(engine.syncProgress('test')).toMatchObject({
        stream: 'events',
        streamsDone: 1,
        streamsTotal: 2,
        records: 10,
      })
    } finally {
      pauseAt = undefined
    }
    await expect(engine.startSync(owner, 'nonexistent')).rejects.toThrow('Unknown source')
    expect((await engine.stopSync(owner, 'test'))?.status).toBe('stopped')
  })

  test('the API starts and stops a sync', async () => {
    const engine = await openEngine()
    await addTestSource(engine)
    const server = serveTestEngine(engine)
    const post = (path: string) =>
      fetch(`http://127.0.0.1:${server.port}/api/sources/${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer t' },
      })
    Object.assign(behaviour, { snapshotRows: 0, eventPages: 2, failEventsAfterPage: Infinity })
    const reached = Promise.withResolvers<void>()
    pauseAt = { point: 'events:1', reached: reached.resolve }
    try {
      const started = await post('test/sync')
      expect([started.status, await started.json()]).toEqual([202, { started: true }])
      await reached.promise
    } finally {
      pauseAt = undefined
    }
    const stop = await post('test/stop')
    expect([stop.status, await stop.json()]).toEqual([202, { stopping: true }])
    await until(
      () => engine.isSyncing(owner, 'test'),
      (syncing) => !syncing,
    )
    expect(await lastRun(engine)).toEqual({ status: 'stopped', error: null })

    expect(await (await post('test/stop')).json()).toEqual({ stopping: false })
    expect((await post('nonexistent/sync')).status).toBe(400)
  })
})
