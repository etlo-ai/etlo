import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, onCleanup, onceForAllTests } from '../testing/harness.ts'
import { DuckDB } from './duckdb.ts'
import { ident, literal, qualified } from './sql.ts'

afterEach(cleanup)

const PROBE_SCHEMA = 'probe'

const sharedDb = onceForAllTests(async () => {
  const db = await DuckDB.open(':memory:')
  onCleanup(() => db.close())
  await db.write((conn) => conn.run(`create table main.t (x int); create schema ${PROBE_SCHEMA}`))
  return db
})

async function warehouse() {
  const db = await sharedDb()
  await db.write((conn) =>
    conn.run(`drop schema if exists ${PROBE_SCHEMA} cascade; create schema ${PROBE_SCHEMA}`),
  )
  return db
}

async function sentinelSurvives(db: DuckDB) {
  const found = await db.rows(
    `select table_name from information_schema.tables where table_schema = 'main' and table_name = 't'`,
  )
  return found.length === 1
}

async function tablesIn(db: DuckDB, schema: string) {
  const found = await db.rows<{ table_name: string }>(
    'select table_name from information_schema.tables where table_schema = $schema order by table_name',
    { schema },
  )
  return found.map((row) => row.table_name)
}

interface Case {
  name: string
  input: string
}

const literals: Case[] = [
  { name: 'a plain string', input: 'deals' },
  { name: 'the empty string', input: '' },
  { name: 'a lone quote', input: "'" },
  { name: 'two quotes', input: "''" },
  { name: 'an apostrophe inside a word', input: "it's" },
  { name: 'a classic injection that drops a table', input: "x'; drop table t; --" },
  { name: 'a backslash, which DuckDB does not treat as an escape', input: '\\' },
  { name: 'a backslash before a quote', input: "\\'" },
  { name: 'a newline and a tab', input: 'line one\nline\ttwo' },
  { name: 'a line comment opener', input: '-- not a comment' },
  { name: 'a block comment opener and closer', input: '/* not */ a comment' },
  { name: 'non-ASCII letters and an emoji', input: 'Ærøskøbing 🦆' },
  { name: 'a positional placeholder', input: '$1' },
  { name: 'a question-mark placeholder', input: '?' },
  { name: 'a named placeholder', input: '$schema' },
]

describe('literal', () => {
  for (const { name, input } of literals) {
    test(`round-trips ${name}`, async () => {
      const db = await warehouse()
      const rows = await db.rows(`select ${literal(input)} as v`)
      expect(rows).toStrictEqual([{ v: input }])
      expect(await sentinelSurvives(db)).toBe(true)
    })
  }

  test('refuses a NUL byte rather than truncating the value', async () => {
    const db = await warehouse()
    const rows = db.rows(`select ${literal("a\0'; drop table t; --")} as v`)
    await expect(rows).rejects.toThrow('unterminated string literal')
    expect(await sentinelSurvives(db)).toBe(true)
  })
})

const identifiers: Case[] = [
  { name: 'a lone double quote', input: '"' },
  { name: 'a double quote inside a name', input: 'a"b' },
  { name: 'an injection that drops a table', input: 'x" ; drop table t; --' },
  { name: 'a dot, which stays one identifier rather than schema.table', input: 'a.b' },
  { name: 'spaces', input: 'deal stages by owner' },
  { name: 'upper case', input: 'DEALS' },
  { name: 'mixed case', input: 'Deals' },
  { name: 'a reserved word', input: 'select' },
  { name: 'a single quote', input: "it's" },
  { name: 'non-ASCII letters and an emoji', input: 'Ærøskøbing 🦆' },
]

describe('ident', () => {
  for (const { name, input } of identifiers) {
    test(`round-trips ${name} as a table name`, async () => {
      const db = await warehouse()
      const table = qualified(PROBE_SCHEMA, input)
      await db.write((conn) => conn.run(`create table ${table} (x int); insert into ${table} values (42)`))
      expect(await tablesIn(db, PROBE_SCHEMA)).toEqual([input])
      expect(await db.rows(`select * from ${table}`)).toStrictEqual([{ x: 42 }])
      expect(await sentinelSurvives(db)).toBe(true)
    })
  }

  test('keeps the case of a name, which DuckDB then matches case-insensitively', async () => {
    const db = await warehouse()
    await db.write((conn) => conn.run(`create table ${qualified(PROBE_SCHEMA, 'Deals')} (x int)`))
    expect(await tablesIn(db, PROBE_SCHEMA)).toEqual(['Deals'])
    expect(await db.rows(`select * from ${PROBE_SCHEMA}.deals`)).toEqual([])
    const second = db.write((conn) => conn.run(`create table ${qualified(PROBE_SCHEMA, 'deals')} (x int)`))
    await expect(second).rejects.toThrow('already exists')
  })

  test('refuses a NUL byte in a name rather than truncating it', async () => {
    const db = await warehouse()
    const created = db.write((conn) =>
      conn.run(`create table ${qualified(PROBE_SCHEMA, 'a\0" (x int); drop table t; --')} (x int)`),
    )
    await expect(created).rejects.toThrow('unterminated quoted identifier')
    expect(await tablesIn(db, PROBE_SCHEMA)).toEqual([])
    expect(await sentinelSurvives(db)).toBe(true)
  })
})

describe('qualified', () => {
  test('resolves a schema and a table that both hold quotes and dots to that one table', async () => {
    const db = await warehouse()
    const schema = 'we"ird.schema'
    const table = qualified(schema, 'odd".table')
    await db.write((conn) =>
      conn.run(
        `create schema ${ident(schema)}; create table ${table} (x int); insert into ${table} values (7)`,
      ),
    )
    expect(await tablesIn(db, schema)).toEqual(['odd".table'])
    expect(await db.rows(`select * from ${table}`)).toStrictEqual([{ x: 7 }])
  })

  test('keeps table a.b in schema s apart from table b in schema s.a', async () => {
    const db = await warehouse()
    const first = qualified('s', 'a.b')
    const second = qualified('s.a', 'b')
    await db.write((conn) =>
      conn.run(`
        create schema ${ident('s')};
        create schema ${ident('s.a')};
        create table ${first} (which varchar);
        create table ${second} (which varchar);
        insert into ${first} values ('first');
        insert into ${second} values ('second');
      `),
    )
    expect(await tablesIn(db, 's')).toEqual(['a.b'])
    expect(await tablesIn(db, 's.a')).toEqual(['b'])
    expect(await db.rows(`select which from ${first}`)).toStrictEqual([{ which: 'first' }])
    expect(await db.rows(`select which from ${second}`)).toStrictEqual([{ which: 'second' }])
  })
})
