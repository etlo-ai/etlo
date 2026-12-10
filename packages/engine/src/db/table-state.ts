import { MODELS_SCHEMA } from '../shared/warehouse-names.ts'
import type { DuckDB } from './duckdb.ts'
import type { ColumnMisfits } from './meta/index.ts'
import { hashKey } from './revisions.ts'
import { ident, qualified } from './sql.ts'
import { ACTIVE_COLUMN, DELETED_COLUMN, ERRORS_COLUMN, SYNCED_AT_COLUMN } from './warehouse.ts'

function liveErrorFilter(has: ReadonlySet<string>): string {
  const live = [`${ident(ERRORS_COLUMN)} is not null`]
  if (has.has(DELETED_COLUMN)) live.push(`${ident(DELETED_COLUMN)} is distinct from true`)
  if (has.has(ACTIVE_COLUMN)) live.push(ident(ACTIVE_COLUMN))
  return live.join(' and ')
}

async function readColumnMisfits(
  db: DuckDB,
  schema: string,
  table: string,
  whereSql: string,
): Promise<ColumnMisfits[]> {
  const rows = await db.rows<{ column_name: string; misfit_rows: number }>(
    `select column_name, count(*)::integer as misfit_rows
     from (
       select unnest(list_distinct(json_extract_string(${ident(ERRORS_COLUMN)}, '$[*].column'))) as column_name
       from ${qualified(schema, table)}
       where ${whereSql}
     )
     group by column_name
     order by column_name`,
  )
  return rows.map((row) => ({ column: row.column_name, misfitRows: row.misfit_rows }))
}

export async function fingerprintTable(
  db: DuckDB,
  schema: string,
  table: string,
): Promise<{ rowCount: number; digest: string; misfits: ColumnMisfits[] }> {
  const columns = await db.rows<{ column_name: string; data_type: string }>(
    `select column_name, data_type from duckdb_columns()
     where database_name = current_database() and schema_name = $schema and table_name = $table order by column_index`,
    { schema, table },
  )
  const names = new Set(columns.map((column) => column.column_name))
  const hasSyncedAt = names.has(SYNCED_AT_COLUMN)
  const read = columns.filter((column) => column.column_name !== SYNCED_AT_COLUMN)
  const rows = hasSyncedAt
    ? `(select * exclude (${ident(SYNCED_AT_COLUMN)}) from ${qualified(schema, table)})`
    : qualified(schema, table)
  const checkMisfits = schema !== MODELS_SCHEMA && names.has(ERRORS_COLUMN)
  const whereSql = checkMisfits ? liveErrorFilter(names) : ''
  const errorCountSql = checkMisfits ? `, count(*) filter (where ${whereSql})::integer as error_rows` : ''
  const [current = { row_count: 0, digest: '0', error_rows: 0 }] = await db.rows<{
    row_count: number
    digest: string
    error_rows?: number
  }>(
    `select count(*) as row_count, coalesce(sum(hash(t)), 0)::varchar as digest${errorCountSql} from ${rows} t`,
  )
  const shape = read.map((column) => `${column.column_name} ${column.data_type}`)
  const digest = `${current.digest}/${hashKey(shape)}`
  const misfits =
    checkMisfits && (current.error_rows ?? 0) > 0 ? await readColumnMisfits(db, schema, table, whereSql) : []
  return { rowCount: current.row_count, digest, misfits }
}

export async function misfitsOfLiveRows(db: DuckDB, schema: string, table: string): Promise<ColumnMisfits[]> {
  const columns = await db.rows<{ column_name: string }>(
    `select column_name from duckdb_columns()
     where database_name = current_database() and schema_name = $schema and table_name = $table and column_name in ($errors, $deleted, $active)`,
    { schema, table, errors: ERRORS_COLUMN, deleted: DELETED_COLUMN, active: ACTIVE_COLUMN },
  )
  const has = new Set(columns.map((column) => column.column_name))
  if (!has.has(ERRORS_COLUMN)) return []
  return readColumnMisfits(db, schema, table, liveErrorFilter(has))
}
