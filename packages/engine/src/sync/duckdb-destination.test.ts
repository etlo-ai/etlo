import { afterEach, describe, expect, test } from 'bun:test'
import { defineConnector, normalizeStream, type LandedNames, type StreamSchema } from '@etlo/connector-sdk'
import type { WriteMode } from '../shared/types.ts'
import type { Engine } from '../engine.ts'
import { DuckDBDestination } from './duckdb-destination.ts'
import { keysPerBucketForMemory } from './duckdb-landing.ts'
import {
  checkpoint,
  contents,
  feed,
  lastRun,
  openWith,
  P0,
  P1,
  P2,
  P3,
  revision,
  stageTables,
  syncAndStop,
} from './duckdb-destination-fixtures.ts'
import {
  cleanup,
  duckdbOf,
  fingerprints,
  inProcess,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

interface CutCase {
  mode: WriteMode
  how: 'throw' | 'hang'
  afterCut: string[]
  afterResume: string[]
}

const latest = ['1:a3', '2:b2', '3:c', '4:d', '5:e', '6:f']
const everyRecord = ['1:a', '1:a3', '2:b', '2:b2', '3:c', '4:d', '5:e', '6:f']

const cutCases: CutCase[] = [
  { mode: 'overwrite', how: 'throw', afterCut: ['1:a', '2:b'], afterResume: latest },
  { mode: 'merge', how: 'throw', afterCut: ['1:a', '2:b2', '3:c'], afterResume: latest },
  { mode: 'append', how: 'throw', afterCut: ['1:a', '2:b', '2:b2', '3:c'], afterResume: everyRecord },
  {
    mode: 'append_history',
    how: 'throw',
    afterCut: ['1:a', '2:b', '2:b2', '3:c'],
    afterResume: everyRecord,
  },
  { mode: 'append', how: 'hang', afterCut: ['1:a', '2:b', '2:b2', '3:c'], afterResume: everyRecord },
  {
    mode: 'append_history',
    how: 'hang',
    afterCut: ['1:a', '2:b', '2:b2', '3:c'],
    afterResume: everyRecord,
  },
]

describe('a read cut off partway', () => {
  test.each(cutCases)(
    '$mode, source $how: keeps what committed, records the run, and the next sync completes the table',
    async ({ mode, how, afterCut, afterResume }) => {
      const engine = await openWith(mode)
      feed.pages = [P0]
      expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
      const before = await revision(engine)

      feed.pages = [P0, P1, P2, P3]
      feed.cut = { page: 2, after: 1, how }
      const run = how === 'throw' ? engine.sync(owner, 'test') : syncAndStop(engine)
      const outcome = await run

      const expected = how === 'throw' ? 'failed' : 'stopped'
      expect(outcome.status).toBe(expected)
      expect(await lastRun(engine)).toEqual({
        status: expected,
        error: how === 'throw' ? 'items failed: connection reset' : null,
      })
      expect(await contents(engine)).toEqual(afterCut)
      expect(await stageTables(engine)).toEqual([])
      const incremental = mode !== 'overwrite'
      expect(await checkpoint(engine)).toEqual(incremental ? { page: 2 } : undefined)
      expect(await revision(engine)).toBe(incremental ? before + 1 : before)
      const changed = mode === 'append_history' ? ['test.items', 'test.items__current'] : ['test.items']
      expect(outcome.changedTables).toEqual(incremental ? changed : [])
      const { recorded, current } = await fingerprints(engine, 'test', 'items')
      expect(recorded).toBe(current)

      feed.cut = undefined
      expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
      expect(await contents(engine)).toEqual(afterResume)
      expect(await checkpoint(engine)).toEqual(incremental ? { page: 4 } : undefined)
      expect(await stageTables(engine)).toEqual([])
    },
  )

  test.each(['overwrite', 'merge', 'append', 'append_history'] as const)(
    '%s: a read cut off before its first checkpoint changes nothing',
    async (mode) => {
      const engine = await openWith(mode)
      feed.pages = [P0]
      await engine.sync(owner, 'test')
      const before = { contents: await contents(engine), state: await checkpoint(engine) }
      const revisionBefore = await revision(engine)

      feed.pages = [P0, P1, P2]
      feed.cut = { page: mode === 'overwrite' ? 0 : 1, after: 1, how: 'throw' }
      expect(await engine.sync(owner, 'test')).toMatchObject({ status: 'failed', changedTables: [] })

      expect(await contents(engine)).toEqual(before.contents)
      expect(await checkpoint(engine)).toEqual(before.state)
      expect(await revision(engine)).toBe(revisionBefore)
    },
  )

  test.each(['overwrite', 'merge', 'append', 'append_history'] as const)(
    '%s: rows an interrupted run left staged are dropped when the stream opens again',
    async (mode) => {
      const engine = await openWith(mode)
      feed.pages = [P0]
      await engine.sync(owner, 'test')
      const layout = normalizeStream({
        name: 'items',
        primaryKey: ['id'],
        columns: feed.columns,
        syncMode: feed.syncMode,
      })
      const interrupted = await new DuckDBDestination(duckdbOf(engine)).openStream(layout, {
        namespace: 'test',
        mode,
        deletes: 'mark',
        fullRead: mode === 'overwrite',
        onShapeChange: 'keep-the-table',
        scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
      })
      await interrupted.write([{ id: 9, value: 'left' }])

      feed.pages = [P0, P1]
      expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
      expect(await contents(engine)).not.toContain('9:left')
      expect(await contents(engine)).toContain('3:c')
    },
  )

  test('append_history: a failed run that committed rows advances the __current view too', async () => {
    const engine = await openWith('append_history')
    feed.pages = [P0]
    await engine.sync(owner, 'test')
    feed.pages = [P0, P1, P2]
    feed.cut = { page: 2, after: 1, how: 'throw' }
    expect((await engine.sync(owner, 'test')).status).toBe('failed')
    expect(await contents(engine, 'items__current')).toEqual(['1:a', '2:b2', '3:c'])

    const { recorded, current } = await fingerprints(engine, 'test', 'items__current')
    expect(recorded).toBe(current)
  })

  test('append_history: a first run that fails after committing leaves the view and its revision', async () => {
    const engine = await openWith('append_history')
    feed.pages = [P0, P1]
    feed.cut = { page: 1, after: 1, how: 'throw' }
    const outcome = await engine.sync(owner, 'test')
    expect(outcome).toMatchObject({
      status: 'failed',
      changedTables: ['test.items', 'test.items__current'],
    })
    expect(await contents(engine, 'items__current')).toEqual(['1:a', '2:b'])

    const { recorded, current } = await fingerprints(engine, 'test', 'items__current')
    expect(recorded).toBe(current)
  })
})

describe('a changed write mode cut off partway', () => {
  interface SwitchCase {
    from: WriteMode
    to: WriteMode
    rebuilt: string[]
  }

  const latestOfEach = ['1:a', '2:b2', '3:c', '4:d', '5:e']
  const switches: SwitchCase[] = [
    { from: 'merge', to: 'overwrite', rebuilt: latestOfEach },
    { from: 'overwrite', to: 'merge', rebuilt: latestOfEach },
    { from: 'merge', to: 'append', rebuilt: ['1:a', '2:b', '2:b2', '3:c', '4:d', '5:e'] },
    { from: 'append', to: 'append_history', rebuilt: latestOfEach },
    { from: 'append_history', to: 'merge', rebuilt: latestOfEach },
  ]

  async function setMode(engine: Engine, mode: WriteMode) {
    await workspaceOf(engine).saveSource({
      id: 'test',
      name: 'Test',
      connector: 'test',
      config: {},
      streams: { items: { mode } },
    })
  }

  test.each(switches)(
    '$from to $to: the old table and checkpoint stay until the read in $to completes',
    async ({ from, to, rebuilt }) => {
      const engine = await openWith(from)
      feed.syncMode = 'incremental'
      feed.pages = [P0]
      expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
      const before = { contents: await contents(engine), state: await checkpoint(engine) }
      const revisionBefore = await revision(engine)

      await setMode(engine, to)
      feed.pages = [P0, P1, P2]
      feed.cut = { page: 2, after: 1, how: 'throw' }
      expect(await engine.sync(owner, 'test')).toMatchObject({ status: 'failed', changedTables: [] })
      expect(await contents(engine)).toEqual(before.contents)
      expect(await checkpoint(engine)).toEqual(before.state)
      expect(await revision(engine)).toBe(revisionBefore)
      expect(await stageTables(engine)).toEqual([])

      feed.cut = undefined
      expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
      expect(await contents(engine)).toEqual(rebuilt)
      expect(await checkpoint(engine)).toEqual(to === 'overwrite' ? undefined : { page: 3 })
      expect(await stageTables(engine)).toEqual([])
    },
  )
})

describe('the names a connector gave a source', () => {
  test('are handed back to discover with the source names they came from, for the tables and columns the warehouse holds', async () => {
    const handed: LandedNames[][] = []
    let streams: StreamSchema[] = []
    const named = defineConnector({
      id: 'named',
      name: 'Named',
      version: '0.0.0',
      description: 'test',
      hosts: [],
      configFields: [],
      async discover(_ctx, { landed }) {
        handed.push(landed)
        return streams
      },
      async *read(_ctx, { stream }) {
        yield {
          type: 'records',
          records: [Object.fromEntries(Object.keys(stream.columns).map((c) => [c, '1']))],
        }
      },
    })
    const orders = (columnSources: Record<string, string>): StreamSchema => ({
      name: 'orders',
      primaryKey: ['id'],
      columns: Object.fromEntries(Object.keys(columnSources).map((column) => [column, 'VARCHAR'])),
      syncMode: 'snapshot',
      sourceNames: { stream: 'public.Orders', columnSources },
    })
    const engine = await openTestEngine({ ...inProcess([named]), blank: true })
    await workspaceOf(engine).saveSource({ id: 'named', name: 'Named', connector: 'named', config: {} })

    streams = [orders({ id: 'Id', order_id: 'OrderId' })]
    expect((await engine.sync(owner, 'named')).status).toBe('succeeded')
    streams = [
      orders({ id: 'Id', order_id_2: 'order_id' }),
      {
        ...orders({ id: 'Id' }),
        name: 'unlanded',
        unavailable: 'Gone for now',
        sourceNames: { stream: 'public.Unlanded', columnSources: { id: 'Id' } },
      },
    ]
    expect((await engine.sync(owner, 'named')).status).toBe('partial')
    streams = []
    await engine.sync(owner, 'named')

    expect(handed).toEqual([
      [],
      [
        {
          name: 'orders',
          source: 'public.Orders',
          columns: [
            { name: 'id', source: 'Id' },
            { name: 'order_id', source: 'OrderId' },
          ],
        },
      ],
      [
        {
          name: 'orders',
          source: 'public.Orders',
          columns: [
            { name: 'id', source: 'Id' },
            { name: 'order_id', source: 'OrderId' },
            { name: 'order_id_2', source: 'order_id' },
          ],
        },
      ],
    ])
  })
})

describe('memory-scaled reconciliation buckets and seen deduplication', () => {
  test('scales keysPerBucket with DuckDB memory limit and clamps at both ends', () => {
    expect(keysPerBucketForMemory('16.0 MiB')).toBe(250_000)
    expect(keysPerBucketForMemory('256.0 MiB')).toBe(2_500_000)
    expect(keysPerBucketForMemory('512.0 MiB')).toBe(5_000_000)
    expect(keysPerBucketForMemory('2.0 GiB')).toBe(20_000_000)
    expect(keysPerBucketForMemory('19.2 GiB')).toBe(50_000_000)
    expect(keysPerBucketForMemory('invalid')).toBe(250_000)
  })

  test('deduplicates repeated keys written to the seen table within one commit', async () => {
    const engine = await openTestEngine({ blank: true })
    const db = duckdbOf(engine)
    const destination = new DuckDBDestination(db)
    const layout = normalizeStream({
      name: 'items',
      primaryKey: ['id'],
      columns: { id: 'BIGINT', label: 'VARCHAR' },
      syncMode: 'snapshot',
    })
    const writer = await destination.openStream(layout, {
      namespace: 'dedup',
      mode: 'merge',
      deletes: 'mark',
      fullRead: true,
      onShapeChange: 'keep-the-table',
      scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
    })
    await writer.write([
      { id: 1, label: 'first' },
      { id: 1, label: 'second' },
      { id: 2, label: 'only' },
      { id: 1, label: 'third' },
    ])
    await writer.commit({ page: 1 })
    const seen = await db.rows<{ n: number }>('select count(*)::int as n from _sync_stage."dedup-seen.items"')
    expect(seen).toEqual([{ n: 2 }])
    await writer.complete()
  })
})
