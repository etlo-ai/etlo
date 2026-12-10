import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  defineConnector,
  type ColumnType,
  type ReadMessage,
  type SourceReadMessage,
  type StreamSchema,
} from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import type { WriteMode } from '../shared/types.ts'
import {
  cleanup,
  duckdbOf,
  inProcess,
  metaOf,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

async function revisionOf(engine: Engine, table: string) {
  const tables = metaOf(engine).tables.tables()
  return tables.find((each) => each.name === table)?.revision
}

function makeConnector(
  schema: () => StreamSchema[],
  read: () => AsyncGenerator<ReadMessage>,
  sourceRead?: () => AsyncGenerator<SourceReadMessage>,
) {
  return defineConnector({
    id: 'rev',
    name: 'Rev',
    version: '0.0.0',
    description: 'rev',
    hosts: [],
    configFields: sourceRead ? [{ key: 'changes', label: 'Changes', type: 'string' }] : [],
    discover: async () => schema(),
    read: () => read(),
    ...(sourceRead
      ? {
          sourceRead: {
            chosenBy: { key: 'changes', value: 'replication' },
            databaseBy: [],
            ready: async () => ({ lacks: [], statements: [] }),
            cleanUp: async () => [],
            read: () => sourceRead(),
          },
        }
      : {}),
  })
}

async function openWith(
  connector: ReturnType<typeof defineConnector>,
  modes: Record<string, WriteMode>,
  config: Record<string, unknown> = {},
) {
  const engine = await openTestEngine({ ...inProcess([connector]) })
  const streams = Object.fromEntries(Object.entries(modes).map(([name, mode]) => [name, { mode }]))
  await workspaceOf(engine).saveSource({
    id: 'rev',
    name: 'Rev',
    connector: 'rev',
    config,
    streams,
  })
  return engine
}

describe('skipping table fingerprints when a sync changed nothing', () => {
  test('a sync of no records leaves the revision and runs no fingerprint query', async () => {
    let messages: ReadMessage[] = [
      {
        type: 'records',
        records: [
          { id: 1, region: 'eu', title: 'first' },
          { id: 2, region: 'us', title: 'second' },
        ],
      },
      { type: 'checkpoint', state: { page: 1 } },
    ]
    const columns: Record<string, ColumnType> = { id: 'BIGINT', region: 'VARCHAR', title: 'VARCHAR' }
    const connector = makeConnector(
      () => [{ name: 'items', primaryKey: ['id'], columns, syncMode: 'incremental' }],
      async function* () {
        for (const message of messages) yield message
      },
    )
    const engine = await openWith(connector, { items: 'merge' })
    expect((await engine.sync(owner, 'rev')).status).toBe('succeeded')
    const revAfterFirst = await revisionOf(engine, 'rev.items')
    expect(revAfterFirst).toBe(1)

    const fingerprint = spyOn(duckdbOf(engine), 'fingerprint')
    messages = [{ type: 'checkpoint', state: { page: 2 } }]
    const empty = await engine.sync(owner, 'rev')
    expect(empty.status).toBe('succeeded')
    expect(empty.changedTables).toEqual([])
    expect(await revisionOf(engine, 'rev.items')).toBe(revAfterFirst)
    expect(fingerprint).toHaveBeenCalledTimes(0)

    messages = [{ type: 'partitions', partitions: [{ region: 'eu' }] }]
    const deleted = await engine.sync(owner, 'rev')
    expect(deleted.status).toBe('succeeded')
    expect(deleted.changedTables).toEqual(['rev.items'])
    expect(await revisionOf(engine, 'rev.items')).toBe(revAfterFirst! + 1)
    expect(fingerprint).toHaveBeenCalledTimes(1)
  })

  test('in append_history, a sync of no records skips fingerprinting both table and __current view', async () => {
    let messages: ReadMessage[] = [{ type: 'records', records: [{ id: 1, title: 'first' }] }]
    const connector = makeConnector(
      () => [
        {
          name: 'items',
          primaryKey: ['id'],
          columns: { id: 'BIGINT', title: 'VARCHAR' },
          syncMode: 'incremental',
        },
      ],
      async function* () {
        for (const message of messages) yield message
      },
    )
    const engine = await openWith(connector, { items: 'append_history' })
    await engine.sync(owner, 'rev')
    const tableRev = await revisionOf(engine, 'rev.items')
    const viewRev = await revisionOf(engine, 'rev.items__current')

    const fingerprint = spyOn(duckdbOf(engine), 'fingerprint')
    messages = []
    await engine.sync(owner, 'rev')
    expect(fingerprint).toHaveBeenCalledTimes(0)
    expect(await revisionOf(engine, 'rev.items')).toBe(tableRev)
    expect(await revisionOf(engine, 'rev.items__current')).toBe(viewRev)
  })

  test('a sync of no records in overwrite mode still fingerprints and advances the revision', async () => {
    let messages: ReadMessage[] = [{ type: 'records', records: [{ id: 1, title: 'first' }] }]
    const connector = makeConnector(
      () => [
        {
          name: 'items',
          primaryKey: ['id'],
          columns: { id: 'BIGINT', title: 'VARCHAR' },
          syncMode: 'snapshot',
        },
      ],
      async function* () {
        for (const message of messages) yield message
      },
    )
    const engine = await openWith(connector, { items: 'overwrite' })
    await engine.sync(owner, 'rev')
    const before = await revisionOf(engine, 'rev.items')

    const fingerprint = spyOn(duckdbOf(engine), 'fingerprint')
    messages = []
    const outcome = await engine.sync(owner, 'rev')
    expect(outcome.changedTables).toEqual(['rev.items'])
    expect(fingerprint).toHaveBeenCalledTimes(1)
    expect(await revisionOf(engine, 'rev.items')).toBe(before! + 1)
  })

  test('a sync of no records that adds a column or creates the table still fingerprints', async () => {
    let columns: Record<string, ColumnType> = { id: 'BIGINT', title: 'VARCHAR' }
    const connector = makeConnector(
      () => [{ name: 'items', primaryKey: ['id'], columns, syncMode: 'incremental' }],
      async function* () {},
    )
    const engine = await openWith(connector, { items: 'merge' })
    const fingerprint = spyOn(duckdbOf(engine), 'fingerprint')

    await engine.sync(owner, 'rev')
    expect(fingerprint).toHaveBeenCalledTimes(1)
    const afterCreate = await revisionOf(engine, 'rev.items')
    expect(afterCreate).toBe(1)

    await engine.sync(owner, 'rev')
    expect(fingerprint).toHaveBeenCalledTimes(1)

    columns = { id: 'BIGINT', title: 'VARCHAR', extra: 'VARCHAR' }
    await engine.sync(owner, 'rev')
    expect(fingerprint).toHaveBeenCalledTimes(2)
    expect(await revisionOf(engine, 'rev.items')).toBe(afterCreate! + 1)
  })

  test('a whole-source read fingerprints only tables that received rows or delete marks', async () => {
    let messages: SourceReadMessage[] = [
      { type: 'records', stream: 'a', records: [{ id: 1 }] },
      { type: 'records', stream: 'b', records: [{ id: 2 }] },
      { type: 'checkpoint', state: { at: 1 } },
    ]
    const connector = makeConnector(
      () => [
        { name: 'a', primaryKey: ['id'], columns: { id: 'BIGINT' }, syncMode: 'incremental' },
        { name: 'b', primaryKey: ['id'], columns: { id: 'BIGINT' }, syncMode: 'incremental' },
      ],
      async function* () {},
      async function* () {
        for (const message of messages) yield message
      },
    )
    const engine = await openWith(connector, { a: 'merge', b: 'merge' }, { changes: 'replication' })
    await engine.sync(owner, 'rev')

    const fingerprint = spyOn(duckdbOf(engine), 'fingerprint')
    messages = [
      { type: 'records', stream: 'a', records: [{ id: 3 }] },
      { type: 'checkpoint', state: { at: 2 } },
    ]
    await engine.sync(owner, 'rev')
    expect(fingerprint.mock.calls).toEqual([['rev', 'a']])

    fingerprint.mockClear()
    messages = [
      { type: 'snapshot', stream: 'b', from: 'start' },
      { type: 'snapshot-end', stream: 'b' },
      { type: 'checkpoint', state: { at: 3 } },
    ]
    const deleted = await engine.sync(owner, 'rev')
    expect(fingerprint.mock.calls).toEqual([['rev', 'b']])
    expect(deleted.changedTables).toEqual(['rev.b'])
  })

  test('a stream that adds a column during open and fails before its first commit still rechecks the table revision', async () => {
    let columns: Record<string, ColumnType> = { id: 'BIGINT', title: 'VARCHAR' }
    let fail = false
    const connector = makeConnector(
      () => [{ name: 'items', primaryKey: ['id'], columns, syncMode: 'incremental' }],
      async function* () {
        if (fail) throw new Error('upstream down before first commit')
        yield { type: 'records', records: [{ id: 1, title: 'a' }] }
      },
    )
    const engine = await openWith(connector, { items: 'merge' })
    await engine.sync(owner, 'rev')
    const revBefore = await revisionOf(engine, 'rev.items')

    columns = { id: 'BIGINT', title: 'VARCHAR', extra: 'VARCHAR' }
    fail = true
    const failed = await engine.sync(owner, 'rev')
    expect(failed.status).toBe('failed')
    expect(await revisionOf(engine, 'rev.items')).toBe(revBefore! + 1)
  })

  test('a first incremental merge that creates an empty table, commits a checkpoint, and then fails still registers the revision', async () => {
    let fail = true
    const connector = makeConnector(
      () => [{ name: 'items', primaryKey: ['id'], columns: { id: 'BIGINT' }, syncMode: 'incremental' }],
      async function* () {
        yield { type: 'checkpoint', state: { page: 1 } }
        if (fail) throw new Error('upstream down after empty checkpoint')
      },
    )
    const engine = await openWith(connector, { items: 'merge' })

    const failed = await engine.sync(owner, 'rev')
    expect(failed.status).toBe('failed')
    expect(await revisionOf(engine, 'rev.items')).toBe(1)

    fail = false
    const retried = await engine.sync(owner, 'rev')
    expect(retried.status).toBe('succeeded')
    expect(await revisionOf(engine, 'rev.items')).toBe(1)
  })
})
