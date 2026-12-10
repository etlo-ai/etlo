import type { Connector, ReadMessage } from '@etlo/connector-sdk'
import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../engine.ts'
import { cleanup, duckdbOf, inProcess, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { oneRowConnector } from '../testing/sync-reset.ts'
import { nextSyncDue } from './schedule.ts'

afterEach(cleanup)

const EVERY_MS = 15 * 60_000

const demoSource = {
  id: 'demo',
  name: 'Demo CRM',
  connector: 'demo',
  config: {},
  deletes: 'remove' as const,
  schedule: { everyMinutes: 15 },
  connectorName: 'Demo CRM',
  connectorOrigin: 'builtin' as const,
}

const demo = async (engine: Engine) => (await engine.sourceStatuses(owner)).find((s) => s.id === 'demo')!

describe('nextSyncDue', () => {
  test('is the latest start plus the interval, at once for a source that never ran', () => {
    const schedule = { everyMinutes: 15 }
    const lastStartedAt = '2026-10-24T09:00:00.000Z'
    expect(nextSyncDue({ schedule, lastStartedAt, paused: false })).toBe(
      Date.parse('2026-10-24T09:15:00.000Z'),
    )
    expect(nextSyncDue({ schedule, lastStartedAt: undefined, paused: false })).toBe(0)
  })

  test('is absent without a schedule or while it is paused', () => {
    expect(nextSyncDue({ schedule: undefined, lastStartedAt: undefined, paused: false })).toBeUndefined()
    expect(
      nextSyncDue({ schedule: { everyMinutes: 15 }, lastStartedAt: undefined, paused: true }),
    ).toBeUndefined()
  })
})

describe('the next scheduled sync', () => {
  test('reads as now before the first sync, then as the last start plus the interval', async () => {
    const engine = await openTestEngine({ subprocess: true, blank: false })
    const before = Date.now()
    const neverSynced = await demo(engine)
    const due = Date.parse(neverSynced.nextSyncAt!)
    expect(due).toBeGreaterThanOrEqual(before)
    expect(due).toBeLessThanOrEqual(Date.now())
    expect(neverSynced).toEqual({
      ...demoSource,
      syncing: false,
      progress: null,
      lastRun: null,
      syncedAt: null,
      schedulePaused: false,
      nextSyncAt: expect.any(String),
      syncedWith: null,
      tables: [],
      streamHealth: [],
      state: { kind: 'never_synced' },
    })

    expect((await engine.sync(owner, 'demo')).status).toBe('succeeded')
    const synced = await demo(engine)
    expect(synced.lastRun).not.toBeNull()
    expect(Date.parse(synced.nextSyncAt!)).toBe(Date.parse(synced.lastRun!.startedAt) + EVERY_MS)
    expect(synced).toEqual({
      ...demoSource,
      syncing: false,
      progress: null,
      lastRun: {
        id: expect.any(String),
        status: 'succeeded',
        error: null,
        records: expect.any(Number),
        startedBy: owner.subject.id,
        startedAt: expect.any(String),
        finishedAt: expect.any(String),
        notes: expect.any(Array),
        streams: ['owner', 'company', 'deal'].map((stream) => ({
          stream,
          status: 'succeeded',
          records: expect.any(Number),
          pages: expect.any(Number),
          seconds: expect.any(Number),
        })),
        syncedWith: { connector: 'demo', version: '0.1.0' },
        peakMemoryBytes: expect.any(Number),
      },
      syncedAt: synced.lastRun!.finishedAt,
      schedulePaused: false,
      nextSyncAt: expect.any(String),
      syncedWith: { connector: 'demo', version: '0.1.0' },
      tables: ['company', 'deal', 'owner'].map((table) => ({
        name: `demo.${table}`,
        revision: 1,
        rows: expect.any(Number),
        changedAt: expect.any(String),
        stream: table,
        updatedAt: synced.lastRun!.finishedAt,
      })),
      streamHealth: ['owner', 'company', 'deal'].map((stream) => ({
        stream,
        health: 'fresh',
        fixable: false,
      })),
      state: { kind: 'synced', at: synced.lastRun!.finishedAt, warned: false },
    })

    const { sources } = await engine.dashboard(owner, 'sales')
    expect(sources.find((s) => s.id === 'demo')?.nextSyncAt).toBe(synced.nextSyncAt)
  })

  test('is what the scheduler goes by: not due yet, it leaves the source alone', async () => {
    const engine = await openTestEngine(inProcess([oneRowConnector('fast')]))
    await workspaceOf(engine).saveSource({
      id: 'fast',
      name: 'Fast',
      connector: 'fast',
      config: {},
      schedule: { everyMinutes: 60 },
    })
    await engine['syncs'].scheduleTick()
    expect(engine.isSyncing(owner, 'fast')).toBe(true)
    expect((await engine.sync(owner, 'fast')).status).toBe('succeeded')

    await engine['syncs'].scheduleTick()
    expect(engine.isSyncing(owner, 'fast')).toBe(false)
  })

  test('is absent for a source that only syncs by hand', async () => {
    const engine = await openTestEngine()
    await workspaceOf(engine).saveSource({ id: 'manual', name: 'Manual', connector: 'demo', config: {} })
    const manual = (await engine.sourceStatuses(owner)).find((s) => s.id === 'manual')
    expect(manual).toBeDefined()
    expect(manual!.nextSyncAt).toBeUndefined()
  })

  test('Engine.open({ clock }) deterministically controls tick scheduling, snapshotEveryDays, and persisted state timestamps', async () => {
    let nowMs = Date.parse('2026-03-01T00:00:00.000Z')
    const clock = () => new Date(nowMs)
    const observedStates: unknown[] = []
    const connector: Connector = {
      id: 'virtual_clock_conn',
      name: 'Virtual Clock',
      version: '1.0.0',
      description: 'Clock test connector',
      hosts: [],
      configFields: [],
      async discover() {
        return [
          {
            name: 'ticks',
            primaryKey: ['id'],
            columns: { id: 'BIGINT', updated_at: 'TIMESTAMP' },
            syncMode: 'incremental',
            cursorField: 'updated_at',
            snapshotEveryDays: 7,
          },
        ]
      },
      async *read(_ctx, request): AsyncIterable<ReadMessage> {
        observedStates.push(request.state)
        yield { type: 'records', records: [{ id: 1, updated_at: '2026-03-01T00:00:00.000Z' }] }
        yield { type: 'checkpoint', state: { cursor: '2026-03-01T00:00:00.000Z' } }
      },
    }

    const engine = await openTestEngine({ ...inProcess([connector]), clock })
    await workspaceOf(engine).saveSource({
      id: 'clk',
      name: 'Clock Source',
      connector: 'virtual_clock_conn',
      config: {},
      schedule: { everyMinutes: 15 },
      streams: { ticks: { mode: 'merge', deletes: 'mark' } },
    })

    expect((await engine.sync(owner, 'clk')).status).toBe('succeeded')
    expect(observedStates).toEqual([undefined])

    const [stateRow] = await duckdbOf(engine).rows<{ ms: number }>(
      `select epoch_ms(updated_at)::double as ms from _sync.stream_state where source_id = 'clk' and stream = 'ticks'`,
    )
    expect(stateRow?.ms).toBe(nowMs)

    nowMs += 10 * 60_000
    expect((await engine.tick(owner)).started).toEqual([])

    nowMs += 5 * 60_000
    expect((await engine.tick(owner)).started).toEqual(['clk'])
    expect((await engine.sync(owner, 'clk')).status).toBe('succeeded')
    expect(observedStates[1]).toEqual({ cursor: '2026-03-01T00:00:00.000Z' })

    nowMs += 8 * 86_400_000
    expect((await engine.sync(owner, 'clk')).status).toBe('succeeded')
    expect(observedStates[2]).toBeUndefined()
  })
})
