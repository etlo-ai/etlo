import type { DuckDBConnection } from '@duckdb/node-api'
import { ROLLUP_SCHEMA } from '../shared/warehouse-names.ts'
import { ident, literal, qualified } from './sql.ts'

export type ReplaceRollupOutcome =
  | { readonly kind: 'published'; readonly rowCount: number }
  | { readonly kind: 'exceeded-cap'; readonly rowCount: number }

const SAFE_TABLE_NAME = /^[a-z0-9_]+$/

function assertRollupTableName(name: string): void {
  if (!SAFE_TABLE_NAME.test(name) || name.startsWith('__stage_')) {
    throw new Error(`Invalid rollup table name "${name}"`)
  }
}

function stagedRollupTable(name: string): string {
  return `__stage_${name}`
}

async function countRowsOn(conn: DuckDBConnection, table: string): Promise<number> {
  const reader = await conn.runAndReadAll(
    `select count(*)::bigint as n from ${qualified(ROLLUP_SCHEMA, table)}`,
  )
  try {
    const row = reader.getRowObjectsJson()[0] as { n?: number | string } | undefined
    return Number(row?.n ?? 0)
  } finally {
    reader.closeSync()
  }
}

async function stageRollupOn(
  conn: DuckDBConnection,
  table: string,
  selectSql: string,
  maxRows: number,
): Promise<ReplaceRollupOutcome> {
  assertRollupTableName(table)
  const staged = stagedRollupTable(table)
  const stagedRef = qualified(ROLLUP_SCHEMA, staged)
  await conn.run(`create schema if not exists ${ident(ROLLUP_SCHEMA)}`)
  await conn.run(`drop table if exists ${stagedRef}`)
  await conn.run(`create table ${stagedRef} as select * from (\n${selectSql}\n) as _r limit ${maxRows + 1}`)
  const rowCount = await countRowsOn(conn, staged)
  if (rowCount > maxRows) {
    await conn.run(`drop table if exists ${stagedRef}`)
    return { kind: 'exceeded-cap', rowCount }
  }
  return { kind: 'published', rowCount }
}

async function publishStagedRollupOn(conn: DuckDBConnection, table: string): Promise<void> {
  assertRollupTableName(table)
  const stagedRef = qualified(ROLLUP_SCHEMA, stagedRollupTable(table))
  const liveRef = qualified(ROLLUP_SCHEMA, table)
  await conn.run(`drop table if exists ${liveRef}`)
  await conn.run(`alter table ${stagedRef} rename to ${ident(table)}`)
}

async function dropStagedRollupOn(conn: DuckDBConnection, table: string): Promise<void> {
  assertRollupTableName(table)
  await conn.run(`drop table if exists ${qualified(ROLLUP_SCHEMA, stagedRollupTable(table))}`)
}

export async function replaceRollupWith(args: {
  assertSelect: (sql: string) => Promise<void>
  write: <T>(fn: (conn: DuckDBConnection) => Promise<T>) => Promise<T>
  transaction: <T>(fn: (conn: DuckDBConnection) => Promise<T>) => Promise<T>
  withTimeout: <T>(conn: DuckDBConnection, fn: () => Promise<T>) => Promise<T>
  table: string
  selectSql: string
  maxRows: number
}): Promise<ReplaceRollupOutcome> {
  await args.assertSelect(args.selectSql)
  const staged = await args.write(async (conn) => {
    try {
      return await args.withTimeout(conn, () => stageRollupOn(conn, args.table, args.selectSql, args.maxRows))
    } catch (error) {
      await dropStagedRollupOn(conn, args.table).catch(() => {})
      throw error
    }
  })
  if (staged.kind === 'exceeded-cap') return staged
  await args.transaction((conn) => publishStagedRollupOn(conn, args.table))
  return staged
}

export async function patchRollupOn(
  conn: DuckDBConnection,
  table: string,
  deleteWhereSql: string,
  insertSelectSql: string,
): Promise<{ rowCount: number }> {
  assertRollupTableName(table)
  const liveRef = qualified(ROLLUP_SCHEMA, table)
  await conn.run(`delete from ${liveRef} where ${deleteWhereSql}`)
  await conn.run(`insert into ${liveRef}\n${insertSelectSql}`)
  const rowCount = await countRowsOn(conn, table)
  return { rowCount }
}

export async function listRollupTablesWith(
  query: (sql: string) => Promise<{ table_name: string }[]>,
): Promise<Set<string>> {
  const rows = await query(
    `select table_name from duckdb_tables()
     where database_name = current_database()
       and schema_name = ${literal(ROLLUP_SCHEMA)}`,
  )
  return new Set(rows.map((row) => row.table_name))
}

export async function sweepRollupsWith(
  query: (sql: string) => Promise<{ table_name: string }[]>,
  write: (fn: (conn: DuckDBConnection) => Promise<void>) => Promise<void>,
  keepTables: readonly string[],
): Promise<string[]> {
  const existing = await listRollupTablesWith(query)
  const keep = new Set(keepTables)
  const stale = [...existing].filter((name) => !keep.has(name))
  if (stale.length === 0) return []
  await write(async (conn) => {
    for (const name of stale) {
      await conn.run(`drop table if exists ${qualified(ROLLUP_SCHEMA, name)}`)
    }
  })
  return stale
}
