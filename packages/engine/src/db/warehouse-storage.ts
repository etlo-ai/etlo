import type { DuckDBConnection } from '@duckdb/node-api'
import { ROLLUP_SCHEMA, STAGE_SCHEMA, SYNC_SCHEMA } from '../shared/warehouse-names.ts'
import { STAGED_TABLES_FILTER } from './model-staging.ts'
import { literal, qualified } from './sql.ts'

export interface ColumnClusterState {
  rowGroups: number
  overlaps: number
  sorted: boolean
}

export interface TableStorageClustering {
  table: string
  rowGroups: number
  columns: ReadonlyMap<string, ColumnClusterState>
}

interface ValidatedTable {
  schema: string
  table: string
  key: string
  sortableColumns: string[]
}

const INTERNAL_SCHEMAS = [SYNC_SCHEMA, STAGE_SCHEMA, ROLLUP_SCHEMA, 'information_schema', 'pg_catalog']
const SORTABLE_EXACT_TYPES = new Set(['DATE', 'BIGINT', 'INTEGER', 'VARCHAR'])

function isSortableType(dataType: string): boolean {
  const upper = dataType.trim().toUpperCase()
  return SORTABLE_EXACT_TYPES.has(upper) || upper.startsWith('TIMESTAMP')
}

async function listValidatedTables(conn: DuckDBConnection): Promise<Map<string, ValidatedTable>> {
  const stagedFilter = STAGED_TABLES_FILTER.replaceAll('table_schema', 't.schema_name').replaceAll(
    'table_name',
    't.table_name',
  )
  const reader = await conn.runAndReadAll(
    `select t.schema_name, t.table_name, c.column_name, c.data_type
     from duckdb_tables() t
     left join duckdb_columns() c
       on c.database_name = t.database_name
      and c.schema_name = t.schema_name
      and c.table_name = t.table_name
     where t.database_name = current_database()
       and t.schema_name not in (${INTERNAL_SCHEMAS.map(literal).join(', ')})
       and ${stagedFilter}
     order by t.schema_name, t.table_name, c.column_index`,
  )
  try {
    const rows = reader.getRowObjectsJson() as {
      schema_name: string
      table_name: string
      column_name: string | null
      data_type: string | null
    }[]
    return groupValidatedTables(rows)
  } finally {
    reader.closeSync()
  }
}

function groupValidatedTables(
  rows: readonly {
    schema_name: string
    table_name: string
    column_name: string | null
    data_type: string | null
  }[],
): Map<string, ValidatedTable> {
  const byLower = new Map<string, ValidatedTable>()
  for (const row of rows) {
    const key = `${row.schema_name}.${row.table_name}`
    const lower = key.toLowerCase()
    let entry = byLower.get(lower)
    if (!entry) {
      entry = { schema: row.schema_name, table: row.table_name, key, sortableColumns: [] }
      byLower.set(lower, entry)
    }
    if (row.column_name !== null && row.data_type !== null && isSortableType(row.data_type)) {
      entry.sortableColumns.push(row.column_name)
    }
  }
  return byLower
}

function selectRequestedTables(
  live: ReadonlyMap<string, ValidatedTable>,
  requested: readonly string[],
): ValidatedTable[] {
  const picked: ValidatedTable[] = []
  const seen = new Set<string>()
  for (const raw of requested) {
    const lower = raw.trim().toLowerCase()
    if (lower === '') continue
    const match = live.get(lower)
    if (!match || seen.has(match.key)) continue
    seen.add(match.key)
    picked.push(match)
  }
  return picked
}

function storageOverlapSql(tableSql: string, columns: readonly string[]): string {
  const columnList = columns.map(literal).join(', ')
  // DuckDB: compute min/max overlap counts inside SQL so raw cell values from pragma_storage_info never leave DuckDB.
  return `
    with rg as (
      select column_name,
             segment_type,
             row_group_id,
             min(stats.min::varchar) as min_str,
             max(stats.max::varchar) as max_str,
             min(try_cast(stats.min::varchar as bigint)) as min_int,
             max(try_cast(stats.max::varchar as bigint)) as max_int,
             min(try_cast(stats.min::varchar as timestamptz)) as min_ts,
             max(try_cast(stats.max::varchar as timestamptz)) as max_ts
      from pragma_storage_info(${literal(tableSql)})
      where column_name in (${columnList})
        and segment_type != 'VALIDITY'
      group by column_name, segment_type, row_group_id
    ),
    ordered as (
      select column_name,
             segment_type,
             min_str,
             lag(max_str ignore nulls) over (partition by column_name order by row_group_id) as prev_max_str,
             min_int,
             lag(max_int ignore nulls) over (partition by column_name order by row_group_id) as prev_max_int,
             min_ts,
             lag(max_ts ignore nulls) over (partition by column_name order by row_group_id) as prev_max_ts
      from rg
    )
    select column_name,
           count(*)::bigint as row_groups,
           sum(case
             when segment_type in ('BIGINT', 'INTEGER') then
               case when min_int is not null and prev_max_int is not null and min_int < prev_max_int then 1 else 0 end
             when segment_type = 'DATE' or starts_with(segment_type, 'TIMESTAMP') then
               case when min_ts is not null and prev_max_ts is not null and min_ts < prev_max_ts then 1 else 0 end
             else
               case when min_str is not null and prev_max_str is not null and min_str < prev_max_str then 1 else 0 end
           end)::bigint as overlaps
    from ordered
    group by column_name
    order by column_name
  `
}

async function readTableClustering(
  conn: DuckDBConnection,
  target: ValidatedTable,
): Promise<TableStorageClustering> {
  if (target.sortableColumns.length === 0) {
    return { table: target.key, rowGroups: 0, columns: new Map() }
  }
  const tableSql = qualified(target.schema, target.table)
  const reader = await conn.runAndReadAll(storageOverlapSql(tableSql, target.sortableColumns))
  try {
    const rows = reader.getRowObjectsJson() as {
      column_name: string
      row_groups: string | number
      overlaps: string | number
    }[]
    const columns = new Map<string, ColumnClusterState>()
    let maxRowGroups = 0
    for (const row of rows) {
      const rowGroups = Number(row.row_groups ?? 0)
      const overlaps = Number(row.overlaps ?? 0)
      if (rowGroups > maxRowGroups) maxRowGroups = rowGroups
      columns.set(row.column_name, {
        rowGroups,
        overlaps,
        sorted: rowGroups < 2 || overlaps === 0,
      })
    }
    return { table: target.key, rowGroups: maxRowGroups, columns }
  } finally {
    reader.closeSync()
  }
}

export async function readStorageClustering(
  conn: DuckDBConnection,
  tables: readonly string[],
): Promise<Map<string, TableStorageClustering>> {
  const result = new Map<string, TableStorageClustering>()
  if (tables.length === 0) return result
  const live = await listValidatedTables(conn)
  const targets = selectRequestedTables(live, tables)
  for (const target of targets) {
    result.set(target.key, await readTableClustering(conn, target))
  }
  return result
}
