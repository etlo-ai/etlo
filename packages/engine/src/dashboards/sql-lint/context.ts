import type { Day } from '@etlo/calendar'
import { redact, type ColumnType } from '@etlo/connector-sdk'
import {
  extractTablesFromAst,
  type SqlAstResult,
  type SqlAstStatement,
  type SqlAstTableRef,
} from '../../db/sql-ast.ts'
import { stripTrailingSemicolons } from '../../db/sql.ts'
import { chooseClusterColumn, type ColumnSpec } from '../../db/warehouse-recluster.ts'
import type { TableStorageClustering } from '../../db/warehouse-storage.ts'
import { isMetricWidget, type DashboardDef, type WidgetDef } from '../../shared/types.ts'
import { compileWidgetForAnalysis, compileWidgetQuery } from '../compile/index.ts'
import { inlineParams } from '../../shared/query-params.ts'
import { ANALYSIS_DAY, dummyFilterValues } from '../filters.ts'
import {
  buildCatalogIndex,
  collectSelectContexts,
  inferSelectOutputColumns,
  lookupCatalogTable,
  referencedCatalogTables,
  type CatalogEntry,
  type CatalogIndex,
  type ColumnSemanticType,
  type SqlLintWarning,
} from './ast.ts'
import type { AstMap, DiagnosePartitionSafety, WidgetTableUsage } from './etlo-rules.ts'
import type { LintProjectGraph } from './graph.ts'
import { hasAggregateCall } from './storage-rules.ts'

const EXPLAIN_TIMEOUT_MS = 2_000
const GRAIN_PLACEHOLDER_PATTERN = /\{\{\s*grain\s*:/i
const PREFERRED_CLUSTER_COLS = ['created_at', 'updated_at', 'date'] as const
const BOOKKEEPING_COLS = new Set([
  '_deleted',
  '_synced_at',
  '_sync_errors',
  '_valid_from',
  '_valid_to',
  '_active',
])

export interface SqlExplainWarehouse {
  explainJson?: (sql: string, timeoutMs: number) => Promise<string | null>
}

export interface SqlLintEnv {
  parseSqlAst(sql: string): Promise<SqlAstResult>
  explainPlanJson(sql: string): Promise<string | null>
  catalog(): Promise<readonly CatalogEntry[]>
  timezone(): Promise<string>
  mask(texts: string[]): Promise<string[]>
  storageClustering?: (tables: readonly string[]) => Promise<ReadonlyMap<string, TableStorageClustering>>
  projectGraph?: () => Promise<LintProjectGraph | null>
  tableColumns?: () => Promise<ReadonlyMap<string, readonly string[]>>
  modelAsts?: () => Promise<ReadonlyMap<string, readonly SqlAstStatement[]>>
  metricAsts?: () => Promise<ReadonlyMap<string, readonly SqlAstStatement[]>>
  modelDimensions?: (modelName: string) => Promise<readonly string[]>
  widgetDurationsMs?: (dashboardId: string) => Promise<ReadonlyMap<string, number>>
  diagnosePartitionSafety?: DiagnosePartitionSafety
}

export interface LintModelSqlInput {
  name: string
  sql: string
  builtRows: number
  partitionBy?: string | null
}

export interface LintSharedContext {
  catalogEntries: readonly CatalogEntry[]
  catalog: CatalogIndex
  timezone: string
  graph: LintProjectGraph | null
  modelAsts: AstMap
  tableColumns: ReadonlyMap<string, readonly string[]>
}

export async function explainReadOnlySelect(db: SqlExplainWarehouse, sql: string): Promise<string | null> {
  if (!db.explainJson) return null
  const clean = stripTrailingSemicolons(sql).trim()
  if (clean === '') return null
  try {
    return await db.explainJson(clean, EXPLAIN_TIMEOUT_MS)
  } catch {
    return null
  }
}

function dedupeWarnings(warnings: readonly SqlLintWarning[]): SqlLintWarning[] {
  const seen = new Set<string>()
  const unique: SqlLintWarning[] = []
  for (const warning of warnings) {
    const key = `${warning.code}:${warning.where}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(warning)
  }
  return unique
}

export async function redactWarnings(
  env: SqlLintEnv,
  warnings: readonly SqlLintWarning[],
): Promise<SqlLintWarning[]> {
  const unique = dedupeWarnings(warnings)
  if (unique.length === 0) return []
  const texts = unique.flatMap((warning) => [warning.where, warning.message, warning.fix])
  try {
    const safe = (await env.mask(texts)).map((text) => redact(text, {}))
    return unique.map((warning, index) => ({
      code: warning.code,
      where: safe[index * 3] ?? warning.where,
      message: safe[index * 3 + 1] ?? warning.message,
      fix: safe[index * 3 + 2] ?? warning.fix,
    }))
  } catch {
    return []
  }
}

function ownBreakdownOf(widget: WidgetDef): string | null {
  return widget.breakdowns === undefined ? null : (widget.breakdown ?? null)
}

function sampleBreakdownFor(widget: WidgetDef, filters: DashboardDef['filters']): string | null {
  const hasBreakdownFilter = (filters ?? []).some((filter) => filter.id === 'breakdown')
  if (widget.breakdowns && widget.breakdowns.length > 0 && !hasBreakdownFilter) {
    return widget.breakdown ?? widget.breakdowns[0]?.column ?? null
  }
  return ownBreakdownOf(widget)
}

export function compileWidgetForProfile(
  widget: WidgetDef,
  filters: DashboardDef['filters'],
  today: Day,
): string | null {
  if (isMetricWidget(widget) || widget.sql === undefined || widget.sql.trim() === '') return null
  try {
    const compiled = compileWidgetQuery(widget, filters, {}, today, {
      breakdown: ownBreakdownOf(widget),
    })
    return inlineParams(compiled.sql, compiled.params)
  } catch {
    return null
  }
}

export function compileWidgetForLint(
  widget: WidgetDef,
  filters: DashboardDef['filters'],
): { sql: string; hasGrainPlaceholder: boolean } | null {
  if (isMetricWidget(widget) || widget.sql === undefined || widget.sql.trim() === '') return null
  const rawSql = widget.sql
  try {
    const compiled = compileWidgetQuery(widget, filters, dummyFilterValues(filters), ANALYSIS_DAY, {
      breakdown: sampleBreakdownFor(widget, filters),
    })
    const sql = inlineParams(compiled.sql, compiled.params)
    const hasGrainPlaceholder = compiled.grainFilter !== null || GRAIN_PLACEHOLDER_PATTERN.test(rawSql)
    return { sql, hasGrainPlaceholder }
  } catch {
    return {
      sql: compileWidgetForAnalysis(widget, filters),
      hasGrainPlaceholder: GRAIN_PLACEHOLDER_PATTERN.test(rawSql),
    }
  }
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results: R[] = []
  let nextIndex = 0
  const worker = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++
      const item = items[current]
      if (item !== undefined) results[current] = await fn(item)
    }
  }
  const count = Math.min(Math.max(1, limit), items.length)
  await Promise.all(Array.from({ length: count }, worker))
  return results
}

async function safeOptional<T>(loader: (() => Promise<T>) | undefined, fallback: T): Promise<T> {
  if (!loader) return fallback
  try {
    return await loader()
  } catch {
    return fallback
  }
}

export async function loadLintSharedContext(
  env: SqlLintEnv,
  includeTableColumns: boolean,
): Promise<LintSharedContext> {
  const [catalogEntries, timezone, graph, modelAsts, tableColumns] = await Promise.all([
    env.catalog(),
    env.timezone(),
    safeOptional(env.projectGraph, null),
    safeOptional(env.modelAsts, new Map<string, readonly SqlAstStatement[]>()),
    includeTableColumns
      ? safeOptional(env.tableColumns, new Map<string, readonly string[]>())
      : Promise.resolve(new Map<string, readonly string[]>()),
  ])
  return {
    catalogEntries,
    catalog: buildCatalogIndex(catalogEntries),
    timezone,
    graph,
    modelAsts,
    tableColumns,
  }
}

export async function loadStorageForStatements(
  env: SqlLintEnv,
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  extraTables: readonly string[] = [],
): Promise<ReadonlyMap<string, TableStorageClustering>> {
  if (!env.storageClustering) return new Map()
  const referenced = referencedCatalogTables(statements, catalog).map((info) => info.displayName)
  const tables = [...new Set([...referenced, ...extraTables])]
  if (tables.length === 0) return new Map()
  try {
    return await env.storageClustering(tables)
  } catch {
    return new Map()
  }
}

export function outputColumnsOfModel(
  modelName: string,
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
): ReadonlyMap<string, ColumnSemanticType> {
  const existing = lookupCatalogTable(catalog, `models.${modelName}`)
  if (existing && existing.columnTypes.size > 0) return existing.columnTypes
  const root = statements[0]?.node
  const map = new Map<string, ColumnSemanticType>()
  if (!root) return map
  for (const col of inferSelectOutputColumns(root, catalog)) {
    if (col.name !== null) map.set(col.name, col.type)
  }
  return map
}

function toClusterColumnType(kind: ColumnSemanticType): ColumnType {
  if (kind === 'DATE') return 'DATE'
  if (kind === 'TIMESTAMP' || kind === 'LOCAL_TIMESTAMP') return 'TIMESTAMP'
  return 'VARCHAR'
}

function isTemporalSemantic(kind: ColumnSemanticType | undefined): boolean {
  return kind === 'DATE' || kind === 'TIMESTAMP' || kind === 'LOCAL_TIMESTAMP'
}

function pickPreferredSortedColumn(
  sorted: readonly string[],
  partitionBy: string | null | undefined,
): string | null {
  const partLower = partitionBy?.trim().toLowerCase()
  const partMatch = partLower ? sorted.find((col) => col.toLowerCase() === partLower) : undefined
  if (partMatch !== undefined) return partMatch
  for (const preferred of PREFERRED_CLUSTER_COLS) {
    const hit = sorted.find((col) => col.toLowerCase() === preferred)
    if (hit !== undefined) return hit
  }
  return sorted[0] ?? null
}

function sortedTemporalFromStorage(
  clustering: TableStorageClustering | undefined,
  outputColumns: ReadonlyMap<string, ColumnSemanticType>,
  partitionBy: string | null | undefined,
): string | null {
  if (!clustering || clustering.rowGroups < 2) return null
  const sorted: string[] = []
  for (const [col, state] of clustering.columns) {
    if (state.sorted && !BOOKKEEPING_COLS.has(col.toLowerCase())) {
      if (isTemporalSemantic(outputColumns.get(col.toLowerCase()))) sorted.push(col)
    }
  }
  return sorted.length === 0 ? null : pickPreferredSortedColumn(sorted, partitionBy)
}

export function clusteredColumnForModel(
  modelName: string,
  outputColumns: ReadonlyMap<string, ColumnSemanticType>,
  storage: ReadonlyMap<string, TableStorageClustering>,
  partitionBy: string | null | undefined,
): string | null {
  const target = `models.${modelName}`.toLowerCase()
  const clustering = [...storage.values()].find((entry) => entry.table.toLowerCase() === target)
  const fromStorage = sortedTemporalFromStorage(clustering, outputColumns, partitionBy)
  if (fromStorage !== null) return fromStorage
  const specs: ColumnSpec[] = []
  for (const [name, kind] of outputColumns) {
    if (!BOOKKEEPING_COLS.has(name.toLowerCase())) specs.push([name, toClusterColumnType(kind)])
  }
  const preferred = partitionBy?.trim()
  const preferredName = preferred
    ? specs.find(([name]) => name.toLowerCase() === preferred.toLowerCase())?.[0]
    : undefined
  return chooseClusterColumn(specs, preferredName) ?? null
}

function fromRefHasJoin(ref: SqlAstTableRef | null | undefined): boolean {
  if (!ref) return false
  if (ref.type === 'JOIN') return true
  return false
}

export function widgetTableUsageOf(
  widgetId: string,
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
): WidgetTableUsage {
  const tables = [...extractTablesFromAst(statements).tables]
  const hasJoinOrAgg = collectSelectContexts(statements, catalog).some(
    (ctx) =>
      fromRefHasJoin(ctx.node.from_table) ||
      (ctx.node.group_expressions?.length ?? 0) > 0 ||
      ctx.node.aggregate_handling === 'FORCE_AGGREGATES' ||
      hasAggregateCall(ctx.node.select_list),
  )
  return { widgetId, tables, hasJoinOrAgg }
}
