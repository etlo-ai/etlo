import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  defineConnector,
  type ReadMessage,
  type SourceReadMessage,
  type StreamSchema,
} from '@etlo/connector-sdk'
import {
  cleanup,
  duckdbOf,
  inProcess,
  openTestEngine,
  owner,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { feed, openWith, setMode, sync, titled, titles } from './landing-fixtures.ts'

afterEach(cleanup)

function childMisfitStream(): StreamSchema {
  return {
    name: 'issue',
    primaryKey: ['repository', 'number'],
    columns: { repository: 'VARCHAR', number: 'BIGINT', title: 'BIGINT', labels: 'JSON' },
    jsonSchema: {
      type: 'object',
      properties: {
        repository: { type: 'string' },
        number: { type: 'integer' },
        title: { type: ['null', 'integer'] },
        labels: {
          type: 'array',
          singular: 'label',
          items: { type: 'object', properties: { weight: { type: 'integer' } } },
        },
      },
    },
    syncMode: 'incremental',
  }
}

function appendCursorStream(): StreamSchema {
  return {
    name: 'event',
    primaryKey: ['id'],
    cursorField: 'updated_at',
    columns: { id: 'BIGINT', amount: 'BIGINT', updated_at: 'VARCHAR' },
    syncMode: 'incremental',
  }
}

describe('misfit counts of live rows', () => {
  test('reads recorded misfit counts for requested columns as a viewer without touching DuckDB', async () => {
    const engine = await openWith(titled('BIGINT', 'snapshot'), 'overwrite')
    await sync(engine, titles('not-a-number', 42, 'also-bad'))

    const db = duckdbOf(engine)
    const rowsSpy = spyOn(db, 'rows')
    const selectSpy = spyOn(db, 'select')
    const misfitsSpy = spyOn(db, 'misfitsOfLiveRows')
    const tablesSpy = spyOn(db, 'tables')
    try {
      expect(
        await engine.misfitCounts(viewer, [
          { table: 'test.issue', column: 'title' },
          { table: 'test.issue', column: 'repository' },
        ]),
      ).toEqual([{ table: 'test.issue', column: 'title', misfitRows: 2 }])

      expect(await engine.misfitCounts(owner, [{ table: 'test.issue', column: 'repository' }])).toEqual([])
      expect(rowsSpy).not.toHaveBeenCalled()
      expect(selectSpy).not.toHaveBeenCalled()
      expect(misfitsSpy).not.toHaveBeenCalled()
      expect(tablesSpy).not.toHaveBeenCalled()
    } finally {
      rowsSpy.mockRestore()
      selectSpy.mockRestore()
      misfitsSpy.mockRestore()
      tablesSpy.mockRestore()
    }
  })

  test('overwrite replaces counts on clean read and keeps carried misfits from skipped partitions', async () => {
    const engine = await openWith(titled('BIGINT', 'snapshot'), 'overwrite')
    const apiBad = { repository: 'acme/api', number: 1, title: 'bad-a' }
    const webBad = { repository: 'acme/web', number: 2, title: 'bad-b' }
    await sync(engine, { type: 'records', records: [apiBad, webBad] })
    expect(await engine.misfitCounts(viewer, [{ table: 'test.issue', column: 'title' }])).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 2 },
    ])

    await sync(
      engine,
      { type: 'records', records: [{ repository: 'acme/api', number: 1, title: 10 }] },
      { type: 'skipped', partition: { repository: 'acme/web' } },
    )
    expect(await engine.misfitCounts(viewer, [{ table: 'test.issue', column: 'title' }])).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 1 },
    ])

    await sync(engine, {
      type: 'records',
      records: [
        { repository: 'acme/api', number: 1, title: 10 },
        { repository: 'acme/web', number: 2, title: 20 },
      ],
    })
    expect(await engine.misfitCounts(viewer, [{ table: 'test.issue', column: 'title' }])).toEqual([])
  })

  test('incremental merge avoids double-counting re-merged rows, updates resolved values, excludes tombstones, and clears on resync', async () => {
    const engine = await openWith(titled('BIGINT', 'incremental'), 'merge')
    const checkpoint: ReadMessage = { type: 'checkpoint', state: { cursor: 'c1' } }
    await sync(
      engine,
      {
        type: 'records',
        records: [
          { repository: 'acme/api', number: 1, title: 'bad-1' },
          { repository: 'acme/api', number: 2, title: 'bad-2' },
          { repository: 'acme/api', number: 3, title: 'bad-3' },
        ],
      },
      checkpoint,
    )
    expect(await engine.misfitCounts(viewer, [{ table: 'test.issue', column: 'title' }])).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 3 },
    ])

    await sync(
      engine,
      {
        type: 'records',
        records: [
          { repository: 'acme/api', number: 1, title: 'bad-1' },
          { repository: 'acme/api', number: 2, title: 200 },
          { repository: 'acme/api', number: 3, _deleted: true },
        ],
      },
      { type: 'checkpoint', state: { cursor: 'c2' } },
    )
    expect(await engine.misfitCounts(viewer, [{ table: 'test.issue', column: 'title' }])).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 1 },
    ])

    feed.messages = [
      {
        type: 'records',
        records: [{ repository: 'acme/api', number: 2, title: 200 }],
      },
    ]
    await engine.resync(owner, 'test', 'the source')
    await engine.sync(owner, 'test')
    expect(await engine.misfitCounts(viewer, [{ table: 'test.issue', column: 'title' }])).toEqual([])
  })

  test('a sync that lands nothing skips the recount and leaves the counts as they were', async () => {
    const engine = await openWith(titled('BIGINT', 'incremental'), 'merge')
    await sync(engine, titles('bad-1', 'bad-2'), { type: 'checkpoint', state: { cursor: 'c1' } })
    const misfitsOf = spyOn(duckdbOf(engine), 'misfitsOfLiveRows')

    const empty = await sync(engine, { type: 'checkpoint', state: { cursor: 'c2' } })

    expect(empty.changedTables).toEqual([])
    expect(misfitsOf).not.toHaveBeenCalled()
    expect(await engine.misfitCounts(viewer, [{ table: 'test.issue', column: 'title' }])).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 2 },
    ])
  })

  test('append accumulates misfits across batches and does not double-count repeated lookback rows', async () => {
    const engine = await openWith(appendCursorStream(), 'append')
    await sync(
      engine,
      {
        type: 'records',
        records: [
          { id: 1, amount: 'bad-1', updated_at: '2026-01-01' },
          { id: 2, amount: 'bad-2', updated_at: '2026-01-02' },
        ],
      },
      { type: 'checkpoint', state: { cursor: '2026-01-02' } },
    )
    expect(await engine.misfitCounts(viewer, [{ table: 'test.event', column: 'amount' }])).toEqual([
      { table: 'test.event', column: 'amount', misfitRows: 2 },
    ])

    await sync(
      engine,
      {
        type: 'records',
        records: [
          { id: 2, amount: 'bad-2', updated_at: '2026-01-02' },
          { id: 3, amount: 'bad-3', updated_at: '2026-01-03' },
        ],
      },
      { type: 'checkpoint', state: { cursor: '2026-01-03' } },
    )
    expect(await engine.misfitCounts(viewer, [{ table: 'test.event', column: 'amount' }])).toEqual([
      { table: 'test.event', column: 'amount', misfitRows: 3 },
    ])

    await sync(
      engine,
      {
        type: 'records',
        records: [{ id: 3, amount: 'bad-3', updated_at: '2026-01-03' }],
      },
      { type: 'checkpoint', state: { cursor: '2026-01-03' } },
    )
    expect(await engine.misfitCounts(viewer, [{ table: 'test.event', column: 'amount' }])).toEqual([
      { table: 'test.event', column: 'amount', misfitRows: 3 },
    ])
  })

  test('append-history tracks active non-deleted rows on both the table and __current view, and clears __current when switched away', async () => {
    const engine = await openWith(titled('BIGINT', 'snapshot'), 'append_history')
    const both = [
      { table: 'test.issue', column: 'title' },
      { table: 'test.issue__current', column: 'title' },
    ]
    await sync(engine, titles('bad-1', 'bad-2'))
    expect(await engine.misfitCounts(viewer, both)).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 2 },
      { table: 'test.issue__current', column: 'title', misfitRows: 2 },
    ])

    await sync(engine, {
      type: 'records',
      records: [{ repository: 'acme/api', number: 1, title: 100 }],
    })
    expect(await engine.misfitCounts(viewer, both)).toEqual([])

    await sync(engine, titles('still-bad'))
    expect(await engine.misfitCounts(viewer, both)).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 1 },
      { table: 'test.issue__current', column: 'title', misfitRows: 1 },
    ])

    await setMode(engine, 'merge')
    await sync(engine, titles('still-bad'))
    expect(await engine.misfitCounts(viewer, both)).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 1 },
    ])
  })

  test('incremental append-history decrements when a misfit version is superseded or tombstoned', async () => {
    const engine = await openWith(titled('BIGINT', 'incremental'), 'append_history')
    const both = [
      { table: 'test.issue', column: 'title' },
      { table: 'test.issue__current', column: 'title' },
    ]
    await sync(
      engine,
      {
        type: 'records',
        records: [
          { repository: 'acme/api', number: 1, title: 'bad-1' },
          { repository: 'acme/api', number: 2, title: 'bad-2' },
        ],
      },
      { type: 'checkpoint', state: { cursor: 'c1' } },
    )
    expect(await engine.misfitCounts(viewer, both)).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 2 },
      { table: 'test.issue__current', column: 'title', misfitRows: 2 },
    ])

    await sync(
      engine,
      {
        type: 'records',
        records: [{ repository: 'acme/api', number: 1, title: 100 }],
      },
      { type: 'checkpoint', state: { cursor: 'c2' } },
    )
    expect(await engine.misfitCounts(viewer, both)).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 1 },
      { table: 'test.issue__current', column: 'title', misfitRows: 1 },
    ])

    await sync(
      engine,
      {
        type: 'records',
        records: [{ repository: 'acme/api', number: 2, _deleted: true }],
      },
      { type: 'checkpoint', state: { cursor: 'c3' } },
    )
    expect(await engine.misfitCounts(viewer, both)).toEqual([])
  })

  test('child tables record and clear misfit counts as parents update or are deleted', async () => {
    const engine = await openWith(childMisfitStream(), 'merge')
    const pairs = [
      { table: 'test.issue', column: 'title' },
      { table: 'test.issue_label', column: 'weight' },
    ]
    await sync(
      engine,
      {
        type: 'records',
        records: [
          { repository: 'acme/api', number: 1, title: 10, labels: [{ weight: 'heavy' }, { weight: 5 }] },
          { repository: 'acme/api', number: 2, title: 'bad', labels: [{ weight: 'light' }] },
        ],
      },
      { type: 'checkpoint', state: { cursor: 'c1' } },
    )
    expect(await engine.misfitCounts(viewer, pairs)).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 1 },
      { table: 'test.issue_label', column: 'weight', misfitRows: 2 },
    ])

    await sync(
      engine,
      {
        type: 'records',
        records: [
          { repository: 'acme/api', number: 1, title: 10, labels: [{ weight: 3 }] },
          { repository: 'acme/api', number: 2, _deleted: true },
        ],
      },
      { type: 'checkpoint', state: { cursor: 'c2' } },
    )
    expect(await engine.misfitCounts(viewer, pairs)).toEqual([])
  })

  test('read for the whole source tracks misfit counts across streams and updates them on changes', async () => {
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
            columns: { id: 'BIGINT', amount: 'BIGINT' },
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
    const engine = await openTestEngine({ ...inProcess([wholeSource]) })
    await workspaceOf(engine).saveSource({
      id: 'db',
      name: 'DB',
      connector: 'whole',
      config: { changes: 'replication' },
      streams: { orders: { mode: 'merge' } },
    })

    messages = [
      {
        type: 'records',
        stream: 'orders',
        records: [
          { id: 1, amount: 'bad' },
          { id: 2, amount: 10 },
        ],
      },
      { type: 'checkpoint', state: { lsn: '1' } },
    ]
    await engine.sync(owner, 'db')
    expect(await engine.misfitCounts(viewer, [{ table: 'db.orders', column: 'amount' }])).toEqual([
      { table: 'db.orders', column: 'amount', misfitRows: 1 },
    ])

    messages = [
      { type: 'records', stream: 'orders', records: [{ id: 1, amount: 50 }] },
      { type: 'checkpoint', state: { lsn: '2' } },
    ]
    await engine.sync(owner, 'db')
    expect(await engine.misfitCounts(viewer, [{ table: 'db.orders', column: 'amount' }])).toEqual([])
  })

  test('deleting a source removes all of its stored misfit counts', async () => {
    const engine = await openWith(childMisfitStream(), 'append_history')
    await sync(engine, {
      type: 'records',
      records: [{ repository: 'acme/api', number: 1, title: 'bad', labels: [{ weight: 'bad' }] }],
    })
    const pairs = [
      { table: 'test.issue', column: 'title' },
      { table: 'test.issue__current', column: 'title' },
      { table: 'test.issue_label', column: 'weight' },
    ]
    expect(await engine.misfitCounts(viewer, pairs)).toEqual([
      { table: 'test.issue', column: 'title', misfitRows: 1 },
      { table: 'test.issue__current', column: 'title', misfitRows: 1 },
      { table: 'test.issue_label', column: 'weight', misfitRows: 1 },
    ])

    await engine.deleteSource(owner, 'test')

    expect(await engine.misfitCounts(viewer, pairs)).toEqual([])
  })
})
