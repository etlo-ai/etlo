import { describe, expect, test } from 'bun:test'
import { normalizeStream } from '@etlo/connector-sdk'
import { DuckDB } from '../db/duckdb.ts'
import { onceForAllTests } from '../testing/harness.ts'
import { writerRows } from './duckdb-destination-fixtures.ts'
import { issues } from './landing-fixtures.ts'
import type { PartitionColumns, TypedRecord } from './destination.ts'
import { LandedTables, type LiveTypes } from './landed-table.ts'

const sharedDb = onceForAllTests(() => DuckDB.open(':memory:'))

async function freshDb() {
  const db = await sharedDb()
  await db.write(async (conn) => {
    await conn.run(
      'drop schema if exists test cascade; drop schema if exists _sync_stage cascade; create schema _sync_stage',
    )
  })
  return db
}

const stream = { layout: normalizeStream(issues('incremental')), namespace: 'test' }

async function liveTypes(db: DuckDB): Promise<LiveTypes> {
  const rows = await db.rows<{ table_name: string; column_name: string; data_type: string }>(
    `select table_name, column_name, data_type from information_schema.columns where table_schema = 'test'`,
  )
  const live = new Map<string, Map<string, string>>()
  for (const row of rows) {
    const columns = live.get(row.table_name) ?? new Map<string, string>()
    live.set(row.table_name, columns.set(row.column_name, row.data_type))
  }
  return live
}

async function heldAsOtherTypes() {
  const db = await freshDb()
  await db.write(async (conn) => {
    await conn.run(`create schema test`)
    await conn.run(
      `create table test.issue (repository VARCHAR, number INTEGER, title BIGINT, _sync_errors JSON, _synced_at TIMESTAMP)`,
    )
  })
  return db
}

describe('landed tables', () => {
  test('built from the live tables, a column held as another type keeps it, with a warning naming it', async () => {
    const db = await heldAsOtherTypes()
    const tables = LandedTables.build(stream, 'merge', await liveTypes(db))

    expect(tables.named('issue').columns).toEqual([
      ['repository', 'VARCHAR'],
      ['number', 'BIGINT'],
      ['title', 'BIGINT'],
      ['user_login', 'VARCHAR'],
    ])
    expect(tables.named('issue_label').columns).toEqual([
      ['issue_repository', 'VARCHAR'],
      ['issue_number', 'BIGINT'],
      ['name', 'VARCHAR'],
    ])
    expect(tables.warnings).toEqual([
      'issue.title: the connector now declares VARCHAR, but the table holds the column as BIGINT from an ' +
        "earlier sync, so a value that isn't BIGINT is stored as NULL and listed in _sync_errors. To store it as " +
        'VARCHAR, sync the stream once in overwrite mode, which rebuilds its tables.',
    ])
  })

  test('a column held as a type no connector declares keeps its declared type, left to the insert’s cast', async () => {
    const db = await heldAsOtherTypes()
    const tables = LandedTables.build(stream, 'merge', await liveTypes(db))

    expect(tables.own.columns.find(([name]) => name === 'number')).toEqual(['number', 'BIGINT'])
    expect(tables.own.liveType('number')).toBe('INTEGER')
    expect(tables.warnings.filter((warning) => warning.startsWith('issue.number'))).toEqual([])
  })

  test('a child’s parent-key columns take the types its parent’s key columns are stored as, not the declared ones', async () => {
    const db = await freshDb()
    await db.write(async (conn) => {
      await conn.run(`create schema test`)
      await conn.run(
        `create table test.issue (repository VARCHAR, number VARCHAR, title VARCHAR, _sync_errors JSON, _synced_at TIMESTAMP)`,
      )
    })
    const tables = LandedTables.build(stream, 'merge', await liveTypes(db))

    expect(tables.named('issue_label').columns).toEqual([
      ['issue_repository', 'VARCHAR'],
      ['issue_number', 'VARCHAR'],
      ['name', 'VARCHAR'],
    ])
    expect(tables.warnings.filter((warning) => warning.startsWith('issue_label'))).toEqual([])
  })

  test('each table knows its role: the stream’s own or a child', () => {
    const tables = LandedTables.build(stream, 'merge')

    expect(tables.own.layout.name).toBe('issue')
    expect(tables.own.role).toBe('own')
    expect(tables.children.map((child) => [child.layout.name, child.role])).toEqual([
      ['issue_label', 'child'],
    ])
    expect(tables.all.map((table) => table.role)).toEqual(['own', 'child'])
  })

  test('built for new tables, every column has its declared type', () => {
    const tables = LandedTables.build(stream, 'merge')

    expect(tables.named('issue').columns).toEqual([
      ['repository', 'VARCHAR'],
      ['number', 'BIGINT'],
      ['title', 'VARCHAR'],
      ['user_login', 'VARCHAR'],
    ])
  })

  test('built before the stream has tables, every column has its declared type', async () => {
    const db = await freshDb()
    const tables = LandedTables.build(stream, 'merge', await liveTypes(db))

    expect(tables.named('issue').columns).toEqual(LandedTables.build(stream, 'merge').named('issue').columns)
    expect(tables.warnings).toEqual([])
  })

  test('nothing about a table changes after it is built, whatever the live table holds later', async () => {
    const db = await heldAsOtherTypes()
    const tables = LandedTables.build(stream, 'merge', await liveTypes(db))
    await db.write((conn) => conn.run(`alter table test.issue alter title type DOUBLE`))
    LandedTables.build(stream, 'merge', await liveTypes(db))

    expect(tables.named('issue').columns.find(([name]) => name === 'title')).toEqual(['title', 'BIGINT'])
  })

  test('a table the stream doesn’t write is refused with the ones it does', () => {
    const tables = LandedTables.build(stream, 'merge')

    expect(() => tables.named('issues').columns).toThrow(
      'The stream issue writes no table named issues: ask for one of issue, issue_label.',
    )
  })
})

async function createLive(db: DuckDB, tables: LandedTables) {
  await db.write(async (conn) => {
    await conn.run(`create schema if not exists test`)
    for (const table of tables.all) for (const statement of table.createLive) await conn.run(statement)
  })
}

const staged = (number: number | null, title: string | null, more: TypedRecord = {}): TypedRecord => ({
  repository: 'etlo/etlo',
  number,
  title,
  user_login: 'ada',
  ...more,
})

async function landed(db: DuckDB, tables: LandedTables, issues: TypedRecord[], labels: TypedRecord[] = []) {
  await createLive(db, tables)
  const [label] = tables.children
  expect(label).toBeDefined()
  await db.write(async (conn) => {
    for (const table of tables.all) await conn.run(table.createStage)
    await tables.own.append(conn, issues, (i) => i)
    await label!.append(conn, labels, () => 0)
    for (const table of tables.all) {
      await conn.run(`insert into ${table.liveSql} by name select ${table.asLive} from ${table.stageSql}`)
      await conn.run(`delete from ${table.stageSql}`)
    }
  })
}

describe('rows matched and compared through the landed tables', () => {
  test('a staged row lands as a live one: without the seq, stamped, not deleted unless a tombstone', async () => {
    const db = await freshDb()
    await landed(
      db,
      LandedTables.build(stream, 'merge'),
      [staged(7, 'Crash'), staged(8, null, { _deleted: true })],
      [{ issue_repository: 'etlo/etlo', issue_number: 7, name: 'bug' }],
    )

    expect(
      await db.rows(
        `select number, title, _deleted, _synced_at is not null as stamped from test.issue order by number`,
      ),
    ).toEqual([
      { number: 7, title: 'Crash', _deleted: false, stamped: true },
      { number: 8, title: null, _deleted: true, stamped: true },
    ])
    expect(await db.rows(`select name, _synced_at is not null as stamped from test.issue_label`)).toEqual([
      { name: 'bug', stamped: true },
    ])
  })

  test('in append_history, a staged row lands as the active version, valid from when it was stamped', async () => {
    const db = await freshDb()
    await landed(db, LandedTables.build(stream, 'append_history'), [staged(7, 'Crash')])

    expect(
      await db.rows(`select number, _valid_from = _synced_at as opened, _valid_to, _active from test.issue`),
    ).toEqual([{ number: 7, opened: true, _valid_to: null, _active: true }])
  })

  test('the key match pairs a child’s rows with their parent by its parent-key columns, a null key with itself', async () => {
    const db = await freshDb()
    const tables = LandedTables.build(stream, 'merge')
    const [label] = tables.children
    expect(label).toBeDefined()
    await landed(
      db,
      tables,
      [staged(7, 'Crash'), staged(8, 'Slow'), staged(null, 'Keyless')],
      [
        { issue_repository: 'etlo/etlo', issue_number: 7, name: 'bug' },
        { issue_repository: 'etlo/etlo', issue_number: 7, name: 'p1' },
        { issue_repository: 'etlo/etlo', issue_number: null, name: 'triage' },
      ],
    )

    expect(
      await db.rows(
        `select t.title, c.name from test.issue t join test.issue_label c on ${label!.keyMatch('c', 't')}
         order by t.title, c.name`,
      ),
    ).toEqual([
      { title: 'Crash', name: 'bug' },
      { title: 'Crash', name: 'p1' },
      { title: 'Keyless', name: 'triage' },
    ])
    expect(
      await db.rows(
        `select a.title as a, b.title as b from test.issue a join test.issue b on ${tables.own.keyMatch('a', 'b')}
         order by a.title`,
      ),
    ).toEqual([
      { a: 'Crash', b: 'Crash' },
      { a: 'Keyless', b: 'Keyless' },
      { a: 'Slow', b: 'Slow' },
    ])
  })

  test('the content check tells a live row from a staged one by a misfit or by `_deleted`, and nothing else', async () => {
    const db = await freshDb()
    const tables = LandedTables.build(stream, 'merge')
    const { own } = tables
    await landed(db, tables, [staged(1, null), staged(2, null), staged(3, 'Crash')])
    const misfit = JSON.stringify([{ column: 'title', value: 'abc', error: 'BIGINT: not a number' }])
    await db.write((conn) =>
      own.append(
        conn,
        [staged(1, null), staged(2, null, { _sync_errors: misfit }), staged(3, 'Crash', { _deleted: true })],
        (i) => 10 + i,
      ),
    )

    expect(
      await writerRows(
        db,
        `select s.number, ${own.sameContent('t', 'live', 's')} as same
         from test.issue t join ${own.stageSql} s on ${own.keyMatch('t', 's')} order by s.number`,
      ),
    ).toEqual([
      { number: 1, same: true },
      { number: 2, same: false },
      { number: 3, same: false },
    ])
  })

  test('the content check casts a staged value to a live column held as a type no connector declares', async () => {
    const db = await freshDb()
    const declared = issues('incremental')
    const doubled = {
      layout: normalizeStream({ ...declared, columns: { ...declared.columns, title: 'DOUBLE' } }),
      namespace: 'test',
    }
    await db.write(async (conn) => {
      await conn.run(`create schema test`)
      await conn.run(
        `create table test.issue (repository VARCHAR, number BIGINT, title FLOAT, user_login VARCHAR,
         _sync_errors JSON, _synced_at TIMESTAMP, _deleted BOOLEAN)`,
      )
      await conn.run(`insert into test.issue values ('etlo/etlo', 1, 0.1, 'ada', null, now(), false)`)
    })
    const tables = LandedTables.build(doubled, 'merge', await liveTypes(db))
    const { own } = tables
    await db.write(async (conn) => {
      await conn.run(own.createStage)
      await own.append(conn, [{ repository: 'etlo/etlo', number: 1, title: 0.1, user_login: 'ada' }], () => 0)
    })

    expect(
      await writerRows(
        db,
        `select ${own.sameContent('t', 'live', 's')} as same
         from test.issue t join ${own.stageSql} s on ${own.keyMatch('t', 's')}`,
      ),
    ).toEqual([{ same: true }])
  })
})

describe('partitions and retyped columns in the landed tables', () => {
  test('a partition’s values match its columns in the types they are stored as, a value of another type no row', async () => {
    const db = await freshDb()
    const tables = LandedTables.build(stream, 'merge')
    await landed(db, tables, [
      staged(7, 'Crash'),
      staged(8, 'Slow'),
      staged(9, 'Typo', { repository: 'etlo/web' }),
    ])

    const partitions: PartitionColumns[] = [
      { repository: 'etlo/etlo', number: '7' },
      { repository: 'etlo/web' },
      { number: 'eight' },
    ]
    expect(
      await db.rows(
        `select number from test.issue t where ${tables.own.inPartitions(partitions, 't')} order by number`,
      ),
    ).toEqual([{ number: 7 }, { number: 9 }])
  })

  test('in a live table of an older shape, partitions by a column it lacks are left out, and none leaves no condition', async () => {
    const db = await heldAsOtherTypes()
    await db.write((conn) =>
      conn.run(
        `insert into test.issue values ('etlo/etlo', 7, 12, null, now()), ('etlo/etlo', 8, 13, null, now())`,
      ),
    )
    const { own } = LandedTables.build(stream, 'overwrite')
    const live = (await liveTypes(db)).get('issue')
    expect(live).toBeDefined()

    const partitions = own.inPartitions([{ number: '7' }, { user_login: 'ada' }], 't', live!)
    expect(partitions).toBeDefined()
    expect(await db.rows(`select number from test.issue t where ${partitions}`)).toEqual([{ number: 7 }])
    expect(own.inPartitions([{ user_login: 'ada' }], 't', live!)).toBeUndefined()
  })

  test('tables built from the live ones say which columns they store as another type than new tables', async () => {
    const db = await heldAsOtherTypes()
    const tables = LandedTables.build(stream, 'merge', await liveTypes(db))
    const declared = LandedTables.build(stream, 'merge')

    expect(tables.all.map((table) => table.retypedFrom(declared.named(table.layout.name)))).toEqual([
      [{ name: 'title', from: 'VARCHAR', to: 'BIGINT' }],
      [],
    ])
  })
})
