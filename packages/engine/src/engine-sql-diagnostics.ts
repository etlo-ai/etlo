import { errorMessage, redact } from '@etlo/connector-sdk'
import { isWidget } from './dashboards/layout.ts'
import { maskTextSafe, type MaskSecrets } from './shared/masking.ts'
import {
  verifyQueryRewriteWith,
  type QueryEquivalenceEnv,
  type QueryRewriteOptions,
  type QueryRewriteVerification,
} from './dashboards/query-equivalence.ts'
import {
  redactQueryProfile,
  summarizeAnalyzedPlan,
  type QueryProfileSummary,
} from './dashboards/query-profile.ts'
import type { SaveCost } from './dashboards/save-cost.ts'
import {
  compileWidgetForProfile,
  explainReadOnlySelect,
  lintAdHocSql,
  type SqlExplainWarehouse,
  type SqlLintEnv,
  type SqlLintWarning,
} from './dashboards/sql-lint/index.ts'
import type { MetaDatabase } from './db/meta/index.ts'
import { WAREHOUSE_CATALOGS, type Revisions } from './db/revisions.ts'
import { extractTablesFromAst, type SqlAstResult, type SqlAstStatement } from './db/sql-ast.ts'
import { ident, stripTrailingSemicolons } from './db/sql.ts'
import type { TableStorageClustering } from './db/warehouse-storage.ts'
import type { Warehouse } from './db/warehouse.ts'
import type { ProjectLineage } from './lineage/project-lineage.ts'
import { diagnosePartitionSafety } from './models/incremental-model.ts'
import * as browse from './query/browse.ts'
import { QueryRefused, readOnlySelect } from './query/read-only-select.ts'
import type { ProjectClock } from './workspace/project-clock.ts'
import { isDerivedMetric } from './shared/metrics.ts'
import { isMetricWidget, type DashboardDef, type WidgetDef } from './shared/types.ts'
import { inSyncSchema, MODELS_SCHEMA } from './shared/warehouse-names.ts'
import type { Workspace } from './workspace/workspace.ts'

export type StorageClusteringCache = Map<string, { key: string; clustering: TableStorageClustering }>

interface DiagnosticsWarehouse extends Warehouse, SqlExplainWarehouse {
  explainAnalyzeJson?: (sql: string, timeoutMs: number) => Promise<string | null>
  storageClustering?: (tables: readonly string[]) => Promise<Map<string, TableStorageClustering>>
  compactionEpoch?: number
}

export interface SqlDiagnosticsDeps {
  db: DiagnosticsWarehouse
  meta: MetaDatabase
  workspace: Workspace
  lineage: ProjectLineage
  revisions: Revisions
  projectClock: ProjectClock
  storageCache: StorageClusteringCache
  maskAll: MaskSecrets
}

const MIN_PROFILE_TIMEOUT_MS = 100
const MAX_PROFILE_TIMEOUT_MS = 5_000
const SLOW_WIDGET_PROFILE_MS = 250
const SLOW_WIDGET_PROFILE_TIMEOUT_MS = 3_000
const MAX_PROFILED_WIDGETS = 2

async function maskSafeText(maskAll: MaskSecrets, text: string, fallback: string): Promise<string> {
  return maskTextSafe(text, async (texts) => (await maskAll(texts)).map((item) => redact(item, {})), fallback)
}

async function throwRefused(maskAll: MaskSecrets, reason: string): Promise<never> {
  throw new QueryRefused(await maskSafeText(maskAll, reason, 'Query refused.'))
}

async function knownTableNames(db: Warehouse): Promise<string[]> {
  const tables = await db.tables({ bookkeeping: true })
  return tables.map((entry) => `${entry.schema}.${entry.table}`)
}

async function loadTableColumns(db: Warehouse): Promise<ReadonlyMap<string, readonly string[]>> {
  const tables = await db.tables({ bookkeeping: true })
  return new Map(
    tables.map((entry) => [
      `${entry.schema}.${entry.table}`.toLowerCase(),
      entry.columns.map((column) => column.name),
    ]),
  )
}

async function loadModelAsts(
  db: Warehouse,
  workspace: Workspace,
): Promise<ReadonlyMap<string, readonly SqlAstStatement[]>> {
  const models = await workspace.models()
  const map = new Map<string, readonly SqlAstStatement[]>()
  await Promise.all(
    models.map(async (model) => {
      const parsed = await db.parseSqlAst(model.sql)
      if (parsed.kind === 'parsed') map.set(model.name, parsed.statements)
    }),
  )
  return map
}

async function loadMetricAsts(
  db: Warehouse,
  workspace: Workspace,
): Promise<ReadonlyMap<string, readonly SqlAstStatement[]>> {
  const metrics = await workspace.metrics()
  const map = new Map<string, readonly SqlAstStatement[]>()
  await Promise.all(
    metrics.map(async (metric) => {
      if (isDerivedMetric(metric)) return
      const filter = metric.rows?.trim()
      const whereSql = filter ? ` WHERE ${filter}` : ''
      const sql = `SELECT ${metric.sql} AS _v FROM models.${ident(metric.model)}${whereSql}`
      const parsed = await db.parseSqlAst(sql)
      if (parsed.kind === 'parsed') map.set(`metric:${metric.id}`, parsed.statements)
    }),
  )
  return map
}

async function revisionsByLower(deps: SqlDiagnosticsDeps): Promise<Map<string, number>> {
  const map = new Map<string, number>()
  for (const [name, rev] of await deps.revisions.all()) map.set(name.toLowerCase(), rev)
  return map
}

function modelBuiltAtByLower(deps: SqlDiagnosticsDeps): Map<string, string> {
  const map = new Map<string, string>()
  for (const record of deps.meta.models.all()) {
    map.set(`${MODELS_SCHEMA}.${record.name.toLowerCase()}`, record.builtAt)
  }
  return map
}

function cacheKeyFor(
  rev: number | undefined,
  compactionGen: number,
  builtAt: string | undefined,
): string | undefined {
  return rev !== undefined ? `${rev}:${compactionGen}:${builtAt ?? ''}` : undefined
}

function splitCachedTables(
  tables: readonly string[],
  revByLower: ReadonlyMap<string, number>,
  builtAtByLower: ReadonlyMap<string, string>,
  compactionGen: number,
  cache: StorageClusteringCache,
): { hits: Map<string, TableStorageClustering>; missing: string[] } {
  const hits = new Map<string, TableStorageClustering>()
  const missing: string[] = []
  for (const table of tables) {
    const key = table.toLowerCase()
    const expected = cacheKeyFor(revByLower.get(key), compactionGen, builtAtByLower.get(key))
    const cached = cache.get(key)
    if (expected !== undefined && cached?.key === expected) {
      hits.set(cached.clustering.table, cached.clustering)
    } else {
      missing.push(table)
    }
  }
  return { hits, missing }
}

async function cachedStorageClustering(
  deps: SqlDiagnosticsDeps,
  tables: readonly string[],
): Promise<Map<string, TableStorageClustering>> {
  if (!deps.db.storageClustering || tables.length === 0) return new Map()
  const revByLower = await revisionsByLower(deps)
  const builtAtByLower = modelBuiltAtByLower(deps)
  const compactionGen = deps.db.compactionEpoch ?? 0
  const { hits, missing } = splitCachedTables(
    tables,
    revByLower,
    builtAtByLower,
    compactionGen,
    deps.storageCache,
  )
  if (missing.length === 0) return hits
  for (const [name, clustering] of await deps.db.storageClustering(missing)) {
    hits.set(name, clustering)
    const lower = name.toLowerCase()
    const expected = cacheKeyFor(revByLower.get(lower), compactionGen, builtAtByLower.get(lower))
    if (expected !== undefined) deps.storageCache.set(lower, { key: expected, clustering })
  }
  return hits
}

export function buildSqlLintEnv(deps: SqlDiagnosticsDeps): SqlLintEnv {
  return {
    parseSqlAst: async (sql) => deps.db.parseSqlAst(sql),
    explainPlanJson: async (sql) => explainReadOnlySelect(deps.db, sql),
    catalog: async () => browse.catalog(deps.db, deps.meta),
    timezone: async () => (await deps.workspace.projectTimezone()).timezone,
    mask: async (texts) => deps.maskAll(texts),
    storageClustering: deps.db.storageClustering
      ? async (tables) => cachedStorageClustering(deps, tables)
      : undefined,
    projectGraph: async () => {
      try {
        return await deps.lineage.graph()
      } catch {
        return null
      }
    },
    tableColumns: async () => loadTableColumns(deps.db),
    modelAsts: async () => loadModelAsts(deps.db, deps.workspace),
    metricAsts: async () => loadMetricAsts(deps.db, deps.workspace),
    modelDimensions: async (modelName) => {
      const sidecar = await deps.workspace.modelChecks(modelName)
      if (sidecar.kind !== 'valid' || !sidecar.dimensions) return []
      return Object.entries(sidecar.dimensions).map(([key, dim]) => dim.column ?? key)
    },
    widgetDurationsMs: async (dashboardId) => deps.meta.widgetCache.dashboardWidgetDurations(dashboardId),
    diagnosePartitionSafety,
  }
}

async function validateReadOnlySql(
  deps: SqlDiagnosticsDeps,
  cleanSql: string,
  knownTables?: Promise<string[]>,
): Promise<void> {
  if (cleanSql === '') {
    return throwRefused(deps.maskAll, 'The SQL query is empty; provide a single SELECT query.')
  }
  const [known, parsed] = await Promise.all([
    knownTables ?? knownTableNames(deps.db),
    deps.db.parseSqlAst(cleanSql),
  ])
  const checked = readOnlySelect(parsed, known)
  if (checked.kind === 'refused') return throwRefused(deps.maskAll, checked.reason)
  try {
    await deps.db.assertSelect(cleanSql)
  } catch (error) {
    return throwRefused(deps.maskAll, `Query is not an allowed SELECT: ${errorMessage(error)}`)
  }
}

function knownUserSchemas(known: readonly string[]): Set<string> {
  const schemas = new Set<string>([MODELS_SCHEMA])
  for (const table of known) {
    const schema = table.split('.')[0]?.toLowerCase() ?? ''
    if (schema !== '' && !inSyncSchema(schema)) schemas.add(schema)
  }
  return schemas
}

function isUnknownWarehouseTableOnly(parsed: SqlAstResult, known: readonly string[]): boolean {
  if (parsed.kind !== 'parsed' || parsed.statements.length !== 1) return false
  const knownSchemas = knownUserSchemas(known)
  const extraWarehouseTables: string[] = []
  for (const ref of extractTablesFromAst(parsed.statements).references) {
    const inWarehouse = ref.catalog === '' || WAREHOUSE_CATALOGS.has(ref.catalog)
    if (!inWarehouse || !knownSchemas.has(ref.schema.toLowerCase())) return false
    extraWarehouseTables.push(`${ref.schema}.${ref.table}`)
  }
  if (extraWarehouseTables.length === 0) return false
  return readOnlySelect(parsed, [...known, ...extraWarehouseTables]).kind === 'allowed'
}

export async function runEngineLintAdHocSql(
  deps: SqlDiagnosticsDeps,
  sql: string,
): Promise<SqlLintWarning[]> {
  const clean = stripTrailingSemicolons(sql).trim()
  if (clean === '') return []
  const [known, parsed] = await Promise.all([knownTableNames(deps.db), deps.db.parseSqlAst(clean)])
  if (parsed.kind === 'error' && parsed.errorType === 'parser') return []
  const checked = readOnlySelect(parsed, known)
  if (checked.kind === 'refused') {
    if (isUnknownWarehouseTableOnly(parsed, known)) {
      const env = { ...buildSqlLintEnv(deps), explainPlanJson: async () => null }
      return lintAdHocSql(env, clean)
    }
    return throwRefused(deps.maskAll, checked.reason)
  }
  return lintAdHocSql(buildSqlLintEnv(deps), clean)
}

export async function runEngineProfileSql(
  deps: SqlDiagnosticsDeps,
  sql: string,
  timeoutMs?: number,
): Promise<QueryProfileSummary | null> {
  const clean = stripTrailingSemicolons(sql).trim()
  await validateReadOnlySql(deps, clean)
  const effectiveTimeout = Math.max(
    MIN_PROFILE_TIMEOUT_MS,
    Math.min(timeoutMs ?? MAX_PROFILE_TIMEOUT_MS, MAX_PROFILE_TIMEOUT_MS),
  )
  if (!deps.db.explainAnalyzeJson) return null
  let planJson: string | null
  try {
    planJson = await deps.db.explainAnalyzeJson(clean, effectiveTimeout)
  } catch {
    return null
  }
  if (!planJson) return null
  const summary = summarizeAnalyzedPlan(planJson)
  return summary ? redactQueryProfile(summary, deps.maskAll) : null
}

export async function runEngineProfileSlowDashboardWidgets(
  deps: SqlDiagnosticsDeps,
  dashboard: DashboardDef,
  cost: SaveCost,
): Promise<{ widgetId: string; profile: QueryProfileSummary }[]> {
  const byId = new Map(dashboard.blocks.filter(isWidget).map((widget) => [widget.id, widget]))
  const targets = cost.widgets.slowest
    .filter((entry) => entry.dashboard.id === dashboard.id && entry.queryMs >= SLOW_WIDGET_PROFILE_MS)
    .map((entry) => byId.get(entry.widget.id))
    .filter((widget): widget is WidgetDef => widget !== undefined && !isMetricWidget(widget))
    .slice(0, MAX_PROFILED_WIDGETS)
  if (targets.length === 0) return []
  const { today } = deps.projectClock.moment()
  const profiles: { widgetId: string; profile: QueryProfileSummary }[] = []
  for (const widget of targets) {
    const compiledSql = compileWidgetForProfile(widget, dashboard.filters, today)
    if (!compiledSql) continue
    const profile = await runEngineProfileSql(deps, compiledSql, SLOW_WIDGET_PROFILE_TIMEOUT_MS).catch(
      () => null,
    )
    if (profile) profiles.push({ widgetId: widget.id, profile })
  }
  return profiles
}

export async function runEngineVerifyQueryRewrite(
  deps: SqlDiagnosticsDeps,
  originalSql: string,
  candidateSql: string,
  options?: QueryRewriteOptions,
): Promise<QueryRewriteVerification> {
  const knownTables = knownTableNames(deps.db)
  const env: QueryEquivalenceEnv = {
    validateReadOnly: async (sql) => validateReadOnlySql(deps, sql, knownTables),
    select: async (sql, maxRows) => deps.db.select(sql, maxRows),
    explainAnalyzeJson: async (sql, timeoutMs) =>
      deps.db.explainAnalyzeJson ? deps.db.explainAnalyzeJson(sql, timeoutMs) : null,
    mask: deps.maskAll,
  }
  try {
    return await verifyQueryRewriteWith(env, originalSql, candidateSql, options)
  } catch (error) {
    if (error instanceof QueryRefused) return throwRefused(deps.maskAll, error.message)
    const safe = await maskSafeText(deps.maskAll, errorMessage(error), 'Query verification failed.')
    throw new Error(safe, { cause: error })
  }
}
