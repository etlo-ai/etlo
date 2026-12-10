import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { EngineEvent } from './shared/types.ts'
import {
  behaviour,
  hangReached,
  launcherOfTheLastOpen,
  limits,
  open,
  rows,
  serveApi,
  SessionsSeen,
  slowConnector,
  slowSource,
  source,
  STALLED,
  stallStreak,
  streamRecord,
  stuckParentConnector,
} from './stall-fixtures.ts'
import { cleanup, onCleanup, openTestEngine, owner, recordingLogger, workspaceOf } from './testing/harness.ts'

afterEach(cleanup)

describe('the stall watchdog', () => {
  test('fails a hung stream and keeps what it committed', async () => {
    onCleanup(() => setSystemTime())
    const firstAt = Date.now()
    setSystemTime(firstAt)
    const { log, lines } = recordingLogger()
    const engine = await open({ log })
    behaviour.pages = 2
    expect((await engine.sync(owner, 'slow')).status).toBe('succeeded')
    const before = await source(engine)
    const events: EngineEvent[] = []
    engine.on((event) => events.push(event))

    Object.assign(behaviour, { pages: 5, hangAt: 3 })
    const startedAt = firstAt + 1000
    setSystemTime(startedAt)
    const syncing = engine.sync(owner, 'slow')
    await hangReached.promise
    setSystemTime(startedAt + limits.stallAfterMs - 1)
    // oxlint-disable-next-line etlo/no-sleep-in-tests -- the watchdog's checks, due before it ends, find no stall a ms short of the window
    await Bun.sleep(limits.checkEveryMs * 5)
    expect(engine.syncProgress('slow')).toMatchObject({ stream: 'events', records: 10 })
    setSystemTime(startedAt + limits.stallAfterMs)
    const windowPassed = performance.now()
    const outcome = await syncing
    expect(outcome).toMatchObject({
      status: 'failed',
      error: `events failed: ${STALLED}`,
      records: 10,
      changedTables: ['slow.events'],
    })
    expect(performance.now() - windowPassed).toBeLessThan(1000)

    expect(await rows(engine, `select count(*)::int as n from slow.events`)).toEqual([{ n: 30 }])
    expect(await rows(engine, `select state from _sync.stream_state`)).toEqual([{ state: '{"page":3}' }])
    const after = await source(engine)
    expect(after).toEqual({
      ...slowSource,
      syncing: false,
      progress: null,
      lastRun: {
        id: expect.any(String),
        status: 'failed',
        error: `events failed: ${STALLED}`,
        records: 10,
        startedBy: owner.subject.id,
        startedAt: expect.any(String),
        finishedAt: expect.any(String),
        streams: [
          {
            stream: 'events',
            status: 'failed',
            error: STALLED,
            records: 10,
            pages: 1,
            seconds: expect.any(Number),
          },
        ],
        syncedWith: slowConnector,
      },
      syncedAt: before.syncedAt,
      schedulePaused: false,
      syncedWith: slowConnector,
      tables: [
        {
          name: 'slow.events',
          revision: 2,
          rows: 30,
          changedAt: expect.any(String),
          stream: 'events',
          updatedAt: before.syncedAt,
        },
      ],
      streamHealth: [
        {
          stream: 'events',
          health: 'behind',
          error: `no progress for ${limits.stallAfterMs} ms`,
          fixable: false,
        },
      ],
      state: { kind: 'failed' },
    })
    expect(events.filter((e) => e.type === 'sync').map((e) => [e.status, e.message])).toContainEqual([
      'failed',
      `events failed: ${STALLED}`,
    ])
    expect(lines.find((line) => line.message.startsWith('[slow] sync failed:'))).toBeDefined()
    expect(await streamRecord(engine, 'events')).toMatchObject({ failuresInRow: 1, lastError: STALLED })

    behaviour.hangAt = Infinity
    expect(await engine.sync(owner, 'slow')).toMatchObject({ status: 'succeeded', records: 20 })
    expect(await streamRecord(engine, 'events')).toMatchObject({ failuresInRow: 0, lastError: null })
  })

  test('reads the streams after a stalled one in a fresh connector session, and the run ends partial', async () => {
    const engine = await open()
    Object.assign(behaviour, { pages: 2, hangAt: 0, later: true })
    const outcome = await engine.sync(owner, 'slow')
    expect(outcome).toMatchObject({ status: 'partial', error: `events failed: ${STALLED}`, records: 3 })
    expect((await source(engine)).lastRun?.streams).toEqual([
      {
        stream: 'events',
        status: 'failed',
        error: STALLED,
        records: 0,
        pages: 0,
        seconds: expect.any(Number),
      },
      { stream: 'later', status: 'succeeded', records: 3, pages: 1, seconds: expect.any(Number) },
    ])
    expect(launcherOfTheLastOpen.sessions).toEqual([{ closed: true }, { closed: true }])
    expect(await rows(engine, `select count(*)::int as n from slow.later`)).toEqual([{ n: 3 }])
    expect(await streamRecord(engine, 'events')).toMatchObject({ failuresInRow: 1, lastError: STALLED })
    expect((await streamRecord(engine, 'later'))?.lastSucceededAt).toEqual(expect.any(String))
  })

  test("skips a stalled parent's child in the fresh session without asking for the parent again", async () => {
    let parentRequests = 0
    const api = serveApi((request) => {
      if (new URL(request.url).pathname !== '/stuck') return Response.json([])
      parentRequests++
      return new Promise<Response>(() => {})
    })
    const stuck = stuckParentConnector(new URL(api).origin)
    const launcher = new SessionsSeen([stuck])
    const engine = await openTestEngine({
      connectors: [stuck],
      launcher,
      allowPrivateNetwork: true,
      limits,
    })
    await workspaceOf(engine).saveSource({ id: 'stuck', name: 'Stuck', connector: 'stuck', config: {} })

    const started = performance.now()
    const outcome = await engine.sync(owner, 'stuck')
    expect(outcome).toMatchObject({
      status: 'failed',
      error: `stuck failed: ${STALLED}; stuck_child skipped (its parent stuck failed)`,
    })
    expect(performance.now() - started).toBeLessThan(1000)
    expect(parentRequests).toBe(1)
    const lastRun = (await engine.sourceStatuses(owner)).find((s) => s.id === 'stuck')?.lastRun
    expect(lastRun?.streams).toEqual([
      {
        stream: 'stuck',
        status: 'failed',
        error: STALLED,
        records: 0,
        pages: 0,
        seconds: expect.any(Number),
      },
      {
        stream: 'stuck_child',
        status: 'skipped',
        error: `streams.stuck_child: couldn't read its parent stream "stuck": ${STALLED}`,
        parent: 'stuck',
        records: 0,
        pages: 0,
        seconds: expect.any(Number),
      },
    ])
    expect(launcher.sessions).toEqual([{ closed: true }, { closed: true }])
  })

  test('stops a run that stalls outside any stream as stalled', async () => {
    const engine = await open()
    const events: EngineEvent[] = []
    engine.on((event) => events.push(event))
    behaviour.hangInDiscover = true
    const started = performance.now()
    const outcome = await engine.sync(owner, 'slow')
    expect(outcome).toMatchObject({ status: 'stalled', records: 0 })
    expect(outcome.error).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(limits.stallAfterMs + 1000)
    expect(await source(engine)).toMatchObject({
      lastRun: { status: 'stalled', error: null, note: STALLED },
      state: { kind: 'stalled' },
    })
    expect(await stallStreak(engine)).toBe(1)
    expect(events.filter((e) => e.type === 'sync').map((e) => [e.status, e.message])).toContainEqual([
      'stalled',
      `Stalled: ${STALLED}. Stopped after 0 records read, no changes`,
    ])
  })

  test('ends a request the connector made without passing the signal', async () => {
    const engine = await open()
    behaviour.rawFetchUrl = serveApi(() => new Promise<Response>(() => {}))
    expect(await engine.sync(owner, 'slow')).toMatchObject({
      status: 'failed',
      error: `events failed: ${STALLED}`,
    })
  })
})
