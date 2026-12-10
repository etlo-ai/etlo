import { afterEach, describe, expect, test } from 'bun:test'
import { defineConnector, type ReadMessage, type ReadRequest, type StreamSchema } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import { cleanup, duckdbOf, openTestEngine, testStreamSync } from '../testing/harness.ts'
import type { Destination } from './destination.ts'
import { DuckDBDestination } from './duckdb-destination.ts'

afterEach(cleanup)

const stream = (overrides: Partial<StreamSchema> = {}): StreamSchema => ({
  name: 'events',
  primaryKey: ['id'],
  syncMode: 'incremental',
  columns: { id: 'BIGINT', value: 'VARCHAR' },
  ...overrides,
})

const connectorFor = (read: (state: unknown) => AsyncIterable<ReadMessage>) =>
  defineConnector({
    id: 'test',
    name: 'Test',
    version: '0.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [],
    read: (_ctx, { state }) => read(state),
  })

const ids = async (engine: Engine) =>
  (await duckdbOf(engine).rows<{ id: number }>(`select id::int as id from test.events order by id`)).map(
    (r) => r.id,
  )

function nonClearingDestination(engine: Engine): Destination {
  const duckdb = new DuckDBDestination(duckdbOf(engine))
  const saved = new Map<string, unknown>()
  const key = (ns: string, name: string) => `${ns}.${name}`
  return {
    close: () => duckdb.close(),
    commitSource: (namespace, writers, checkpoint) => duckdb.commitSource(namespace, writers, checkpoint),
    state: {
      ...duckdb.state,
      get: async (ns, name) => saved.get(key(ns, name)),
      put: async (ns, name, state) => {
        saved.set(key(ns, name), state)
      },
      clear: async (ns, name) => {
        saved.delete(key(ns, name))
      },
    },
    async openStream(layout, options) {
      const writer = await duckdb.openStream(layout, options)
      const commit = writer.commit.bind(writer)
      writer.commit = async (state) => {
        if (options.mode === 'overwrite' && state !== undefined) {
          saved.set(key(options.namespace, layout.table.name), state)
          return
        }
        await commit(state)
      }
      return writer
    },
  }
}

describe('resumable checkpoints in overwrite mode', () => {
  test('hands back an arbitrary opaque resumable checkpoint on resume and clears it on clean completion', async () => {
    const engine = await openTestEngine()
    const destination = nonClearingDestination(engine)
    const seenStates: unknown[] = []
    const opaqueState = { token: 'opaque-42', nested: ['a', 'b'], attempt: 1 }
    let run = 0
    const connector = connectorFor(async function* (state) {
      seenStates.push(state)
      run++
      if (run === 1) {
        yield { type: 'checkpoint', state: opaqueState, resumable: true }
        throw new Error('transient disconnect')
      }
      yield { type: 'records', records: [{ id: run, value: `run-${run}` }] }
    })

    const entry = { stream: stream({ primaryKey: [] }), mode: 'overwrite' } as const
    await expect(testStreamSync(engine, entry, { connector, destination }).sync()).rejects.toThrow(
      'transient disconnect',
    )
    await testStreamSync(engine, entry, { connector, destination }).sync()
    await testStreamSync(engine, entry, { connector, destination }).sync()

    expect(seenStates).toEqual([undefined, opaqueState, undefined])
    expect(await ids(engine)).toEqual([3])
  })

  test('clears an overwrite resumable checkpoint immediately on a non-resumable checkpoint before terminal failure', async () => {
    const engine = await openTestEngine()
    const seenStates: unknown[] = []
    let run = 0
    const connector = connectorFor(async function* (state) {
      seenStates.push(state)
      run++
      if (run === 1) {
        yield { type: 'checkpoint', state: { job: 'j-fail' }, resumable: true }
        throw new Error('transient disconnect')
      }
      if (run === 2) {
        yield { type: 'checkpoint', state: { cleared: true } }
        throw new Error('terminal export failure')
      }
      yield { type: 'records', records: [{ id: 1, value: 'fresh' }] }
    })

    const entry = { stream: stream({ primaryKey: [] }), mode: 'overwrite' } as const
    await expect(testStreamSync(engine, entry, { connector }).sync()).rejects.toThrow('transient disconnect')
    await expect(testStreamSync(engine, entry, { connector }).sync()).rejects.toThrow(
      'terminal export failure',
    )
    await testStreamSync(engine, entry, { connector }).sync()

    expect(seenStates).toEqual([undefined, { job: 'j-fail' }, undefined])
    expect(await ids(engine)).toEqual([1])
  })

  test('ignores stale unwrapped merge cursors and pre-upgrade pendingJob shapes during overwrite reads', async () => {
    const engine = await openTestEngine()
    const destination = new DuckDBDestination(duckdbOf(engine))
    const entry = { stream: stream({ primaryKey: [] }), mode: 'overwrite' } as const

    const seed = connectorFor(async function* () {
      yield { type: 'records', records: [{ id: 1, value: 'initial' }] }
    })
    await testStreamSync(engine, entry, { connector: seed, destination }).sync()

    for (const stale of [
      { cursor: '2026-01-01T00:00:00Z' },
      { partitions: { '{}': { cursor: '2026-01-01T00:00:00Z', pendingJob: { id: 'stale-merge-job' } } } },
    ]) {
      await destination.state.put('test', 'events', stale)
      const seenStates: unknown[] = []
      const connector = connectorFor(async function* (state) {
        seenStates.push(state)
        yield { type: 'records', records: [{ id: 2, value: 'fresh' }] }
      })
      await testStreamSync(engine, entry, { connector, destination }).sync()
      expect(seenStates).toEqual([undefined])
    }
  })

  test('ignores an overwrite resume envelope when read in merge mode', async () => {
    const engine = await openTestEngine()
    const destination = nonClearingDestination(engine)
    const overwrite = { stream: stream({ primaryKey: [] }), mode: 'overwrite' } as const
    const merge = { stream: stream(), mode: 'merge' } as const

    const interrupted = connectorFor(async function* () {
      yield { type: 'checkpoint', state: { job: 'overwrite-only' }, resumable: true }
      throw new Error('stopped')
    })
    await expect(
      testStreamSync(engine, overwrite, { connector: interrupted, destination }).sync(),
    ).rejects.toThrow('stopped')

    const seenStates: unknown[] = []
    const reader = connectorFor(async function* (state) {
      seenStates.push(state)
      yield { type: 'records', records: [{ id: 1, value: 'merged' }] }
    })
    await testStreamSync(engine, merge, { connector: reader, destination }).sync()
    expect(seenStates).toEqual([undefined])
  })
})

async function savedState(engine: Engine) {
  const [saved] = await duckdbOf(engine).rows<{ state: string }>(`select state from _sync.stream_state`)
  return saved ? JSON.parse(saved.state) : undefined
}

describe('resumable checkpoints in merge and append modes', () => {
  for (const mode of ['merge', 'append'] as const) {
    test(`commits a resumable checkpoint immediately in ${mode} mode even when prior records are buffered below threshold`, async () => {
      const engine = await openTestEngine()
      let stateBeforeResumable: unknown
      let stateWhilePolling: unknown
      let rowsWhilePolling: number[] = []
      const connector = connectorFor(async function* () {
        yield {
          type: 'records',
          records: [
            { id: 1, value: 'p1-a' },
            { id: 2, value: 'p1-b' },
          ],
        }
        yield { type: 'checkpoint', state: { p1: 'done' } }
        stateBeforeResumable = await savedState(engine)
        yield {
          type: 'checkpoint',
          state: { p1: 'done', p2: { job: 'job-2' } },
          resumable: true,
        }
        stateWhilePolling = await savedState(engine)
        rowsWhilePolling = await ids(engine)
        yield { type: 'records', records: [{ id: 3, value: 'p2-a' }] }
        yield { type: 'checkpoint', state: { p1: 'done', p2: 'done' } }
      })

      const sync = testStreamSync(
        engine,
        { stream: stream({ primaryKey: mode === 'merge' ? ['id'] : [] }), mode },
        { connector, tuning: { commit: { bytes: 64 * 1024 * 1024, intervalMs: 600_000 } } },
      )
      await sync.sync()

      expect(stateBeforeResumable).toBeUndefined()
      expect(stateWhilePolling).toEqual({ p1: 'done', p2: { job: 'job-2' } })
      expect(rowsWhilePolling).toEqual([1, 2])
      expect(await ids(engine)).toEqual([1, 2, 3])
      expect(await savedState(engine)).toEqual({ p1: 'done', p2: 'done' })
    })
  }

  test('does not publish or overwrite saved state mid-read when a resumable checkpoint arrives during a rebuild', async () => {
    const engine = await openTestEngine()
    const seed = connectorFor(async function* () {
      yield { type: 'records', records: [{ id: 1, value: 'old' }] }
      yield { type: 'checkpoint', state: { version: 'old-append' } }
    })
    await testStreamSync(
      engine,
      { stream: stream({ primaryKey: [] }), mode: 'append' },
      { connector: seed },
    ).sync()

    let stateDuringRebuild: unknown
    const announced: string[][] = []
    const rebuilder = connectorFor(async function* () {
      yield { type: 'records', records: [{ id: 2, value: 'new' }] }
      yield { type: 'checkpoint', state: { job: 'rebuild-job' }, resumable: true }
      stateDuringRebuild = await savedState(engine)
      throw new Error('aborted during rebuild')
    })

    await expect(
      testStreamSync(
        engine,
        { stream: stream(), mode: 'merge' },
        { connector: rebuilder, commitLanded: (tables) => announced.push(tables) },
      ).sync(),
    ).rejects.toThrow('aborted during rebuild')

    expect(stateDuringRebuild).toEqual({ version: 'old-append' })
    expect(announced).toEqual([])
    expect(await savedState(engine)).toEqual({ version: 'old-append' })
    expect(await ids(engine)).toEqual([1])
  })
})

describe('StreamSync ReadRequest overwrite intent', () => {
  test('sets overwrite: true for overwrite mode and omits overwrite for merge and append modes', async () => {
    const engine = await openTestEngine()
    const seen: { mode: string; hasOverwrite: boolean; overwrite: true | undefined }[] = []

    for (const mode of ['overwrite', 'merge', 'append'] as const) {
      let captured: ReadRequest | undefined
      const connector = defineConnector({
        id: 'test',
        name: 'Test',
        version: '0.0.0',
        description: 'test',
        hosts: [],
        configFields: [],
        discover: async () => [],
        async *read(_ctx, request) {
          captured = request
          yield { type: 'records', records: [{ id: 1, value: mode }] }
        },
      })
      const entry = {
        stream: stream({ name: `events_${mode}`, primaryKey: mode === 'merge' ? ['id'] : [] }),
        mode,
      } as const
      await testStreamSync(engine, entry, { connector }).sync()
      seen.push({
        mode,
        hasOverwrite: Object.hasOwn(captured!, 'overwrite'),
        overwrite: captured!.overwrite,
      })
    }

    expect(seen).toEqual([
      { mode: 'overwrite', hasOverwrite: true, overwrite: true },
      { mode: 'merge', hasOverwrite: false, overwrite: undefined },
      { mode: 'append', hasOverwrite: false, overwrite: undefined },
    ])
  })
})
