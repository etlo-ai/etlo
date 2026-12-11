import type { Timezone, WeekStart } from '@etlo/calendar'
import type { ColumnKind, QueryResult } from '../shared/types.ts'
import type { ColumnMisfits } from './meta/index.ts'
import type { ReplaceRollupOutcome } from './rollup-storage.ts'
import type { SqlAstParser } from './sql-ast.ts'
import type { IncrementalPublishResult } from './table-delta.ts'
import type { CompactionOptions, CompactionResult, WarehouseStorageUsage } from './warehouse-compaction.ts'

export interface WarehouseTable {
  schema: string
  table: string
  columns: { name: string; type: string; kind: ColumnKind }[]
}

export const ERRORS_COLUMN = '_sync_errors'
export const SYNCED_AT_COLUMN = '_synced_at'
export const DELETED_COLUMN = '_deleted'
export const VALID_FROM_COLUMN = '_valid_from'
export const VALID_TO_COLUMN = '_valid_to'
export const ACTIVE_COLUMN = '_active'
export const BOOKKEEPING_COLUMNS: readonly string[] = [
  ERRORS_COLUMN,
  SYNCED_AT_COLUMN,
  DELETED_COLUMN,
  VALID_FROM_COLUMN,
  VALID_TO_COLUMN,
  ACTIVE_COLUMN,
]

export interface TableScope {
  schema?: string
  table?: string
  bookkeeping?: boolean
}

export interface Warehouse extends SqlAstParser {
  select(
    sql: string,
    maxRows: number,
    params?: Record<string, string | number | boolean>,
    signal?: AbortSignal,
  ): Promise<QueryResult & { truncated: boolean }>
  assertSelect(sql: string): Promise<void>
  stageModel(name: string, sql: string): Promise<void>
  stageIncrementalModel(name: string, sql: string, whereSql: string, hasChecks: boolean): Promise<void>
  publishStagedModel(name: string): Promise<void>
  publishIncrementalModel(
    name: string,
    whereSql: string,
    hasChecks: boolean,
  ): Promise<IncrementalPublishResult>
  dropStagedModel(name: string): Promise<void>
  sweepStagedModels(): Promise<string[]>
  replaceRollup(table: string, selectSql: string, maxRows: number): Promise<ReplaceRollupOutcome>
  patchRollup(table: string, deleteWhereSql: string, insertSelectSql: string): Promise<{ rowCount: number }>
  rollupTableNames(): Promise<Set<string>>
  sweepRollups(keepTables: readonly string[]): Promise<string[]>
  checkpoint(): Promise<Checkpoint>
  storageUsage(): Promise<WarehouseStorageUsage>
  compact(options?: CompactionOptions): Promise<CompactionResult>
  dropTable(schema: string, table: string): Promise<void>
  dropSchema(schema: string): Promise<void>
  tables(scope?: TableScope): Promise<WarehouseTable[]>
  fingerprint(
    schema: string,
    table: string,
  ): Promise<{ rowCount: number; digest: string; misfits?: ColumnMisfits[] }>
  misfitsOfLiveRows(schema: string, table: string): Promise<ColumnMisfits[]>
  limits(): Promise<WarehouseLimits>
  defineLocalTime(timezone: Timezone, weekStart?: WeekStart): Promise<void>
  close(): Promise<void>
}

export type Checkpoint = 'checkpointed' | 'skipped-while-a-query-ran'

export interface WarehouseLimits {
  memoryLimit: string
  threads: number
}
