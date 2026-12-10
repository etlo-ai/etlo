import { describe, expect, test } from 'bun:test'
import { normalizeStream } from '@etlo/connector-sdk'
import { DuckDB } from '../db/duckdb.ts'
import { onceForAllTests } from '../testing/harness.ts'
import { writerRows } from './duckdb-destination-fixtures.ts'
import { issues } from './landing-fixtures.ts'
import { LandedTables, type LiveTypes } from './landed-table.ts'

const sharedDb = onceForAllTests(() => DuckDB.open(':memory:'))

async function freshDb() {
  const db = await sharedDb()
  await db.write(async (conn) => {
    await conn.run(
      'drop schema if exists test cascade; drop schema if exists _sync_stage cascade; create schema _sync_stage',
    )
    const temps = await conn.runAndReadAll(
      `select table_name from information_schema.tables where table_catalog = 'temp' and table_schema = 'main'`,
    )
    for (const row of temps.getRowObjectsJson() as { table_name: string }[]) {
      await conn.run(`drop table if exists temp.main."${row.table_name}"`)
    }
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

async function columnsOf(db: DuckDB, schema: string, table: string) {
  const rows = await db.rows<{ column_name: string; data_type: string }>(
    `select column_name, data_type from information_schema.columns
     where table_schema = $schema and table_name = $table order by ordinal_position`,
    { schema, table },
  )
  return rows.map((row) => `${row.column_name} ${row.data_type}`)
}

async function tempColumnsOf(db: DuckDB, table: string) {
  const rows = await db.write(async (conn) => {
    const reader = await conn.runAndReadAll(
      `select column_name, data_type from information_schema.columns
       where table_catalog = 'temp' and table_schema = 'main' and table_name = $table order by ordinal_position`,
      { table },
    )
    return reader.getRowObjectsJson() as { column_name: string; data_type: string }[]
  })
  return rows.map((row) => `${row.column_name} ${row.data_type}`)
}

async function createLive(db: DuckDB, tables: LandedTables) {
  await db.write(async (conn) => {
    await conn.run(`create schema if not exists test`)
    for (const table of tables.all) for (const statement of table.createLive) await conn.run(statement)
  })
}

describe('the tables made and appended through the landed tables', () => {
  test.each(['merge', 'append_history'] as const)(
    'in %s, a staged row of the stream’s own table and of a child holds each value in the column it was appended to',
    async (mode) => {
      const db = await freshDb()
      const tables = LandedTables.build(stream, mode)
      const [label] = tables.children
      expect(label).toBeDefined()
      const issue = {
        repository: 'etlo/etlo',
        number: 7,
        title: 'Crash',
        user_login: 'ada',
        _sync_errors: '["title"]',
      }
      await db.write(async (conn) => {
        for (const table of tables.all) await conn.run(table.createStage)
        await tables.own.append(
          conn,
          [issue, { repository: 'etlo/etlo', number: 8, _deleted: true }],
          (i) => 10 + i,
        )
        await label!.append(conn, [{ issue_repository: 'etlo/etlo', issue_number: 7, name: 'bug' }], () => 10)
      })

      expect(await writerRows(db, `select * from ${tables.own.stageSql} order by _sync_seq`)).toEqual([
        { ...issue, _synced_at: null, _deleted: null, _sync_seq: 10 },
        {
          repository: 'etlo/etlo',
          number: 8,
          title: null,
          user_login: null,
          _sync_errors: null,
          _synced_at: null,
          _deleted: true,
          _sync_seq: 11,
        },
      ])
      expect(await writerRows(db, `select * from ${label!.stageSql}`)).toEqual([
        {
          issue_repository: 'etlo/etlo',
          issue_number: 7,
          name: 'bug',
          _sync_errors: null,
          _synced_at: null,
          _sync_seq: 10,
        },
      ])
    },
  )

  test('a stage is a temp table on the writer connection, not a persistent table in _sync_stage', async () => {
    const db = await freshDb()
    const tables = LandedTables.build(stream, 'merge')
    await db.write(async (conn) => {
      for (const table of tables.all) await conn.run(table.createStage)
    })

    expect(await db.rows(`select table_name from duckdb_tables() where schema_name = '_sync_stage'`)).toEqual(
      [],
    )
    const tempTables = await db.write(async (conn) => {
      const reader = await conn.runAndReadAll(
        `select table_name from duckdb_tables() where database_name = 'temp' and schema_name = 'main' order by table_name`,
      )
      return reader.getRowObjectsJson()
    })
    expect(tempTables).toEqual([{ table_name: 'test.issue' }, { table_name: 'test.issue_label' }])
  })

  test('a stage holds the live table’s columns in the same order, then the seq', async () => {
    const db = await freshDb()
    const tables = LandedTables.build(stream, 'merge')
    await createLive(db, tables)
    await db.write(async (conn) => {
      for (const table of tables.all) await conn.run(table.createStage)
    })

    expect(await tempColumnsOf(db, 'test.issue')).toEqual([
      ...(await columnsOf(db, 'test', 'issue')),
      '_sync_seq BIGINT',
    ])
    expect(await tempColumnsOf(db, 'test.issue_label')).toEqual([
      ...(await columnsOf(db, 'test', 'issue_label')),
      '_sync_seq BIGINT',
    ])
  })

  test('the live tables in merge: the declared columns, then the runtime’s, `_deleted` on the stream’s own only', async () => {
    const db = await freshDb()
    await createLive(db, LandedTables.build(stream, 'merge'))

    expect(await columnsOf(db, 'test', 'issue')).toEqual([
      'repository VARCHAR',
      'number BIGINT',
      'title VARCHAR',
      'user_login VARCHAR',
      '_sync_errors JSON',
      '_synced_at TIMESTAMP',
      '_deleted BOOLEAN',
    ])
    expect(await columnsOf(db, 'test', 'issue_label')).toEqual([
      'issue_repository VARCHAR',
      'issue_number BIGINT',
      'name VARCHAR',
      '_sync_errors JSON',
      '_synced_at TIMESTAMP',
    ])
  })

  test.each(['merge', 'overwrite', 'append'] as const)(
    'the live tables in %s with deletes remove omit `_deleted`, while the stage keeps `_deleted` for tombstones',
    async (mode) => {
      const db = await freshDb()
      const tables = LandedTables.build(stream, mode, undefined, 'remove')
      await createLive(db, tables)
      await db.write(async (conn) => {
        for (const table of tables.all) await conn.run(table.createStage)
      })

      expect(await columnsOf(db, 'test', 'issue')).toEqual([
        'repository VARCHAR',
        'number BIGINT',
        'title VARCHAR',
        'user_login VARCHAR',
        '_sync_errors JSON',
        '_synced_at TIMESTAMP',
      ])
      expect(await tempColumnsOf(db, 'test.issue')).toContain('_deleted BOOLEAN')
    },
  )

  test('the live tables in append_history: the stream’s own holds each version’s validity, a child doesn’t', async () => {
    const db = await freshDb()
    await createLive(db, LandedTables.build(stream, 'append_history'))

    expect(await columnsOf(db, 'test', 'issue')).toEqual([
      'repository VARCHAR',
      'number BIGINT',
      'title VARCHAR',
      'user_login VARCHAR',
      '_sync_errors JSON',
      '_synced_at TIMESTAMP',
      '_deleted BOOLEAN',
      '_valid_from TIMESTAMP',
      '_valid_to TIMESTAMP',
      '_active BOOLEAN',
    ])
    expect(await columnsOf(db, 'test', 'issue_label')).toEqual([
      'issue_repository VARCHAR',
      'issue_number BIGINT',
      'name VARCHAR',
      '_sync_errors JSON',
      '_synced_at TIMESTAMP',
    ])
  })

  test('a live table of an older shape gains the columns it lacks and keeps the types of those it has, and a row from before `_deleted` reads not deleted', async () => {
    const db = await heldAsOtherTypes()
    await db.write((conn) => conn.run(`insert into test.issue values ('etlo/etlo', 7, 1, null, null)`))
    const tables = LandedTables.build(stream, 'merge', await liveTypes(db))
    await createLive(db, tables)

    expect(await columnsOf(db, 'test', 'issue')).toEqual([
      'repository VARCHAR',
      'number INTEGER',
      'title BIGINT',
      '_sync_errors JSON',
      '_synced_at TIMESTAMP',
      'user_login VARCHAR',
      '_deleted BOOLEAN',
    ])
    expect(await db.rows(`select number, _deleted from test.issue`)).toEqual([{ number: 7, _deleted: false }])
  })

  test('the seen table holds the stream’s key columns in the types they are stored as', async () => {
    const db = await freshDb()
    await db.write((conn) => conn.run(LandedTables.build(stream, 'merge').createSeen))

    expect(await columnsOf(db, '_sync_stage', 'test-seen.issue')).toEqual([
      'repository VARCHAR',
      'number BIGINT',
    ])
  })
})
