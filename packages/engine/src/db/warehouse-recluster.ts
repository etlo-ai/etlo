import type { DuckDBConnection } from '@duckdb/node-api'
import type { ColumnType } from '@etlo/connector-sdk'
import { ROLLUP_SCHEMA, STAGE_SCHEMA, SYNC_SCHEMA } from '../shared/warehouse-names.ts'
import { STAGED_TABLES_FILTER } from './model-staging.ts'
import { ident, literal, qualified } from './sql.ts'
import { BOOKKEEPING_COLUMNS, DELETED_COLUMN } from './warehouse.ts'

export type ColumnSpec = readonly [name: string, type: ColumnType]

interface ClusterOrderOptions {
  columns: readonly ColumnSpec[]
  cursorColumn: string | undefined
  includeDeleted: boolean
}

const PREFERRED_TIME_COLUMNS = ['created_at', 'updated_at', 'date'] as const
const INTERNAL_SCHEMAS = [SYNC_SCHEMA, STAGE_SCHEMA, ROLLUP_SCHEMA, 'information_schema', 'pg_catalog']
const BOOKKEEPING_SET = new Set(BOOKKEEPING_COLUMNS)

function isClusterableType(type: ColumnType): boolean {
  return type === 'TIMESTAMP' || type === 'DATE'
}

export function chooseClusterColumn(
  columns: readonly ColumnSpec[],
  cursorColumn: string | undefined,
): string | undefined {
  const temporal = columns.filter(([, type]) => isClusterableType(type)).map(([name]) => name)
  if (temporal.length === 0) return undefined
  if (cursorColumn !== undefined && temporal.includes(cursorColumn)) return cursorColumn
  for (const preferred of PREFERRED_TIME_COLUMNS) {
    const match = temporal.find((name) => name.toLowerCase() === preferred)
    if (match !== undefined) return match
  }
  return temporal[0]
}

export function clusterOrderClause(options: ClusterOrderOptions): string | undefined {
  const column = chooseClusterColumn(options.columns, options.cursorColumn)
  if (column === undefined) return undefined
  if (options.includeDeleted) return `order by ${ident(DELETED_COLUMN)}, ${ident(column)}`
  return `order by ${ident(column)}`
}

interface CandidateColumn {
  name: string
  dataType: string
  defaultValue: string | null
}

interface CandidateTable {
  schema: string
  table: string
  columns: CandidateColumn[]
}

interface RowGroupRange {
  rowGroupId: number
  min: string | null
  max: string | null
}

function toClusterColumnType(dataType: string): ColumnType {
  if (dataType === 'DATE') return 'DATE'
  if (dataType.startsWith('TIMESTAMP')) return 'TIMESTAMP'
  return 'VARCHAR'
}

async function listClusterCandidates(conn: DuckDBConnection): Promise<CandidateTable[]> {
  const constrainedReader = await conn.runAndReadAll(
    `select schema_name, table_name
     from duckdb_constraints()
     where database_name = current_database()
       and constraint_type in ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')`,
  )
  const constrained = new Set(
    (constrainedReader.getRowObjectsJson() as { schema_name: string; table_name: string }[]).map(
      (row) => `${row.schema_name}.${row.table_name}`,
    ),
  )
  const reader = await conn.runAndReadAll(
    `select c.schema_name as table_schema, c.table_name, c.column_name, c.data_type, c.column_default
     from duckdb_columns() c
     join duckdb_tables() t
       on t.database_name = c.database_name
      and t.schema_name = c.schema_name
      and t.table_name = c.table_name
     where c.database_name = current_database()
       and c.schema_name not in (${INTERNAL_SCHEMAS.map(literal).join(', ')})
       and ${STAGED_TABLES_FILTER.replaceAll('table_schema', 'c.schema_name').replaceAll('table_name', 'c.table_name')}
     order by c.schema_name, c.table_name, c.column_index`,
  )
  const rows = reader.getRowObjectsJson() as {
    table_schema: string
    table_name: string
    column_name: string
    data_type: string
    column_default: string | null
  }[]
  const tables: CandidateTable[] = []
  for (const row of rows) {
    if (constrained.has(`${row.table_schema}.${row.table_name}`)) continue
    const col: CandidateColumn = {
      name: row.column_name,
      dataType: row.data_type,
      defaultValue: row.column_default,
    }
    const last = tables.at(-1)
    if (last && last.schema === row.table_schema && last.table === row.table_name) {
      last.columns.push(col)
    } else {
      tables.push({ schema: row.table_schema, table: row.table_name, columns: [col] })
    }
  }
  return tables
}

async function rowGroupRangesByColumn(
  conn: DuckDBConnection,
  tableSql: string,
  columnNames: readonly string[],
): Promise<Map<string, RowGroupRange[]>> {
  const list = columnNames.map(literal).join(', ')
  const reader = await conn.runAndReadAll(
    `select column_name,
            row_group_id,
            min(stats.min::varchar) as min_val,
            max(stats.max::varchar) as max_val
     from pragma_storage_info(${literal(tableSql)})
     where column_name in (${list})
       and segment_type != 'VALIDITY'
     group by column_name, row_group_id
     order by column_name, row_group_id`,
  )
  const rows = reader.getRowObjectsJson() as {
    column_name: string
    row_group_id: string | number
    min_val: string | null
    max_val: string | null
  }[]
  const byColumn = new Map<string, RowGroupRange[]>(columnNames.map((name) => [name, []]))
  for (const row of rows) {
    byColumn.get(row.column_name)?.push({
      rowGroupId: Number(row.row_group_id),
      min: row.min_val,
      max: row.max_val,
    })
  }
  return byColumn
}

function hasTemporalOverlap(ranges: readonly RowGroupRange[]): boolean {
  let previousMax: string | null = null
  for (const range of ranges) {
    if (range.min === null || range.max === null) continue
    if (previousMax !== null && range.min < previousMax) return true
    previousMax = range.max
  }
  return false
}

function hasDeletedDrift(ranges: readonly RowGroupRange[]): boolean {
  let mixed = 0
  let sawTrue = false
  for (const range of ranges) {
    if (range.min === 'false' && range.max === 'true') mixed++
    if (range.min === 'true') sawTrue = true
    if (sawTrue && range.min === 'false') return true
  }
  return mixed > 1
}

async function isTableDrifted(
  conn: DuckDBConnection,
  tableSql: string,
  clusterColumn: string,
  hasDeleted: boolean,
): Promise<boolean> {
  const columns = hasDeleted ? [clusterColumn, DELETED_COLUMN] : [clusterColumn]
  const ranges = await rowGroupRangesByColumn(conn, tableSql, columns)
  const temporal = ranges.get(clusterColumn) ?? []
  if (temporal.length < 2) return false
  if (!hasDeleted) return hasTemporalOverlap(temporal)
  const deleted = ranges.get(DELETED_COLUMN) ?? []
  if (hasDeletedDrift(deleted)) return true
  const liveGroups = new Set(
    deleted
      .filter((range) => range.min === 'false' && range.max === 'false')
      .map((range) => range.rowGroupId),
  )
  const liveTemporal = temporal.filter((range) => liveGroups.has(range.rowGroupId))
  return hasTemporalOverlap(liveTemporal)
}

export async function reclusterDriftedTables(conn: DuckDBConnection): Promise<string[]> {
  const candidates = await listClusterCandidates(conn)
  const reclustered: string[] = []
  for (const candidate of candidates) {
    const userColumns: ColumnSpec[] = candidate.columns
      .filter((col) => !BOOKKEEPING_SET.has(col.name))
      .map((col) => [col.name, toClusterColumnType(col.dataType)])
    const clusterColumn = chooseClusterColumn(userColumns, undefined)
    if (clusterColumn === undefined) continue
    const hasDeleted = candidate.columns.some((col) => col.name === DELETED_COLUMN)
    const tableSql = qualified(candidate.schema, candidate.table)
    if (!(await isTableDrifted(conn, tableSql, clusterColumn, hasDeleted))) continue
    const order = clusterOrderClause({
      columns: userColumns,
      cursorColumn: clusterColumn,
      includeDeleted: hasDeleted,
    })
    if (order === undefined) continue
    await conn.run(`create or replace table ${tableSql} as select * from ${tableSql} ${order}`)
    for (const col of candidate.columns) {
      if (col.defaultValue !== null) {
        await conn.run(`alter table ${tableSql} alter ${ident(col.name)} set default ${col.defaultValue}`)
      }
    }
    reclustered.push(`${candidate.schema}.${candidate.table}`)
  }
  return reclustered
}
