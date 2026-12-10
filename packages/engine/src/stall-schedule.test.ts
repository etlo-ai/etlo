import { afterEach, describe, expect, test } from 'bun:test'
import type { EngineEvent } from './shared/types.ts'
import {
  behaviour,
  forgetRuns,
  open,
  slowConnector,
  slowSource,
  source,
  STALLED,
  stallStreak,
  streamRecord,
} from './stall-fixtures.ts'
import { cleanup, owner } from './testing/harness.ts'

afterEach(cleanup)

describe('the stall watchdog', () => {
  test('stalls inside a stream never pause the schedule', async () => {
    const engine = await open({ schedule: true })
    Object.assign(behaviour, { pages: 2, hangAt: 0 })
    for (let i = 0; i < 3; i++) expect((await engine.sync(owner, 'slow')).status).toBe('failed')
    expect(await source(engine)).toMatchObject({ schedulePaused: false })
    expect(await stallStreak(engine)).toBe(0)
    expect(await streamRecord(engine, 'events')).toMatchObject({ failuresInRow: 3 })
  })

  test('pauses the schedule after three runs in a row stall outside any stream; a manual sync resumes it', async () => {
    const engine = await open({ schedule: true })
    const schedule: EngineEvent[] = []
    engine.on((event) => event.type === 'schedule' && schedule.push(event))
    behaviour.hangInDiscover = true
    for (let i = 0; i < 3; i++) expect((await engine.sync(owner, 'slow')).status).toBe('stalled')
    const paused = await source(engine)
    expect(Object.keys(paused)).not.toContain('nextSyncAt')
    expect(paused).toEqual({
      ...slowSource,
      schedule: { everyMinutes: 60 },
      syncing: false,
      progress: null,
      lastRun: {
        id: expect.any(String),
        status: 'stalled',
        error: null,
        records: 0,
        startedBy: owner.subject.id,
        startedAt: expect.any(String),
        finishedAt: expect.any(String),
        note: STALLED,
        syncedWith: slowConnector,
      },
      syncedAt: null,
      schedulePaused: true,
      syncedWith: null,
      tables: [],
      streamHealth: [],
      state: { kind: 'paused' },
    })
    expect(schedule).toEqual([
      {
        type: 'schedule',
        sourceId: 'slow',
        paused: true,
        message: expect.stringContaining('3 stalled syncs'),
      },
    ])

    await forgetRuns(engine)
    await engine['syncs'].scheduleTick()
    expect(engine.isSyncing(owner, 'slow')).toBe(false)

    Object.assign(behaviour, { hangInDiscover: false, pages: 2 })
    expect(await engine.startSync(owner, 'slow')).toEqual({ started: true })
    expect(await source(engine)).toMatchObject({ schedulePaused: false })
    expect(await stallStreak(engine)).toBe(0)
    expect((await source(engine)).nextSyncAt).toBeDefined()
    expect(schedule.at(-1)).toEqual({
      type: 'schedule',
      sourceId: 'slow',
      paused: false,
      message: 'Schedule resumed',
    })
    expect((await engine.sync(owner, 'slow')).status).toBe('succeeded')

    await forgetRuns(engine)
    await engine['syncs'].scheduleTick()
    expect(engine.isSyncing(owner, 'slow')).toBe(true)
    expect((await engine.sync(owner, 'slow')).status).toBe('succeeded')
  })
})
