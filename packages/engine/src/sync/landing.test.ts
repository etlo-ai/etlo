import { afterEach, describe, expect, test } from 'bun:test'
import type { ColumnType, ReadMessage, StreamSchema } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import { cleanup, duckdbOf, fingerprints } from '../testing/harness.ts'
import {
  columnsOf,
  entries,
  feed,
  issueRows,
  issues,
  labelRows,
  ledger,
  ledgerRows,
  ledgerTypes,
  openWith,
  records,
  setMode,
  sync,
  syncBounded,
} from './landing-fixtures.ts'

afterEach(cleanup)

describe('clean tables', () => {
  test('nested objects become columns, items a child table, and every table carries its bookkeeping', async () => {
    const engine = await openWith(issues('incremental'))
    const result = await sync(
      engine,
      records([{ repository: 'acme/api', number: 1, title: 'Crash', labels: ['bug', 'ui'] }]),
    )
    expect(result.status).toBe('succeeded')
    expect(await columnsOf(engine, 'issue')).toEqual([
      'repository',
      'number',
      'title',
      'user_login',
      '_sync_errors',
      '_synced_at',
      '_deleted',
    ])
    expect(await columnsOf(engine, 'issue_label')).toEqual([
      'issue_repository',
      'issue_number',
      'name',
      '_sync_errors',
      '_synced_at',
    ])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug', 'acme/api#1 ui'])
    const [stamp] = await duckdbOf(engine).rows<{ missing: number }>(
      `select count(*)::int as missing from test.issue_label where _synced_at is null`,
    )
    expect(stamp!.missing).toBe(0)
  })

  test('a re-read parent replaces its items in merge; parents not re-read keep theirs', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(
      engine,
      records([
        { repository: 'acme/api', number: 1, title: 'Crash', labels: ['bug', 'ui'] },
        { repository: 'acme/api', number: 2, title: 'Docs', labels: ['docs'] },
      ]),
    )
    await sync(
      engine,
      records([{ repository: 'acme/api', number: 1, title: 'Crash', labels: ['ui', 'p1'] }]),
      records([{ repository: 'acme/api', number: 1, title: 'Crash', labels: ['bug'] }]),
    )
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug', 'acme/api#2 docs'])

    await sync(engine, records([{ repository: 'acme/api', number: 2, title: 'Docs', labels: [] }]))
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])
  })

  test('a parent keyed on two fields whose names normalize alike replaces its items in merge', async () => {
    const stream: StreamSchema = {
      name: 'issue',
      primaryKey: ['rowId', 'row_id'],
      columns: { rowId: 'VARCHAR', row_id: 'VARCHAR', labels: 'JSON' },
      jsonSchema: {
        type: 'object',
        properties: {
          rowId: { type: 'string' },
          row_id: { type: 'string' },
          labels: {
            type: 'array',
            singular: 'label',
            items: { type: 'object', properties: { name: { type: 'string' } } },
          },
        },
      },
      syncMode: 'incremental',
    }
    const issue = (labels: string[]): ReadMessage => ({
      type: 'records',
      records: [{ rowId: 'r1', row_id: 'x1', labels: labels.map((name) => ({ name })) }],
    })
    const engine = await openWith(stream)
    await sync(engine, issue(['bug', 'ui']))
    await sync(engine, issue(['p1']))
    const rows = await duckdbOf(engine).rows<Record<string, string>>(
      `select issue_row_id, issue_row_id_2, name from test.issue_label order by name`,
    )
    expect(rows).toEqual([{ issue_row_id: 'r1', issue_row_id_2: 'x1', name: 'p1' }])
  })

  test('a re-sync that changes nothing advances no revision, child tables included', async () => {
    const engine = await openWith(issues('snapshot'))
    const read = records([{ repository: 'acme/api', number: 1, title: 'Crash', labels: ['bug'] }])
    await sync(engine, read)
    const before = [
      await fingerprints(engine, 'test', 'issue'),
      await fingerprints(engine, 'test', 'issue_label'),
    ]
    const second = await sync(engine, read)
    expect(second.changedTables).toEqual([])
    const after = [
      await fingerprints(engine, 'test', 'issue'),
      await fingerprints(engine, 'test', 'issue_label'),
    ]
    expect(after).toEqual(before)
  })
})

describe('overwrite builds its new tables in parts', () => {
  const bounds = { rowsPerPart: 1 }
  const stored = async (engine: Engine) => {
    const rows = await duckdbOf(engine).rows<{ number: number }>(
      `select number::int as number from test.issue order by rowid`,
    )
    return rows.map((row) => row.number)
  }

  test('a key read again in a later part keeps its last version and only its items, in read order', async () => {
    const engine = await openWith(issues('snapshot'), 'overwrite')
    await syncBounded(
      engine,
      'overwrite',
      bounds,
      records([
        { repository: 'acme/api', number: 1, title: 'One', labels: ['bug'] },
        { repository: 'acme/api', number: 2, title: 'Two', labels: ['docs'] },
        { repository: 'acme/api', number: 1, title: 'One again', labels: ['ui', 'p1'] },
        { repository: 'acme/api', number: 3, title: 'Three', labels: [] },
      ]),
    )
    expect(await issueRows(engine)).toEqual(['acme/api#1 One again', 'acme/api#2 Two', 'acme/api#3 Three'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 p1', 'acme/api#1 ui', 'acme/api#2 docs'])
    expect(await stored(engine)).toEqual([2, 1, 3])
  })

  test('a stream without a key keeps every row it read, in read order', async () => {
    const engine = await openWith(issues('snapshot', [], ['labels']), 'overwrite')
    const read = records([
      { repository: 'acme/api', number: 2, title: 'Two' },
      { repository: 'acme/api', number: 1, title: 'One' },
      { repository: 'acme/api', number: 2, title: 'Two' },
    ])
    await syncBounded(engine, 'overwrite', bounds, read)
    await syncBounded(engine, 'overwrite', bounds, read)
    expect(await stored(engine)).toEqual([2, 1, 2])
  })

  test("a skipped partition's rows and items are carried over, the read replacing the rest", async () => {
    const engine = await openWith(issues('snapshot'), 'overwrite')
    await sync(
      engine,
      records([
        { repository: 'acme/api', number: 1, title: 'Api one', labels: ['bug'] },
        { repository: 'acme/web', number: 1, title: 'Web one', labels: ['ui'] },
        { repository: 'acme/web', number: 2, title: 'Web two', labels: ['p1'] },
      ]),
    )
    await syncBounded(
      engine,
      'overwrite',
      bounds,
      records([
        { repository: 'acme/api', number: 2, title: 'Api two', labels: ['docs'] },
        { repository: 'acme/api', number: 3, title: 'Api three', labels: [] },
      ]),
      { type: 'skipped', partition: { repository: 'acme/web' } },
    )
    expect(await issueRows(engine)).toEqual([
      'acme/api#2 Api two',
      'acme/api#3 Api three',
      'acme/web#1 Web one',
      'acme/web#2 Web two',
    ])
    expect(await labelRows(engine)).toEqual(['acme/api#2 docs', 'acme/web#1 ui', 'acme/web#2 p1'])
  })

  test('a read that fails partway leaves the old tables exactly as they were', async () => {
    const engine = await openWith(issues('snapshot'), 'overwrite')
    await sync(
      engine,
      records([
        { repository: 'acme/api', number: 1, title: 'One', labels: ['bug'] },
        { repository: 'acme/api', number: 2, title: 'Two', labels: ['docs'] },
      ]),
    )
    const tables = async () => ({
      issues: await duckdbOf(engine).rows(`select * from test.issue order by rowid`),
      labels: await duckdbOf(engine).rows(`select * from test.issue_label order by rowid`),
    })
    const before = await tables()
    feed.fail = true
    const read = records([{ repository: 'acme/api', number: 3, title: 'Three', labels: ['p1'] }])
    await expect(syncBounded(engine, 'overwrite', bounds, read, read, read)).rejects.toThrow(
      'connection reset',
    )
    expect(await tables()).toEqual(before)
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two'])
  })
})

describe('a table whose shape grows', () => {
  test('merge adds a new column and a new child table to tables that exist, and old rows read null', async () => {
    const engine = await openWith(issues('incremental', ['repository', 'number'], ['title', 'labels']))
    await sync(engine, records([{ repository: 'acme/api', number: 1 }]))
    expect(await columnsOf(engine, 'issue_label')).toEqual([])

    feed.stream = issues('incremental')
    await sync(engine, records([{ repository: 'acme/api', number: 2, title: 'Two', labels: ['bug'] }]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 null', 'acme/api#2 Two'])
    expect(await columnsOf(engine, 'issue')).toContain('title')
    expect(await labelRows(engine)).toEqual(['acme/api#2 bug'])
  })
})

describe('a changed write mode', () => {
  const one = { repository: 'acme/api', number: 1, title: 'One', labels: ['bug'] }
  const checkpoint: ReadMessage = { type: 'checkpoint', state: { cursor: '2026-01-01' } }

  test('switching to append_history and back rebuilds the tables from a full read', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([one]), checkpoint)

    await setMode(engine, 'append_history')
    const rebuilt = await sync(engine, records([one]))
    expect(rebuilt.status).toBe('succeeded')
    expect(feed.state).toBeUndefined()
    const versions = await duckdbOf(engine).rows<{ active: boolean }>(
      `select _active as active from test.issue`,
    )
    expect(versions).toEqual([{ active: true }])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])

    await setMode(engine, 'merge')
    await sync(engine, records([one]), checkpoint)
    expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
    expect(await columnsOf(engine, 'issue')).not.toContain('_active')
    expect(await columnsOf(engine, 'issue__current')).toEqual([])
    await sync(engine)
    expect(feed.state).toEqual({ cursor: '2026-01-01' })
  })

  test('a switched read that skips a partition lands in the old mode, and the switch waits', async () => {
    const engine = await openWith(issues('incremental'))
    const web = { repository: 'acme/web', number: 7, title: 'Web' }
    await sync(engine, records([one, web]), checkpoint)

    await setMode(engine, 'append_history')
    const skipped = await sync(
      engine,
      records([{ ...one, title: 'Renamed' }]),
      { type: 'skipped', partition: { repository: 'acme/web' } },
      { type: 'checkpoint', state: { cursor: '2026-02-01' } },
    )
    expect(skipped.status).toBe('succeeded')
    expect(skipped.warnings).toEqual([
      'issue: the switch to append_history mode waits, since the read skipped repository acme/web, whose rows ' +
        "a table rebuilt in append_history mode couldn't keep. What it read landed in merge mode, as the table is " +
        'built now. The switch happens once a read skips nothing: fix what made it skip (the connector log says ' +
        "why), or remove the value from the source's settings.",
    ])
    expect(await issueRows(engine)).toEqual(['acme/api#1 Renamed', 'acme/web#7 Web'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])
    expect(await columnsOf(engine, 'issue')).not.toContain('_active')
    const [saved] = await duckdbOf(engine).rows<{ state: string }>(`select state from _sync.stream_state`)
    expect(JSON.parse(saved!.state)).toEqual({ cursor: '2026-02-01' })

    await sync(engine, records([one]))
    expect(feed.state).toBeUndefined()
    expect(await columnsOf(engine, 'issue')).toContain('_active')
    expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
  })

  test('landing in the old mode keeps a column the old table holds as another type, a value that no longer fits a misfit', async () => {
    const pointed = (type: ColumnType): StreamSchema => {
      const stream = issues('incremental')
      return { ...stream, columns: { ...stream.columns, points: type } }
    }
    const engine = await openWith(pointed('BIGINT'))
    await sync(engine, { type: 'records', records: [{ repository: 'acme/web', number: 7, points: 3 }] })

    feed.stream = pointed('VARCHAR')
    await setMode(engine, 'append_history')
    const skipped = await sync(
      engine,
      {
        type: 'records',
        records: [
          { repository: 'acme/api', number: 1, points: '5' },
          { repository: 'acme/api', number: 2, points: 'lots' },
        ],
      },
      { type: 'skipped', partition: { repository: 'acme/web' } },
    )
    expect(skipped.status).toBe('succeeded')
    expect(skipped.warnings?.[0]).toStartWith('issue.points: the connector now declares VARCHAR')
    const rows = await duckdbOf(engine).rows<{
      number: number
      points: number | null
      errors: string | null
    }>(
      `select number::int as number, points::int as points, _sync_errors as errors from test.issue order by number`,
    )
    expect(rows.map(({ number, points }) => ({ number, points }))).toEqual([
      { number: 1, points: 5 },
      { number: 2, points: null },
      { number: 7, points: 3 },
    ])
    expect(JSON.parse(rows[1]!.errors!)).toEqual([
      { column: 'points', value: 'lots', error: 'BIGINT: not a number' },
    ])
  })
})

describe('DECIMAL, UUID, BLOB and TIME columns', () => {
  test('a stream that declares them lands a table in those types, each value as itself', async () => {
    const engine = await openWith(ledger({ amount: 'DECIMAL(10,2)' }))
    const result = await sync(
      engine,
      entries(
        {
          id: '550E8400-E29B-41D4-A716-446655440000',
          amount: '12.5',
          payload: new Uint8Array([0, 1, 255]),
          due: '09:30',
        },
        { id: '6ba7b810-9dad-11d1-80b4-00c04fd430c8', amount: 7, payload: '\\x0aFF', due: '24:00:00' },
      ),
    )
    expect(result.status).toBe('succeeded')
    expect(await ledgerTypes(engine)).toEqual({
      id: 'UUID',
      amount: 'DECIMAL(10,2)',
      payload: 'BLOB',
      due: 'TIME',
    })
    expect(await ledgerRows(engine)).toEqual([
      {
        id: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
        amount: '7.00',
        payload: '0AFF',
        due: '24:00:00',
        errors: null,
      },
      {
        id: '550e8400-e29b-41d4-a716-446655440000',
        amount: '12.50',
        payload: '0001FF',
        due: '09:30:00',
        errors: null,
      },
    ])
  })

  test('a decimal keeps every digit its precision and scale allow, and text never passes through a float', async () => {
    const engine = await openWith(ledger())
    await sync(
      engine,
      entries(
        { id: '00000000-0000-0000-0000-000000000001', amount: '12345678901234567890123456789.123456789' },
        { id: '00000000-0000-0000-0000-000000000002', amount: '-0.000000001' },
        { id: '00000000-0000-0000-0000-000000000003', amount: '1.5e-3' },
        { id: '00000000-0000-0000-0000-000000000004', amount: 0.1 },
        { id: '00000000-0000-0000-0000-000000000005', amount: 123456789012345678901234567n },
      ),
    )
    expect((await ledgerRows(engine)).map((row) => row.amount)).toEqual([
      '-0.000000001',
      '0.001500000',
      '0.100000000',
      '123456789012345678901234567.000000000',
      '12345678901234567890123456789.123456789',
    ])
    const [sum] = await duckdbOf(engine).rows<{ total: string }>(
      `select sum(amount)::varchar as total from test.ledger where amount < 1`,
    )
    expect(sum?.total).toBe('0.101499999')
  })
})
