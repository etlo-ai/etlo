import { afterEach, describe, expect, test } from 'bun:test'
import type { ReadMessage } from '@etlo/connector-sdk'
import { qualified } from '../db/sql.ts'
import type { Engine } from '../engine.ts'
import { cleanup, duckdbOf } from '../testing/harness.ts'
import { type Issue, issueRows, issues, labelRows, openWith, records, sync } from './landing-fixtures.ts'

afterEach(cleanup)

describe('versions in append_history', () => {
  async function versions(engine: Engine) {
    const rows = await duckdbOf(engine).rows<{
      number: number
      title: string
      _deleted: boolean
      _active: boolean
      closed: boolean
    }>(
      `select number::int as number, title, _deleted, _active, _valid_to is not null as closed
       from test.issue order by number, _valid_from, _active`,
    )
    return rows.map((row) => {
      const state = row._active ? 'active' : 'closed'
      return `#${row.number} ${row.title}${row._deleted ? ' (deleted)' : ''} ${state}${row.closed === row._active ? ' (inconsistent)' : ''}`
    })
  }

  async function current(engine: Engine) {
    const rows = await duckdbOf(engine).rows<{ number: number; title: string; _deleted: boolean }>(
      `select number::int as number, title, _deleted from test.issue__current order by number`,
    )
    return rows.map((row) => `#${row.number} ${row.title}${row._deleted ? ' (deleted)' : ''}`)
  }

  const issue = (number: number, title: string) => ({ repository: 'acme/api', number, title })

  test('a change closes the previous version where the new one starts', async () => {
    const engine = await openWith(issues('incremental'), 'append_history')
    await sync(engine, records([issue(1, 'A'), issue(2, 'Two')]))
    await sync(engine, records([issue(1, 'B')]))
    await sync(engine, records([issue(1, 'C')]))
    expect(await versions(engine)).toEqual(['#1 A closed', '#1 B closed', '#1 C active', '#2 Two active'])
    expect(await current(engine)).toEqual(['#1 C', '#2 Two'])
    const [gap] = await duckdbOf(engine).rows<{ gaps: number }>(
      `select count(*)::int as gaps from test.issue closed
       where _valid_to is not null and not exists (
         select 1 from test.issue next
         where next.number = closed.number and next._valid_from = closed._valid_to)`,
    )
    expect(gap!.gaps).toBe(0)
  })

  test('a row read again unchanged adds no version', async () => {
    const engine = await openWith(issues('incremental'), 'append_history')
    await sync(engine, records([issue(1, 'A')]))
    const second = await sync(engine, records([issue(1, 'A')]))
    expect(await versions(engine)).toEqual(['#1 A active'])
    expect(second.changedTables).toEqual([])
  })

  test('a NULL value read again as a misfit adds a version that records the misfit', async () => {
    const stream = issues('incremental')
    const engine = await openWith(
      { ...stream, columns: { ...stream.columns, title: 'BIGINT' } },
      'append_history',
    )
    await sync(engine, records([{ repository: 'acme/api', number: 1 }]))
    await sync(engine, records([issue(1, 'abc')]))
    await sync(engine, records([issue(1, 'abc')]))
    const rows = await duckdbOf(engine).rows<{ title: unknown; errors: string | null; _active: boolean }>(
      `select title, _sync_errors as errors, _active from test.issue order by _valid_from, _active`,
    )
    expect(
      rows.map((row) => ({ ...row, errors: row.errors === null ? null : JSON.parse(row.errors) })),
    ).toEqual([
      { title: null, errors: null, _active: false },
      {
        title: null,
        errors: [{ column: 'title', value: 'abc', error: 'BIGINT: not a number' }],
        _active: true,
      },
    ])
  })

  test('a full read adds a deleted version for a row it no longer sees, __current hides it, and revival restores it', async () => {
    const engine = await openWith(issues('snapshot'), 'append_history')
    await sync(engine, records([issue(1, 'One'), issue(2, 'Two')]))
    await sync(engine, records([issue(1, 'One')]))
    expect(await current(engine)).toEqual(['#1 One'])
    expect(await versions(engine)).toEqual(['#1 One active', '#2 Two closed', '#2 Two (deleted) active'])
    await sync(engine, records([issue(1, 'One')]))
    await sync(engine, records([issue(1, 'One'), issue(2, 'Two')]))
    expect(await versions(engine)).toEqual([
      '#1 One active',
      '#2 Two closed',
      '#2 Two (deleted) closed',
      '#2 Two active',
    ])
    expect(await current(engine)).toEqual(['#1 One', '#2 Two'])
  })

  test('closing a version and adding the next share a transaction: a failure between them leaves neither', async () => {
    const engine = await openWith(issues('incremental'), 'append_history')
    await sync(engine, records([issue(1, 'A')]))
    const db = duckdbOf(engine)
    const transaction = db.transaction.bind(db)
    const insert = `insert into ${qualified('test', 'issue')} by name`
    db.transaction = (fn) =>
      transaction((conn) =>
        fn(
          new Proxy(conn, {
            get(target, property) {
              if (property !== 'run') return Reflect.get(target, property, target)
              return (sql: string, params?: never) => {
                if (sql.trimStart().startsWith(insert)) throw new Error('killed between close and insert')
                return target.run(sql, params)
              }
            },
          }),
        ),
      )
    const failed = await sync(engine, records([issue(1, 'B')]))
    db.transaction = transaction
    expect(failed.status).toBe('failed')
    expect(await versions(engine)).toEqual(['#1 A active'])

    await sync(engine, records([issue(1, 'B')]))
    expect(await versions(engine)).toEqual(['#1 A closed', '#1 B active'])
  })
})

describe('tombstones', () => {
  const tombstones = (list: Issue[]): ReadMessage => ({
    type: 'records',
    records: list.map((issue) => ({ ...issue, _deleted: true })),
  })

  test('a tombstone for a key the table has never seen lands as a deleted row', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, tombstones([{ repository: 'acme/api', number: 9, title: 'Archived' }]))
    expect(await issueRows(engine)).toEqual(['acme/api#9 Archived (deleted)'])
  })

  test('a tombstone marks a row deleted and drops its items; a later live record clears it', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([{ repository: 'acme/api', number: 1, title: 'One', labels: ['bug'] }]))
    await sync(engine, {
      type: 'records',
      records: [
        { repository: 'acme/api', number: 1, title: 'One', labels: [{ name: 'bug' }], _deleted: true },
      ],
    })
    expect(await issueRows(engine)).toEqual(['acme/api#1 One (deleted)'])
    expect(await labelRows(engine)).toEqual([])

    await sync(engine, records([{ repository: 'acme/api', number: 1, title: 'One', labels: ['bug'] }]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])
  })

  test('a tombstone that carries only the key marks the row deleted and keeps the values it had', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([{ repository: 'acme/api', number: 1, title: 'One' }]))
    await sync(engine, { type: 'records', records: [{ repository: 'acme/api', number: 1, _deleted: true }] })
    expect(await issueRows(engine)).toEqual(['acme/api#1 One (deleted)'])
  })

  test('a tombstone that carries only the key keeps the values of the record before it in the same commit, for a key the table never held', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(
      engine,
      records([{ repository: 'acme/api', number: 2, title: 'Warm' }]),
      { type: 'records', records: [{ repository: 'acme/api', number: 2, _deleted: true }] },
      records([{ repository: 'acme/api', number: 3, title: 'Mild' }]),
      { type: 'records', records: [{ repository: 'acme/api', number: 3, title: 'Mild, edited' }] },
      { type: 'records', records: [{ repository: 'acme/api', number: 3, _deleted: true }] },
    )
    expect(await issueRows(engine)).toEqual([
      'acme/api#2 Warm (deleted)',
      'acme/api#3 Mild, edited (deleted)',
    ])
  })

  test('a tombstone that carries only the key keeps the values of the record before it in the same commit, over the live row', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([{ repository: 'acme/api', number: 1, title: 'One' }]))
    await sync(engine, records([{ repository: 'acme/api', number: 1, title: 'One, edited' }]), {
      type: 'records',
      records: [{ repository: 'acme/api', number: 1, _deleted: true }],
    })
    expect(await issueRows(engine)).toEqual(['acme/api#1 One, edited (deleted)'])
  })

  test('two consecutive key-only tombstones after a live record in the same commit keep the live record’s values', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([{ repository: 'acme/api', number: 1, title: 'Earlier' }]))
    await sync(
      engine,
      records([
        { repository: 'acme/api', number: 1, title: 'One, edited' },
        { repository: 'acme/api', number: 2, title: 'Two, fresh' },
      ]),
      {
        type: 'records',
        records: [
          { repository: 'acme/api', number: 1, _deleted: true },
          { repository: 'acme/api', number: 1, _deleted: true },
          { repository: 'acme/api', number: 2, _deleted: true },
          { repository: 'acme/api', number: 2, _deleted: true },
        ],
      },
    )
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 One, edited (deleted)',
      'acme/api#2 Two, fresh (deleted)',
    ])
  })

  test('a live record clearing a column to null before a key-only tombstone in the same commit keeps null, not an earlier value', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([{ repository: 'acme/api', number: 1, title: 'Live' }]))
    await sync(
      engine,
      records([{ repository: 'acme/api', number: 1, title: 'Updated' }]),
      { type: 'records', records: [{ repository: 'acme/api', number: 1, title: null }] },
      {
        type: 'records',
        records: [
          { repository: 'acme/api', number: 1, _deleted: true },
          { repository: 'acme/api', number: 1, _deleted: true },
        ],
      },
    )
    expect(await issueRows(engine)).toEqual(['acme/api#1 null (deleted)'])
  })

  test('consecutive key-only tombstones on a live row with a null key component keep its values', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, {
      type: 'records',
      records: [{ repository: 'acme/api', number: null, title: 'Draft' }],
    })
    await sync(engine, {
      type: 'records',
      records: [
        { repository: 'acme/api', number: null, _deleted: true },
        { repository: 'acme/api', number: null, _deleted: true },
      ],
    })
    expect(await issueRows(engine)).toEqual(['acme/api#null Draft (deleted)'])
  })

  test('a key-only tombstone keeps a column the live table holds as a type no connector declares', async () => {
    const engine = await openWith({
      ...issues('incremental'),
      columns: { ...issues('incremental').columns, title: 'BIGINT' },
    })
    await sync(engine, {
      type: 'records',
      records: [
        { repository: 'acme/api', number: 1, title: 42, user: { login: 'ada' } },
        { repository: 'acme/api', number: 2, title: 7, user: { login: 'ada' } },
      ],
    })
    await duckdbOf(engine).write((conn) => conn.run(`alter table test.issue alter title type INTEGER`))
    await sync(engine, {
      type: 'records',
      records: [
        { repository: 'acme/api', number: 1, _deleted: true },
        { repository: 'acme/api', number: 1, _deleted: true },
        { repository: 'acme/api', number: 2, user: { login: 'bob' }, _deleted: true },
        { repository: 'acme/api', number: 3, _deleted: true },
      ],
    })
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 42 (deleted)',
      'acme/api#2 7 (deleted)',
      'acme/api#3 null (deleted)',
    ])
    const logins = await duckdbOf(engine).rows<{ number: number; user_login: string | null }>(
      `select number::int as number, user_login from test.issue order by number`,
    )
    expect(logins).toEqual([
      { number: 1, user_login: 'ada' },
      { number: 2, user_login: 'bob' },
      { number: 3, user_login: null },
    ])
  })

  test('a tombstone that carries only the key keeps the values of the record before it in a stream with a column named `next_seq`', async () => {
    const stream = issues('incremental')
    const engine = await openWith({
      ...stream,
      columns: { ...stream.columns, next_seq: 'BIGINT' },
      jsonSchema: {
        type: 'object',
        properties: { ...stream.jsonSchema?.properties, next_seq: { type: 'integer' } },
      },
    })
    await sync(
      engine,
      { type: 'records', records: [{ repository: 'acme/api', number: 2, title: 'Warm', next_seq: 7 }] },
      { type: 'records', records: [{ repository: 'acme/api', number: 2, _deleted: true }] },
    )
    expect(await issueRows(engine)).toEqual(['acme/api#2 Warm (deleted)'])
  })

  test('a tombstone and a live record for one key in one read: the last one wins', async () => {
    const engine = await openWith(issues('incremental'))
    const one = { repository: 'acme/api', number: 1, title: 'One' }
    const two = { repository: 'acme/api', number: 2, title: 'Two' }
    await sync(engine, records([one, two]), tombstones([one]), tombstones([two]), records([two]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One (deleted)', 'acme/api#2 Two'])
  })

  test('a full read that returned only tombstones counts as empty: nothing else is marked deleted', async () => {
    const engine = await openWith(issues('snapshot'))
    const one = { repository: 'acme/api', number: 1, title: 'One' }
    const two = { repository: 'acme/api', number: 2, title: 'Two' }
    await sync(engine, records([one, two]))
    const result = await sync(engine, tombstones([one]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One (deleted)', 'acme/api#2 Two'])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('the full read returned no live records')
  })

  test('in append_history a key revived after a tombstone gets a live version again', async () => {
    const engine = await openWith(issues('incremental'), 'append_history')
    const one = { repository: 'acme/api', number: 1, title: 'One' }
    await sync(engine, records([one]))
    await sync(engine, tombstones([one]))
    await sync(engine, records([one]))
    const rows = await duckdbOf(engine).rows<{ deleted: boolean; active: boolean }>(
      `select _deleted as deleted, _active as active from test.issue order by _valid_from, _active`,
    )
    expect(rows).toEqual([
      { deleted: false, active: false },
      { deleted: true, active: false },
      { deleted: false, active: true },
    ])
  })

  test('in append_history a tombstone adds a deleted version, and one already deleted adds none', async () => {
    const engine = await openWith(issues('incremental'), 'append_history')
    const one = { repository: 'acme/api', number: 1, title: 'One' }
    await sync(engine, records([one]))
    await sync(engine, tombstones([one]))
    await sync(engine, tombstones([one]))
    const rows = await duckdbOf(engine).rows<{ deleted: boolean; active: boolean }>(
      `select _deleted as deleted, _active as active from test.issue order by _valid_from`,
    )
    expect(rows).toEqual([
      { deleted: false, active: false },
      { deleted: true, active: true },
    ])
  })
})
