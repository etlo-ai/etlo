import { afterEach, describe, expect, test } from 'bun:test'
import { defineConnector, type ReadMessage, type SourceReadMessage } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import type { DeleteHandling, SourceDef } from '../shared/types.ts'
import { cleanup, duckdbOf, inProcess, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import {
  columnsOf,
  connector,
  feed,
  issueRows,
  issues,
  labelRows,
  records,
  sync,
} from './landing-fixtures.ts'

afterEach(cleanup)

async function liveIssueRows(engine: Engine) {
  const rows = await duckdbOf(engine).rows<{ repository: string; number: number; title: string | null }>(
    `select repository, number::int as number, title from test.issue order by repository, number`,
  )
  return rows.map((row) => `${row.repository}#${row.number} ${row.title}`)
}

async function openSource(syncMode: 'snapshot' | 'incremental', sourceExtra: Partial<SourceDef> = {}) {
  feed.stream = issues(syncMode)
  feed.messages = []
  feed.fail = false
  feed.hang = false
  feed.hanging = Promise.withResolvers<void>()
  const engine = await openTestEngine({ ...inProcess([connector]), blank: true })
  await workspaceOf(engine).saveSource({
    id: 'test',
    name: 'Test',
    connector: 'test',
    config: {},
    ...sourceExtra,
  })
  return engine
}

async function setDeletes(engine: Engine, deletes: DeleteHandling) {
  const saved = (await workspaceOf(engine).source('test'))!
  await workspaceOf(engine).saveSource({
    ...saved,
    streams: { ...saved.streams, issue: { ...saved.streams?.issue, deletes } },
  })
}

describe('merge mode with deletes: remove (ADR 0027)', () => {
  const three = [
    { repository: 'acme/api', number: 1, title: 'One', labels: ['bug'] },
    { repository: 'acme/api', number: 2, title: 'Two', labels: ['docs', 'p1'] },
    { repository: 'acme/api', number: 3, title: 'Three', labels: ['ui'] },
  ]

  test('a newly configured source defaults to removing deleted rows with no _deleted column, while an existing source without deletes retains mark', async () => {
    feed.stream = issues('snapshot')
    feed.messages = [records(three)]
    const created = await openTestEngine({ ...inProcess([connector]), blank: true })
    await created.createSource(owner, { id: 'test', name: 'Test', connector: 'test', config: {} })
    await sync(created, records(three))
    expect(await columnsOf(created, 'issue')).not.toContain('_deleted')

    await sync(created, records([three[0]!, three[2]!]))
    expect(await liveIssueRows(created)).toEqual(['acme/api#1 One', 'acme/api#3 Three'])
    expect(await labelRows(created)).toEqual(['acme/api#1 bug', 'acme/api#3 ui'])

    const existing = await openSource('snapshot')
    await sync(existing, records(three))
    expect(await columnsOf(existing, 'issue')).toContain('_deleted')
    await sync(existing, records([three[0]!, three[2]!]))
    expect(await issueRows(existing)).toEqual([
      'acme/api#1 One',
      'acme/api#2 Two (deleted)',
      'acme/api#3 Three',
    ])
  })

  test('an existing source can opt a stream into remove, and a new source can opt a stream into mark', async () => {
    const optedRemove = await openSource('snapshot', { streams: { issue: { deletes: 'remove' } } })
    await sync(optedRemove, records(three))
    await sync(optedRemove, records([three[0]!]))
    expect(await columnsOf(optedRemove, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(optedRemove)).toEqual(['acme/api#1 One'])

    const optedMark = await openSource('snapshot', {
      deletes: 'remove',
      streams: { issue: { deletes: 'mark' } },
    })
    await sync(optedMark, records(three))
    await sync(optedMark, records([three[0]!]))
    expect(await columnsOf(optedMark, 'issue')).toContain('_deleted')
    expect(await issueRows(optedMark)).toEqual([
      'acme/api#1 One',
      'acme/api#2 Two (deleted)',
      'acme/api#3 Three (deleted)',
    ])
  })

  test('in remove mode, tombstones hard-delete matched rows and child items, skip unknown keys, and honor last-write-wins in a commit', async () => {
    const engine = await openSource('incremental', { deletes: 'remove' })
    await sync(engine, records([three[0]!, three[1]!]))
    expect(await columnsOf(engine, 'issue')).not.toContain('_deleted')

    await sync(engine, {
      type: 'records',
      records: [
        { repository: 'acme/api', number: 1, _deleted: true },
        { repository: 'acme/api', number: 99, title: 'Ghost', _deleted: true },
        { repository: 'acme/api', number: 3, title: 'Ephemeral', labels: [{ name: 'tmp' }] },
        { repository: 'acme/api', number: 3, _deleted: true },
        { repository: 'acme/api', number: 4, _deleted: true },
        { repository: 'acme/api', number: 4, title: 'Revived', labels: [{ name: 'ok' }] },
      ],
    })
    expect(await liveIssueRows(engine)).toEqual(['acme/api#2 Two', 'acme/api#4 Revived'])
    expect(await labelRows(engine)).toEqual(['acme/api#2 docs', 'acme/api#2 p1', 'acme/api#4 ok'])

    await sync(engine, records([three[0]!]))
    expect(await liveIssueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two', 'acme/api#4 Revived'])
    expect(await labelRows(engine)).toEqual([
      'acme/api#1 bug',
      'acme/api#2 docs',
      'acme/api#2 p1',
      'acme/api#4 ok',
    ])
  })

  test('in remove mode, the empty-read guard keeps all live rows on an empty full read or tombstone-only full read', async () => {
    const engine = await openSource('snapshot', { deletes: 'remove' })
    await sync(engine, records(three))

    const empty = await sync(engine, records([]))
    expect(empty.status).toBe('succeeded')
    expect(empty.warnings).toHaveLength(1)
    expect(empty.warnings[0]).toContain('issue: the full read returned no live records')
    expect(await liveIssueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two', 'acme/api#3 Three'])

    const onlyTombstone = await sync(engine, {
      type: 'records',
      records: [{ repository: 'acme/api', number: 1, _deleted: true }],
    })
    expect(onlyTombstone.status).toBe('succeeded')
    expect(onlyTombstone.warnings).toHaveLength(1)
    expect(onlyTombstone.warnings[0]).toContain('issue: the full read returned no live records')
    expect(await liveIssueRows(engine)).toEqual(['acme/api#2 Two', 'acme/api#3 Three'])
    expect(await labelRows(engine)).toEqual(['acme/api#2 docs', 'acme/api#2 p1', 'acme/api#3 ui'])
  })

  test('in remove mode, a removed partition hard-deletes its rows and child items', async () => {
    const engine = await openSource('incremental', { deletes: 'remove' })
    const apiIssue = { repository: 'acme/api', number: 1, title: 'Api', labels: ['bug'] }
    const webIssue = { repository: 'acme/web', number: 2, title: 'Web', labels: ['ui'] }
    await sync(engine, records([apiIssue, webIssue]))

    const retained: ReadMessage = { type: 'partitions', partitions: [{ repository: 'acme/api' }] }
    await sync(engine, retained)
    expect(await liveIssueRows(engine)).toEqual(['acme/api#1 Api'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])
  })

  test('switching a merge stream between mark and remove migrates the live table cleanly', async () => {
    const engine = await openSource('snapshot')
    await sync(engine, records([three[0]!, three[1]!]))
    await sync(engine, records([three[0]!]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two (deleted)'])

    await setDeletes(engine, 'remove')
    await sync(engine, records([three[0]!]))
    expect(await columnsOf(engine, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(engine)).toEqual(['acme/api#1 One'])

    await setDeletes(engine, 'mark')
    await sync(engine, records([three[0]!]))
    expect(await columnsOf(engine, 'issue')).toContain('_deleted')
    expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
  })

  test('in a read for the whole source with deletes remove, tombstones and unseen snapshot rows are hard-deleted', async () => {
    let messages: SourceReadMessage[] = []
    const wholeSource = defineConnector({
      id: 'whole',
      name: 'Whole',
      version: '0.0.0',
      description: 'test whole-source connector',
      hosts: [],
      configFields: [{ key: 'changes', label: 'How changes are read', type: 'string' }],
      async discover() {
        return [
          {
            name: 'orders',
            primaryKey: ['id'],
            columns: { id: 'BIGINT', note: 'VARCHAR' },
            syncMode: 'incremental',
          },
        ]
      },
      async *read() {
        yield* []
      },
      sourceRead: {
        chosenBy: { key: 'changes', value: 'replication' },
        databaseBy: [],
        ready: async () => ({ lacks: [], statements: [] }),
        cleanUp: async () => [],
        async *read() {
          for (const message of messages) yield message
        },
      },
    })
    const engine = await openTestEngine({ ...inProcess([wholeSource]), blank: true })
    await workspaceOf(engine).saveSource({
      id: 'db',
      name: 'DB',
      connector: 'whole',
      config: { changes: 'replication' },
      deletes: 'remove',
    })

    messages = [
      {
        type: 'records',
        stream: 'orders',
        records: [
          { id: 1, note: 'one' },
          { id: 2, note: 'two' },
          { id: 3, note: 'three' },
        ],
      },
      { type: 'checkpoint', state: { lsn: '1' } },
    ]
    await engine.sync(owner, 'db')
    const cols = await duckdbOf(engine).rows<{ name: string }>(
      `select column_name as name from information_schema.columns
       where table_schema = 'db' and table_name = 'orders'`,
    )
    expect(cols.map((c) => c.name)).not.toContain('_deleted')

    messages = [
      {
        type: 'records',
        stream: 'orders',
        records: [
          { id: 1, note: 'one-updated' },
          { id: 2, _deleted: true },
        ],
      },
      { type: 'checkpoint', state: { lsn: '2' } },
    ]
    await engine.sync(owner, 'db')
    expect(
      await duckdbOf(engine).rows<{ id: number; note: string }>(
        `select id::int as id, note from db.orders order by id`,
      ),
    ).toEqual([
      { id: 1, note: 'one-updated' },
      { id: 3, note: 'three' },
    ])

    messages = [
      { type: 'snapshot', stream: 'orders', from: 'start' },
      { type: 'records', stream: 'orders', records: [{ id: 1, note: 'one-updated' }] },
      { type: 'snapshot-end', stream: 'orders' },
      { type: 'checkpoint', state: { lsn: '3' } },
    ]
    await engine.sync(owner, 'db')
    expect(
      await duckdbOf(engine).rows<{ id: number; note: string }>(
        `select id::int as id, note from db.orders order by id`,
      ),
    ).toEqual([{ id: 1, note: 'one-updated' }])
  })
})
