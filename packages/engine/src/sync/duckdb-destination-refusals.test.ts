import { afterEach, describe, expect, test } from 'bun:test'
import { normalizeStream } from '@etlo/connector-sdk'
import { qualified } from '../db/sql.ts'
import type { WriteMode } from '../shared/types.ts'
import { validateId } from '../workspace/workspace.ts'
import { DuckDBDestination } from './duckdb-destination.ts'
import {
  checkpoint,
  connector,
  contents,
  feed,
  lastRun,
  openWith,
  P0,
  P1,
  P2,
  P3,
  revision,
  type Row,
  stageTables,
} from './duckdb-destination-fixtures.ts'
import {
  cleanup,
  connectorContext,
  duckdbOf,
  fingerprints,
  openTestEngine,
  owner,
  testStreamSync,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

describe('a commit DuckDB refuses', () => {
  const P1Numbers: Row[] = [
    { id: 1, value: 11 },
    { id: 3, value: 30 },
  ]
  const P2Numbers: Row[] = [{ id: 4, value: 3_000_000_000 }]

  async function syncedWithNumbers(mode: WriteMode) {
    const engine = await openWith(mode)
    feed.columns = { id: 'BIGINT', value: 'BIGINT' }
    feed.pages = [
      [
        { id: 1, value: 10 },
        { id: 2, value: 20 },
      ],
    ]
    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    await duckdbOf(engine).write((conn) => conn.run(`alter table test.items alter value type INTEGER`))
    return engine
  }

  test.each(['merge', 'append', 'append_history'] as const)(
    '%s: lands neither the rows nor the checkpoint, and the revision stays',
    async (mode) => {
      const engine = await syncedWithNumbers(mode)
      const before = await revision(engine)

      feed.pages = [[], P1Numbers, P2Numbers]
      const outcome = await engine.sync(owner, 'test')
      expect(outcome).toMatchObject({ status: 'failed', changedTables: [] })
      expect(outcome.error).toMatch(/conver/i)
      expect(outcome.error).toMatch(/3000000000/)
      expect((await lastRun(engine))?.status).toBe('failed')

      expect(await contents(engine)).toEqual(['1:10', '2:20'])
      expect(await checkpoint(engine)).toEqual({ page: 1 })
      expect(await revision(engine)).toBe(before)
      expect(await stageTables(engine)).toEqual([])
    },
  )

  test.each([
    ['merge', ['1:11', '2:20', '3:30']],
    ['append', ['1:10', '1:11', '2:20', '3:30']],
    ['append_history', ['1:10', '1:11', '2:20', '3:30']],
  ] as const)('%s: earlier commits of the same stream stand', async (mode, afterFirstCommit) => {
    const engine = await syncedWithNumbers(mode)
    const [stream] = await connector.discover(connectorContext(), { landed: [] })
    feed.pages = [[], P1Numbers, P2Numbers]
    const sync = testStreamSync(
      engine,
      { stream: stream!, mode },
      { connector, tuning: { commit: { bytes: 0 } } },
    )
    const failing = sync.sync()
    await expect(failing).rejects.toThrow(/conver/i)
    await expect(failing).rejects.toThrow(/3000000000/)

    expect(await contents(engine)).toEqual([...afterFirstCommit])
    expect(await checkpoint(engine)).toEqual({ page: 2 })
    expect(await stageTables(engine)).toEqual([])
  })
})

describe('a snapshot that fails as it is swapped in', () => {
  async function openWithTableInTheWay() {
    const engine = await openWith('overwrite')
    feed.pages = [P0]
    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    await duckdbOf(engine).write((conn) =>
      conn.run(`create table ${qualified('test', 'items__current')} (id BIGINT)`),
    )
    return engine
  }

  test('leaves the old table whole, never part of the new one', async () => {
    const engine = await openWithTableInTheWay()
    const before = await revision(engine)

    feed.pages = [P0, P1, P2, P3]
    const outcome = await engine.sync(owner, 'test')
    expect(outcome).toMatchObject({ status: 'failed', changedTables: [] })
    expect(outcome.error).toContain('is of type Table')

    expect(await contents(engine)).toEqual(['1:a', '2:b'])
    expect(await revision(engine)).toBe(before)
    expect(await stageTables(engine)).toEqual([])
    const { recorded, current } = await fingerprints(engine, 'test', 'items')
    expect(recorded).toBe(current)
  })

  test.each(['overwrite', 'merge', 'append', 'append_history'] as const)(
    '%s: a stream named <x>__current beside <x> is refused before anything is written',
    async (mode) => {
      const engine = await openWith(mode)
      feed.streams = ['items', 'items__current']
      feed.pages = [P0]
      const outcome = await engine.sync(owner, 'test')
      expect(outcome).toMatchObject({ status: 'failed', changedTables: [] })
      expect(outcome.error).toContain(
        'Stream "items__current" can\'t be synced: the name is reserved for the current view of "items".',
      )

      const written = await duckdbOf(engine).rows(
        `select table_name from information_schema.tables where table_schema = 'test'`,
      )
      expect(written).toEqual([])
      expect(await stageTables(engine)).toEqual([])
    },
  )

  test.each(['overwrite', 'merge', 'append', 'append_history'] as const)(
    '%s: a stream named <x>__current stays refused after <x> is switched off',
    async (mode) => {
      const engine = await openWith(mode)
      feed.pages = [P0]
      expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
      const listing = `select table_name from information_schema.tables where table_schema = 'test' order by table_name`
      const before = await duckdbOf(engine).rows(listing)

      feed.streams = ['items', 'items__current']
      await workspaceOf(engine).saveSource({
        id: 'test',
        name: 'Test',
        connector: 'test',
        config: {},
        streams: { items: { mode, enabled: false } },
      })
      const outcome = await engine.sync(owner, 'test')
      expect(outcome).toMatchObject({ status: 'failed', changedTables: [] })
      expect(outcome.error).toContain(
        'Stream "items__current" can\'t be synced: the name is reserved for the current view of "items".',
      )
      expect(await duckdbOf(engine).rows(listing)).toEqual(before)
      expect(await stageTables(engine)).toEqual([])
    },
  )
})

describe('streams of two sources synced at once', () => {
  const pairs = [
    { sources: ['a', 'a__b'], streams: ['b__c', 'c'] },
    { sources: ['a', 'a__x'], streams: ['x', 'seen'] },
  ]

  function openMerge(destination: DuckDBDestination, namespace: string, name: string) {
    const layout = normalizeStream({
      name,
      primaryKey: ['id'],
      columns: { id: 'BIGINT', value: 'VARCHAR' },
      syncMode: 'snapshot',
    })
    return destination.openStream(layout, {
      namespace,
      mode: 'merge',
      deletes: 'mark',
      fullRead: true,
      onShapeChange: 'keep-the-table',
      scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
    })
  }

  test.each(pairs)('sources $sources with streams $streams land in their own tables', async (pair) => {
    const engine = await openTestEngine()
    const destination = new DuckDBDestination(duckdbOf(engine))
    const synced = pair.sources.map((source, i) => ({ source, stream: pair.streams[i]! }))
    const writers = []
    for (const { source, stream } of synced) writers.push(await openMerge(destination, source, stream))
    for (const [i, writer] of writers.entries()) await writer.write([{ id: 1, value: synced[i]!.source }])
    for (const writer of writers) await writer.commit({ done: true })
    for (const writer of writers) expect(await writer.complete()).toEqual([])

    for (const { source, stream } of synced) {
      const rows = await duckdbOf(engine).rows(
        `select id::int as id, value from ${qualified(source, stream)}`,
      )
      expect(rows).toEqual([{ id: 1, value: source }])
    }
    expect(await stageTables(engine)).toEqual([])
  })

  test.each(['a.b', 'a-seen', 'a-carried', 'a-retyped', 'a-numbers'])(
    'a source id like %s, whose stage tables would share names with another source’s, is refused',
    (id) => {
      expect(() => validateId(id)).toThrow(`Invalid id "${id}"`)
    },
  )
})
