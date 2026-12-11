import type { SqlAstExpression, SqlAstQueryNode, SqlAstResult, SqlAstStatement } from '../../db/sql-ast.ts'
import type { PartitionFallbackReason, PartitionSafetyDiagnosis } from '../../shared/partition-safety.ts'
import {
  collectJoinConditions,
  collectSelectContexts,
  lookupCatalogTable,
  lowerText,
  positionalArgs,
  referencedCatalogTables,
  walkAstExpressions,
  type CatalogIndex,
  type CatalogTableInfo,
  type ColumnSemanticType,
  type RelationScope,
  type SelectNodeContext,
} from './ast.ts'
import type { LintColumnLineage, LintModelNode, LintProjectGraph } from './graph.ts'
import type { SqlLintWarning } from './rules.ts'

const PREFERRED_PART_COLS = ['created_at', 'updated_at', 'date']
const BOOKKEEPING_COLS = new Set(['_deleted', '_synced_at', '_sync_errors'])
const PERIOD_RE = /\{\{\s*period(\.(?:previous|year_ago))?\s*:\s*([a-zA-Z0-9_."]+)\s*\}\}/gi
const JSON_FNS = new Set([
  'json_extract',
  'json_extract_string',
  'json_extract_path',
  'json_extract_path_text',
  '->>',
  '->',
])
const WIDE_PREFIXES = ['VARCHAR', 'TEXT', 'STRING', 'JSON', 'BLOB', 'BYTEA', 'STRUCT', 'LIST', 'MAP']
const WIDE_NAME_RE = /(?:payload|json|raw|body|metadata|notes)/i
const ADDITIVE_FNS = new Set(['sum', 'count', 'count_star', 'min', 'max'])
const NON_ADDITIVE_RE =
  /^(?:avg|median|quantile(?:_cont|_disc)?|percentile_(?:cont|disc)|stddev(?:_pop|_samp)?|variance|var_(?:pop|samp)|approx_(?:quantile|count_distinct)|mode|corr|covar_(?:pop|samp))$/
const OTHER_AGG_RE =
  /^(?:string_agg|group_concat|list|array_agg|arg_m(?:ax|in)(?:_null)?|any_value|first|last|bool_(?:and|or)|bit_(?:and|or|xor)|histogram)$/
const GRAINS = ['second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']

export type AdditiveFn = 'sum' | 'count' | 'min' | 'max'
export type AstMap = ReadonlyMap<string, readonly SqlAstStatement[]>
export type DiagnosePartitionSafety = (input: {
  parsed: SqlAstResult
  partitionBy: string
  tableColumns: ReadonlyMap<string, readonly string[]>
}) => PartitionSafetyDiagnosis

export interface WidgetTableUsage {
  widgetId: string
  tables: readonly string[]
  hasJoinOrAgg: boolean
}

function fallbackText(reason: PartitionFallbackReason, col: string): [string, string] {
  switch (reason) {
    case 'parse-error':
      return [
        'could not parse as a single SELECT',
        'Use a single SELECT statement for incremental partitioning.',
      ]
    case 'unsafe-node':
      return [
        'uses a window function, LIMIT, DISTINCT ON, GROUPING SETS, RECURSIVE CTE, TABLE_FUNCTION, or SAMPLE',
        'Remove window functions, LIMIT, DISTINCT ON, or table functions from the partitioned model.',
      ]
    case 'cte-transform':
      return [
        'transforms the partition column inside a CTE',
        'Keep the partition column untransformed or cast directly to DATE inside CTEs.',
      ]
    case 'missing-column':
      return [
        `does not project partition column "${col}"`,
        `Project "${col}" in the top-level SELECT list or update partitionBy.`,
      ]
    case 'non-date-preserving':
      return [
        `transforms "${col}" with a non-date-preserving expression (e.g. date_trunc('month', ...))`,
        `Project raw "${col}", CAST(${col} AS DATE), or local_time(${col})::DATE as the partition column.`,
      ]
    case 'missing-group-by':
      return [
        `aggregates without including "${col}" in GROUP BY`,
        `Include "${col}" in GROUP BY so each day partition rebuilds independently.`,
      ]
    case 'unsupported-set-op':
      return [
        'uses a set operation other than UNION ALL',
        'Switch UNION to UNION ALL so partitions rebuild independently.',
      ]
    case 'partial-lineage':
      return [
        `could not trace "${col}" to an upstream source column`,
        `Select "${col}" directly from a known upstream column without dynamic SQL.`,
      ]
    case 'self-join':
      return [
        'self-joins the partitioned upstream source table',
        'Avoid self-joining the partitioned source table in an incremental model.',
      ]
  }
}

export function checkPartitionByFallback(input: {
  parsed: SqlAstResult
  partitionBy: string | null | undefined
  tableColumns: ReadonlyMap<string, readonly string[]>
  diagnosePartitionSafety?: DiagnosePartitionSafety
  where: string
}): SqlLintWarning[] {
  const col = input.partitionBy?.trim()
  if (!col || !input.diagnosePartitionSafety) return []
  const diag = input.diagnosePartitionSafety({
    parsed: input.parsed,
    partitionBy: col,
    tableColumns: input.tableColumns,
  })
  if (diag.safe) return []
  const pairs = diag.reasons.map((reason) => fallbackText(reason, col))
  return [
    {
      code: 'partition-by-fallback',
      where: input.where,
      message: `partitionBy "${col}" falls back to full rebuilds because the query ${pairs.map((p) => p[0]).join('; ')}.`,
      fix: [...new Set(pairs.map((p) => p[1]))].join(' '),
    },
  ]
}

function temporalCandidates(outputColumns: ReadonlyMap<string, ColumnSemanticType>) {
  const byLower = new Map<string, string>()
  for (const [name, kind] of outputColumns) {
    if ((kind !== 'DATE' && kind !== 'TIMESTAMP') || BOOKKEEPING_COLS.has(name.toLowerCase())) continue
    byLower.set(name.toLowerCase(), name)
  }
  const ordered: string[] = []
  for (const pref of PREFERRED_PART_COLS) {
    const hit = byLower.get(pref)
    if (hit !== undefined) {
      ordered.push(hit)
      byLower.delete(pref)
    }
  }
  return [...ordered, ...byLower.values()]
}

export function checkMissingPartitionBy(input: {
  parsed: SqlAstResult
  partitionBy: string | null | undefined
  builtRows: number
  outputColumns: ReadonlyMap<string, ColumnSemanticType>
  tableColumns: ReadonlyMap<string, readonly string[]>
  diagnosePartitionSafety?: DiagnosePartitionSafety
  where: string
}): SqlLintWarning[] {
  if (
    !input.diagnosePartitionSafety ||
    (input.partitionBy && input.partitionBy.trim() !== '') ||
    input.builtRows < 50_000
  ) {
    return []
  }
  for (const candidate of temporalCandidates(input.outputColumns)) {
    const diag = input.diagnosePartitionSafety({
      parsed: input.parsed,
      partitionBy: candidate,
      tableColumns: input.tableColumns,
    })
    if (!diag.safe) continue
    return [
      {
        code: 'missing-partition-by',
        where: input.where,
        message: `Model materialized ${input.builtRows} rows without partitionBy, so every upstream sync triggers a full rebuild.`,
        fix: `Set partitionBy: "${candidate}" so syncs rebuild only changed dates incrementally.`,
      },
    ]
  }
  return []
}

function periodPlaceholdersOf(rawSql: string) {
  const columns: { raw: string; bareLower: string }[] = []
  const seen = new Set<string>()
  let usesYearAgo = false
  PERIOD_RE.lastIndex = 0
  let match = PERIOD_RE.exec(rawSql)
  while (match !== null) {
    if (match[1]?.toLowerCase() === '.year_ago') usesYearAgo = true
    const raw = (match[2] ?? '').trim()
    const bareLower = (raw.replaceAll('"', '').split('.').at(-1) ?? '').toLowerCase()
    if (bareLower !== '' && !seen.has(bareLower)) {
      seen.add(bareLower)
      columns.push({ raw, bareLower })
    }
    match = PERIOD_RE.exec(rawSql)
  }
  return { columns, usesYearAgo }
}

function hasFilteredAggregate(statements: readonly SqlAstStatement[]) {
  let found = false
  walkAstExpressions(statements, (expr) => {
    if (!found && expr.class === 'FUNCTION' && expr.filter !== null && expr.filter !== undefined) found = true
  })
  return found
}

function whereHasColumn(statements: readonly SqlAstStatement[], catalog: CatalogIndex, bareLower: string) {
  for (const ctx of collectSelectContexts(statements, catalog)) {
    if (colRefsOf(ctx.node.where_clause).has(bareLower)) return true
  }
  return false
}

export function checkUnboundedKpiPeriod(
  rawSql: string,
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning[] {
  const { columns, usesYearAgo } = periodPlaceholdersOf(rawSql)
  if (columns.length === 0 || !hasFilteredAggregate(statements)) return []
  const target = referencedCatalogTables(statements, catalog)[0]
  if (!target) return []
  const unbounded = columns.find((col) => !whereHasColumn(statements, catalog, col.bareLower))
  if (!unbounded) return []
  const comp = usesYearAgo ? 'period.year_ago' : 'period.previous'
  const rowNote = target.rows !== null ? `all ${target.rows} rows of ` : ''
  return [
    {
      code: 'unbounded-kpi-period',
      where,
      message: `Aggregate FILTER (WHERE {{period...}}) scans ${rowNote}${target.displayName} without an outer WHERE bound on "${unbounded.raw}".`,
      fix: `Add WHERE ({{period: ${unbounded.raw}}} OR {{${comp}: ${unbounded.raw}}}) so DuckDB prunes row groups before aggregating.`,
    },
  ]
}

export function isJsonExtractExpr(expr: SqlAstExpression) {
  if (expr.class === 'FUNCTION' && JSON_FNS.has(lowerText(expr.function_name))) return true
  // DuckDB: parses single-arrow `col->'$.key'` as a LAMBDA expression with syntax_type SINGLE_ARROW.
  if (expr.class !== 'LAMBDA' || expr.syntax_type !== 'SINGLE_ARROW') return false
  const rhs = expr.expr
  return rhs?.class === 'CONSTANT' && (rhs.literal?.kind === 'STRING' || rhs.literal?.kind === 'INTEGER')
}

function containsJsonExtract(value: unknown) {
  let found = false
  walkAstExpressions(value, (expr) => {
    if (!found && isJsonExtractExpr(expr)) found = true
  })
  return found
}

export function selectOutputName(expr: SqlAstExpression) {
  if (typeof expr.alias === 'string' && expr.alias !== '') return expr.alias.toLowerCase()
  if (expr.class === 'COLUMN_REF' && Array.isArray(expr.column_names)) {
    const last = expr.column_names.at(-1)
    return last !== undefined ? last.toLowerCase() : null
  }
  return null
}

function resolveGroupByExpr(groupExpr: SqlAstExpression, node: SqlAstQueryNode) {
  const list = node.select_list ?? []
  if (groupExpr.class === 'CONSTANT' && groupExpr.literal?.kind === 'INTEGER') {
    const target = list[Number(groupExpr.literal.text) - 1]
    if (target) return target
  }
  if (groupExpr.class === 'COLUMN_REF' && groupExpr.column_names?.length === 1) {
    const name = lowerText(groupExpr.column_names[0])
    const hit = list.find((expr) => selectOutputName(expr) === name)
    if (hit) return hit
  }
  return groupExpr
}

function hotJsonClause(ctx: SelectNodeContext) {
  if (containsJsonExtract(ctx.node.where_clause)) return 'WHERE'
  for (const g of ctx.node.group_expressions ?? []) {
    if (containsJsonExtract(resolveGroupByExpr(g, ctx.node))) return 'GROUP BY'
  }
  const joins: SqlAstExpression[] = []
  collectJoinConditions(ctx.node.from_table, joins)
  return containsJsonExtract(joins) ? 'JOIN ON' : null
}

function largeRelTable(relations: readonly RelationScope[]) {
  return relations.find((r) => r.catalogInfo?.rows !== null && (r.catalogInfo?.rows ?? 0) >= 100_000)
    ?.catalogInfo
}

export function checkWidgetHotJson(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning[] {
  const fallback = referencedCatalogTables(statements, catalog).find(
    (t) => t.rows !== null && t.rows >= 100_000,
  )
  if (!fallback) return []
  for (const ctx of collectSelectContexts(statements, catalog)) {
    const clause = hotJsonClause(ctx)
    if (clause === null) continue
    const table = largeRelTable(ctx.relations) ?? fallback
    return [
      {
        code: 'widget-hot-json',
        where,
        message: `Widget parses JSON inside ${clause} on ${table.displayName} (${table.rows} rows), forcing per-row JSON parsing at query time.`,
        fix: 'Extract the needed JSON fields into typed columns in an upstream model (11.5–15.3x faster queries) and filter/group on those columns instead.',
      },
    ]
  }
  return []
}

export function checkDashboardDuplicateScan(
  widgetTables: readonly WidgetTableUsage[],
  catalog: CatalogIndex,
  dashboardId: string,
): SqlLintWarning[] {
  const byTable = new Map<string, { info: CatalogTableInfo; widgets: Set<string> }>()
  for (const entry of widgetTables) {
    if (!entry.hasJoinOrAgg) continue
    for (const rawName of entry.tables) {
      if (rawName.toLowerCase().startsWith('models.')) continue
      const info = lookupCatalogTable(catalog, rawName)
      if (!info || info.rows === null || info.rows < 100_000) continue
      const bucket = byTable.get(info.table)
      if (bucket) bucket.widgets.add(entry.widgetId)
      else byTable.set(info.table, { info, widgets: new Set([entry.widgetId]) })
    }
  }
  const dupes = [...byTable.values()]
    .filter((entry) => entry.widgets.size >= 3)
    .sort((a, b) => b.widgets.size - a.widgets.size || a.info.displayName.localeCompare(b.info.displayName))
  if (dupes.length === 0) return []
  const summary = dupes
    .map((e) => `${e.info.displayName} (${e.info.rows} rows, ${e.widgets.size} widgets)`)
    .join(', ')
  return [
    {
      code: 'dashboard-duplicate-scan',
      where: `dashboard:${dashboardId}`,
      message: `Multiple widgets on this dashboard independently join or aggregate raw source table(s): ${summary}.`,
      fix: 'Create a shared cleaned or rollup model under models/ and point these widgets at it.',
    },
  ]
}

function isWideType(rawType: string) {
  const upper = rawType.trim().toUpperCase()
  return upper.endsWith('[]') || WIDE_PREFIXES.some((prefix) => upper.startsWith(prefix))
}

function directReadersOf(graph: LintProjectGraph, subject: string) {
  const out: LintColumnLineage[] = []
  for (const m of graph.models.values()) {
    if (m.table.toLowerCase() !== subject && m.lineage.tables.some((t) => t.toLowerCase() === subject)) {
      out.push(m.lineage)
    }
  }
  for (const m of graph.metrics) {
    if (m.lineage.tables.some((t) => t.toLowerCase() === subject)) out.push(m.lineage)
  }
  for (const w of graph.widgets) {
    if (w.lineage.tables.some((t) => t.toLowerCase() === subject)) out.push(w.lineage)
  }
  return out
}

function usedColsOf(readers: readonly LintColumnLineage[], subject: string) {
  const used = new Set<string>()
  for (const lineage of readers) {
    for (const out of lineage.outputs) {
      for (const s of out.sources) if (s.table.toLowerCase() === subject) used.add(s.column.toLowerCase())
    }
    for (const f of lineage.filters) if (f.table.toLowerCase() === subject) used.add(f.column.toLowerCase())
  }
  return used
}

function wideColumnsOf(entries: readonly string[]) {
  const wide: string[] = []
  for (const entry of entries) {
    const space = entry.indexOf(' ')
    if (space < 1) continue
    const name = entry.slice(0, space)
    if (!BOOKKEEPING_COLS.has(name.toLowerCase()) && isWideType(entry.slice(space + 1))) wide.push(name)
  }
  return wide
}

export function checkUnusedWideColumns(input: {
  modelName: string
  builtRows: number
  columns: readonly string[]
  graph: LintProjectGraph
  declaredDimensions?: readonly string[]
  where: string
}): SqlLintWarning[] {
  if (input.builtRows < 100_000) return []
  const subject = `models.${input.modelName}`.toLowerCase()
  const readers = directReadersOf(input.graph, subject)
  if (readers.length === 0 || readers.some((r) => r.partial)) return []
  const used = usedColsOf(readers, subject)
  for (const dim of input.declaredDimensions ?? []) used.add(dim.toLowerCase())
  const unused = wideColumnsOf(input.columns).filter((col) => !used.has(col.toLowerCase()))
  if (unused.length < 3 && !unused.some((col) => WIDE_NAME_RE.test(col))) return []
  const shown = unused.slice(0, 5).join(', ')
  const extra = unused.length > 5 ? ` (+${unused.length - 5} more)` : ''
  return [
    {
      code: 'unused-wide-columns',
      where: input.where,
      message: `Model materializes ${unused.length} unread wide/text/JSON column(s) across ${input.builtRows} rows (${shown}${extra}); no downstream reader projects or filters them.`,
      fix: `Drop unused wide columns (${shown}) from models.${input.modelName} to shrink storage and speed up rebuilds.`,
    },
  ]
}

function isAggFn(fn: string) {
  return ADDITIVE_FNS.has(fn) || NON_ADDITIVE_RE.test(fn) || OTHER_AGG_RE.test(fn)
}

export function nonAdditiveLabel(expr: SqlAstExpression) {
  if (expr.class !== 'FUNCTION') return null
  const fn = lowerText(expr.function_name)
  if (!isAggFn(fn)) return null
  if (expr.distinct === true) return `${fn.toUpperCase()}(DISTINCT ...)`
  return NON_ADDITIVE_RE.test(fn) ? fn.toUpperCase() : null
}

export function additiveKind(expr: SqlAstExpression): AdditiveFn | null {
  if (expr.class !== 'FUNCTION' || expr.distinct === true) return null
  const fn = lowerText(expr.function_name)
  if (fn === 'count_star' || fn === 'count') return 'count'
  return fn === 'sum' || fn === 'min' || fn === 'max' ? fn : null
}

export function modelAstOf(asts: AstMap, model: LintModelNode) {
  return (
    asts.get(model.name) ??
    asts.get(model.table) ??
    asts.get(model.name.toLowerCase()) ??
    asts.get(model.table.toLowerCase())
  )
}

export function colRefsOf(value: unknown) {
  const cols = new Set<string>()
  walkAstExpressions(value, (expr) => {
    if (expr.class !== 'COLUMN_REF' || !Array.isArray(expr.column_names)) return
    const last = expr.column_names.at(-1)
    if (last !== undefined) cols.add(last.toLowerCase())
  })
  return cols
}

export function aggCallsOf(value: unknown) {
  const calls: SqlAstExpression[] = []
  walkAstExpressions(value, (expr) => {
    if (expr.class === 'FUNCTION' && isAggFn(lowerText(expr.function_name))) calls.push(expr)
  })
  return calls
}

export function truncGrainOf(expr: SqlAstExpression) {
  let rank = -1
  walkAstExpressions(expr, (node) => {
    if (rank >= 0 || node.class !== 'FUNCTION' || lowerText(node.function_name) !== 'date_trunc') return
    const unit = positionalArgs(node)[0]
    if (unit?.class === 'CONSTANT' && unit.literal?.kind === 'STRING') {
      rank = GRAINS.indexOf(unit.literal.text.toLowerCase())
    }
  })
  return rank >= 0 ? rank : null
}

export function addGrain(map: Map<string, number>, col: string, grain: number | null) {
  if (grain === null) return
  const prev = map.get(col)
  if (prev === undefined || grain < prev) map.set(col, grain)
}

export function groupDimsOf(node: SqlAstQueryNode) {
  const dims = colRefsOf(node.where_clause)
  const grouped = new Set<string>()
  const grains = new Map<string, number>()
  const rawGroups =
    (node.group_expressions?.length ?? 0) > 0
      ? (node.group_expressions ?? [])
      : node.aggregate_handling === 'FORCE_AGGREGATES'
        ? (node.select_list ?? []).filter((expr) => aggCallsOf(expr).length === 0)
        : []
  for (const raw of rawGroups) {
    const resolved = resolveGroupByExpr(raw, node)
    const grain = truncGrainOf(resolved)
    for (const col of colRefsOf(resolved)) {
      dims.add(col)
      grouped.add(col)
      addGrain(grains, col, grain)
    }
  }
  return { dims, grouped, grains }
}
