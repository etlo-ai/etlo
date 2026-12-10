import type { DuckDBConnection } from '@duckdb/node-api'
import { STAGED_MODEL_PREFIX, THIS_PLACEHOLDER } from '../shared/model-checks.ts'
import { ident, literal, qualified } from './sql.ts'
import type { IncrementalPublishResult } from './table-delta.ts'

export const STAGED_TABLES_FILTER = `not (table_schema = 'models' and starts_with(table_name, ${literal(STAGED_MODEL_PREFIX)}))`

export function isStagedModelTable(schema: string, table: string) {
  return schema === 'models' && table.startsWith(STAGED_MODEL_PREFIX)
}

export function isStagedModelKey(tableKey: string) {
  return tableKey.startsWith(`models.${STAGED_MODEL_PREFIX}`)
}

export function stagedModelName(name: string) {
  if (name.startsWith(STAGED_MODEL_PREFIX)) {
    throw new Error(`Invalid model name "${name}": names starting with "${STAGED_MODEL_PREFIX}" are reserved`)
  }
  return `${STAGED_MODEL_PREFIX}${name}`
}

export function stagedPartitionName(name: string) {
  return `${stagedModelName(name)}__part`
}

export function stageModelSql(name: string, sql: string) {
  return `create or replace table ${qualified('models', stagedModelName(name))} as (${sql}\n)`
}

export function clusteredModelSql(sql: string, clusterColumn: string) {
  return `select * from (${sql}\n) as _etlo_cluster order by ${ident(clusterColumn)}`
}

export function stageIncrementalTableSql(stagedTable: string, sql: string, whereSql: string) {
  return `create or replace table ${qualified('models', stagedTable)} as (select * from (${sql}\n) as _etlo_inc where ${whereSql})`
}

export function stageIncrementalViewSql(name: string, whereSql: string) {
  const staged = qualified('models', stagedModelName(name))
  const live = qualified('models', name)
  const part = qualified('models', stagedPartitionName(name))
  return `create or replace view ${staged} as select * from ${live} where not coalesce(${whereSql}, false) union all by name select * from ${part}`
}

export function bindCheckThis(sql: string, modelName: string): string {
  const staged = qualified('models', stagedModelName(modelName))
  return sql.replace(THIS_PLACEHOLDER, staged).trim().replace(/;\s*$/, '')
}

export async function dropStagedModelOn(conn: DuckDBConnection, name: string) {
  const staged = stagedModelName(name)
  const part = stagedPartitionName(name)
  const reader = await conn.runAndReadAll(
    `select table_name, 'BASE TABLE' as table_type from duckdb_tables()
     where database_name = current_database()
       and schema_name = 'models'
       and table_name in (${literal(staged)}, ${literal(part)})
     union all
     select view_name as table_name, 'VIEW' as table_type from duckdb_views()
     where database_name = current_database()
       and schema_name = 'models'
       and view_name in (${literal(staged)}, ${literal(part)})`,
  )
  const rows = reader.getRowObjectsJson() as { table_name: string; table_type: string }[]
  for (const row of rows) {
    const kind = row.table_type === 'VIEW' ? 'view' : 'table'
    await conn.run(`drop ${kind} if exists ${qualified('models', row.table_name)}`)
  }
}

export async function publishStagedModelOn(conn: DuckDBConnection, name: string) {
  const staged = stagedModelName(name)
  await conn.run(`drop table if exists ${qualified('models', name)}`)
  await conn.run(`alter table ${qualified('models', staged)} rename to ${ident(name)}`)
}

async function schemasMatch(conn: DuckDBConnection, liveName: string, partName: string): Promise<boolean> {
  const reader = await conn.runAndReadAll(
    `select table_name, column_name, data_type from duckdb_columns()
     where database_name = current_database()
       and schema_name = 'models'
       and table_name in (${literal(liveName)}, ${literal(partName)})
     order by table_name, column_index`,
  )
  const rows = reader.getRowObjectsJson() as {
    table_name: string
    column_name: string
    data_type: string
  }[]
  const liveCols: string[] = []
  const partCols: string[] = []
  for (const row of rows) {
    const entry = `${row.column_name}\0${row.data_type}`
    if (row.table_name === liveName) liveCols.push(entry)
    else if (row.table_name === partName) partCols.push(entry)
  }
  return (
    liveCols.length > 0 &&
    liveCols.length === partCols.length &&
    liveCols.every((col, index) => col === partCols[index])
  )
}

async function partitionHashStats(
  conn: DuckDBConnection,
  sql: string,
): Promise<{ rowCount: number; digest: string }> {
  const reader = await conn.runAndReadAll(sql)
  const [row] = reader.getRowObjectsJson() as [{ row_count: string | number; digest: string }]
  return { rowCount: Number(row.row_count), digest: String(row.digest) }
}

export async function publishIncrementalModelOn(
  conn: DuckDBConnection,
  name: string,
  whereSql: string,
  hasChecks: boolean,
): Promise<IncrementalPublishResult> {
  const partName = hasChecks ? stagedPartitionName(name) : stagedModelName(name)
  if (!(await schemasMatch(conn, name, partName))) {
    await dropStagedModelOn(conn, name)
    return { kind: 'schema-mismatch' }
  }
  const live = qualified('models', name)
  const part = qualified('models', partName)
  const oldPart = await partitionHashStats(
    conn,
    `select count(*)::bigint as row_count, coalesce(sum(hash(t)), 0)::varchar as digest from ${live} t where ${whereSql}`,
  )
  const newPart = await partitionHashStats(
    conn,
    `select count(*)::bigint as row_count, coalesce(sum(hash(t)), 0)::varchar as digest from ${part} t`,
  )
  await conn.run(`delete from ${live} where ${whereSql}`)
  await conn.run(`insert into ${live} by name select * from ${part}`)
  if (hasChecks) await conn.run(`drop view if exists ${qualified('models', stagedModelName(name))}`)
  await conn.run(`drop table if exists ${part}`)
  return {
    kind: 'published',
    oldRowCount: oldPart.rowCount,
    oldDigest: oldPart.digest,
    newRowCount: newPart.rowCount,
    newDigest: newPart.digest,
  }
}

export async function sweepStagedModelsWith(
  rows: (sql: string) => Promise<{ table_name: string; table_type: string }[]>,
  write: <T>(fn: (conn: DuckDBConnection) => Promise<T>) => Promise<T>,
) {
  const found = await rows(
    `select table_name, 'BASE TABLE' as table_type from duckdb_tables()
     where database_name = current_database()
       and schema_name = 'models'
       and starts_with(table_name, ${literal(STAGED_MODEL_PREFIX)})
     union all
     select view_name as table_name, 'VIEW' as table_type from duckdb_views()
     where database_name = current_database()
       and schema_name = 'models'
       and starts_with(view_name, ${literal(STAGED_MODEL_PREFIX)})`,
  )
  if (found.length === 0) return []
  await write(async (conn) => {
    for (const row of found) {
      const kind = row.table_type === 'VIEW' ? 'view' : 'table'
      await conn.run(`drop ${kind} if exists ${qualified('models', row.table_name)}`)
    }
  })
  return found.map((row) => row.table_name)
}
