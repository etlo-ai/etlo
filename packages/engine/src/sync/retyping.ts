import type { DuckDBConnection } from '@duckdb/node-api'
import type { ColumnType, Misfit } from '@etlo/connector-sdk'
import { ident, literal, tempQualified } from '../db/sql.ts'
import { ERRORS_COLUMN } from './destination.ts'
import type { LandedTable } from './landed-table.ts'
import { appendStored, storedText, storedValue } from './stored-value.ts'
import { keyMisfitError, parentKeyTypedToNullError, typeValue, type TypedValue } from './typing.ts'

export interface Retyped {
  name: string
  from: ColumnType
  to: ColumnType
}

export interface HeldParentKey {
  column: string
  parentColumn: string
  heldAs: ColumnType
}

export interface RetypeOptions {
  namespace: string
  table: LandedTable
  retyped: Retyped[]
  parentKey: HeldParentKey[]
  carried?: string
}

const ROW_COLUMN = '_sync_row'

const RETYPE_WINDOW = 10_000n

const carriedName = (source: string, table: string) => `${source}-carried.${table}`
const retypedName = (source: string, table: string) => `${source}-retyped.${table}`
const numbersName = (source: string, table: string) => `${source}-numbers.${table}`

interface RetypedRow {
  row: bigint
  errors: string | null
  values: TypedValue[]
}

export async function retypeRows(conn: DuckDBConnection, options: RetypeOptions) {
  const { namespace, table, carried } = options
  if (carried === undefined) {
    await retypeInPlace(conn, options, table.stageTableName)
    return
  }
  const copyName = carriedName(namespace, table.layout.name)
  const copy = tempQualified(copyName)
  await conn.run(`create or replace temp table ${ident(copyName)} as ${carried}`)
  await retypeInPlace(conn, options, copyName)
  await conn.run(`insert into ${table.stageSql} by name select * from ${copy}`)
  await conn.run(`drop table ${copy}`)
}

async function retypeInPlace(
  conn: DuckDBConnection,
  { namespace, table, retyped, parentKey }: RetypeOptions,
  rows: string,
) {
  const source = tempQualified(rows)
  const typedName = retypedName(namespace, table.layout.name)
  const seqName = numbersName(namespace, table.layout.name)
  const numbers = tempQualified(seqName)
  const row = ident(ROW_COLUMN)
  await conn.run(createRetyped(typedName, retyped))
  // DuckDB: a table's own column named rowid hides its rowid pseudo-column.
  await conn.run(`create or replace temp sequence ${ident(seqName)}`)
  await conn.run(`alter table ${source} add column ${row} BIGINT default nextval(${literal(numbers)})`)
  const anyStored = retyped.map(({ name }) => `${ident(name)} is not null`).join(' or ')
  const bounds = await conn.runAndReadAll(
    `select min(${row})::varchar as first, max(${row})::varchar as last from ${source} where ${anyStored}`,
  )
  const [{ first, last }] = bounds.getRowObjectsJson() as [{ first: string | null; last: string | null }]
  const end = last === null ? -1n : BigInt(last)
  const ownKey = table.role === 'own' ? table.keyColumns : []
  // DuckDB: an appender's rows fail to flush or close while its connection holds an open streaming result.
  for (let start = BigInt(first ?? 0); start <= end; start += RETYPE_WINDOW) {
    const read = await conn.runAndReadAll(
      `${storedSelect(retyped, ownKey)} from ${source}
       where ${row} >= ${start} and ${row} < ${start + RETYPE_WINDOW} and (${anyStored})`,
    )
    const stored = read.getRowObjectsJson() as Record<string, string | null>[]
    const rowKeys = { table: table.layout.name, keyColumns: table.keyColumns, ownKey, parentKey }
    await appendRetyped(conn, typedName, stored, retyped, rowKeys)
  }
  await conn.run(`create or replace temp table ${ident(rows)} as ${withRetyped(rows, typedName, retyped)}`)
  await conn.run(`drop table ${tempQualified(typedName)}`)
  await conn.run(`drop sequence ${numbers}`)
}

function createRetyped(typedName: string, retyped: Retyped[]) {
  const columns: [string, string][] = [
    [ROW_COLUMN, 'BIGINT'],
    [ERRORS_COLUMN, 'VARCHAR'],
    ...retyped.map(({ name, to }): [string, string] => [name, to]),
  ]
  const definitions = columns.map(([name, type]) => `${ident(name)} ${type}`).join(', ')
  return `create or replace temp table ${ident(typedName)} (${definitions})`
}

function storedSelect(retyped: Retyped[], ownKey: readonly string[]) {
  const row = ident(ROW_COLUMN)
  const errors = ident(ERRORS_COLUMN)
  const columns = retyped.map(({ name, from }) => `${storedText(name, from)} as ${ident(name)}`)
  const notRetyped = ownKey.filter((key) => !retyped.some(({ name }) => name === key))
  const keyColumns = notRetyped.map((key) => `${ident(key)}::varchar as ${ident(key)}`)
  const list = [`${row}::varchar as ${row}`, `${errors}::varchar as ${errors}`, ...columns, ...keyColumns]
  return `select ${list.join(', ')}`
}

interface RowKeys {
  table: string
  keyColumns: readonly string[]
  ownKey: readonly string[]
  parentKey: HeldParentKey[]
}

async function appendRetyped(
  conn: DuckDBConnection,
  typedName: string,
  stored: Record<string, string | null>[],
  retyped: Retyped[],
  rowKeys: RowKeys,
) {
  const appender = await conn.createAppender(typedName, 'main', 'temp')
  try {
    for (const each of stored) {
      const { row, errors, values } = retypedRow(each, retyped, rowKeys)
      appender.appendBigInt(row)
      if (errors === null) appender.appendNull()
      else appender.appendVarchar(errors)
      for (const [i, { typed }] of values.entries()) {
        const target = retyped[i]
        if (target) appendStored(appender, target.to, typed)
      }
      appender.endRow()
    }
    appender.flushSync()
  } catch (error) {
    appender.clear()
    throw error
  } finally {
    appender.closeSync()
  }
}

function withRetyped(rows: string, typedName: string, retyped: Retyped[]) {
  const row = ident(ROW_COLUMN)
  const errors = ident(ERRORS_COLUMN)
  const replaced = retyped.map(({ name }) => `r.${ident(name)} as ${ident(name)}`)
  return `select s.* exclude (${row}) replace (${replaced.join(', ')},
       case when r.${row} is null then s.${errors} else r.${errors}::JSON end as ${errors})
     from ${tempQualified(rows)} s left join ${tempQualified(typedName)} r on s.${row} = r.${row}
     order by s.${row}`
}

function retypedNullKeyError(ownKey: readonly string[]) {
  return new Error(
    `A row's key (${ownKey.join(', ')}) is null in the column types its table holds: its values are ones those ` +
      "types take as none, such as '' outside a text column. Without a key the row would merge with every other " +
      'keyless one into a single row, so the stream stopped and its tables keep what they had. The row was typed ' +
      'again because this read skipped part of the stream, so a changed mode landed in the old one. ' +
      'Declare the key as the type its table holds, or sync the stream once in overwrite mode with nothing ' +
      'skipped (fix what made the read skip it), which rebuilds its tables from rows read in the declared types.',
  )
}

function heldByParent({ parentColumn, heldAs }: HeldParentKey, value: unknown) {
  return typeValue(parentColumn, value, heldAs, 'key').typed !== null
}

function retypedRow(
  stored: Record<string, string | null>,
  retyped: Retyped[],
  { table, keyColumns, ownKey, parentKey }: RowKeys,
): RetypedRow {
  const values = retyped.map(({ name, from, to }) => {
    const text = stored[name]
    const value = text === null || text === undefined ? null : storedValue(text, from)
    const typed = typeValue(name, value, to, keyColumns.includes(name) ? 'key' : 'value')
    if (typed.misfit && keyColumns.includes(name)) throw keyMisfitError(typed.misfit, to, value)
    const parent = parentKey.find(({ column }) => column === name)
    if (parent && typed.typed === null && heldByParent(parent, value)) {
      throw parentKeyTypedToNullError({ table, column: name, type: to }, parent.parentColumn, value)
    }
    return typed
  })
  const typedKey = (key: string) => {
    const i = retyped.findIndex(({ name }) => name === key)
    return i >= 0 ? values[i]?.typed : stored[key]
  }
  const hadKey = ownKey.some((key) => stored[key] !== null)
  if (hadKey && ownKey.every((key) => typedKey(key) === null)) throw retypedNullKeyError(ownKey)
  const held = stored[ERRORS_COLUMN]
  const misfits: Misfit[] = held ? JSON.parse(held) : []
  for (const { misfit } of values) if (misfit) misfits.push(misfit)
  const rowNumber = stored[ROW_COLUMN]
  if (rowNumber === null || rowNumber === undefined) {
    throw new Error(`Retyped row in ${table} is missing ${ROW_COLUMN}`)
  }
  return {
    row: BigInt(rowNumber),
    errors: misfits.length > 0 ? JSON.stringify(misfits) : null,
    values,
  }
}
