import type { DuckDBConnection } from '@duckdb/node-api'
import { ident } from '../db/sql.ts'
import { chooseClusterColumn, clusterOrderClause, type ColumnSpec } from '../db/warehouse-recluster.ts'
import { DELETED_COLUMN } from './destination.ts'
import type { LandedTable } from './landed-table.ts'

export { chooseClusterColumn, clusterOrderClause, type ColumnSpec }

export interface ClusterLiveOptions {
  cursorColumn: string | undefined
  preserveDeletedDefault: boolean
}

export async function clusterLiveTable(
  conn: DuckDBConnection,
  table: LandedTable,
  options: ClusterLiveOptions,
): Promise<boolean> {
  const hasDeleted = table.liveColumnNames.includes(DELETED_COLUMN)
  const order = clusterOrderClause({
    columns: table.columns,
    cursorColumn: options.cursorColumn,
    includeDeleted: hasDeleted,
  })
  if (order === undefined) return false
  await conn.run(`create or replace table ${table.liveSql} as select * from ${table.liveSql} ${order}`)
  if (hasDeleted && options.preserveDeletedDefault) {
    await conn.run(`alter table ${table.liveSql} alter ${ident(DELETED_COLUMN)} set default false`)
  }
  return true
}
