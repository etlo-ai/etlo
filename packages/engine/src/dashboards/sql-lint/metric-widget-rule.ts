import type { SqlAstExpression, SqlAstParser, SqlAstQueryNode, SqlAstStatement } from '../../db/sql-ast.ts'
import { inlineParams } from '../../shared/query-params.ts'
import type { DashboardDef, WidgetDef } from '../../shared/types.ts'
import { compileWidgetQuery } from '../compile/index.ts'
import { ANALYSIS_DAY, type FilterValues } from '../filters.ts'
import {
  isRecord,
  lowerText,
  referencedCatalogTables,
  type CatalogIndex,
  type SqlLintWarning,
} from './ast.ts'
import { hasAggregateCall } from './storage-rules.ts'

const METRIC_REPLACEABLE_WIDGET_TYPES = new Set(['kpi', 'bar', 'line', 'area', 'pie'])
const LARGE_MODEL_METRIC_THRESHOLD = 100_000
const METRIC_AGG_FNS = new Set(['sum', 'count', 'count_star', 'avg', 'min', 'max'])

const IGNORED_AST_KEYS = new Set(['alias', 'query_location', 'query_location_length'])

function canonicalAstValue(value: unknown, preserveCase = false): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalAstValue(item, preserveCase))
  if (!isRecord(value)) return typeof value === 'string' && !preserveCase ? value.toLowerCase() : value
  const out: Record<string, unknown> = {}
  const nextPreserve = preserveCase || value.class === 'CONSTANT'
  for (const key of Object.keys(value).sort()) {
    if (IGNORED_AST_KEYS.has(key)) continue
    out[key] = canonicalAstValue(value[key], nextPreserve || key === 'literal')
  }
  return out
}

function isSimpleAggExpr(expr: SqlAstExpression): boolean {
  if (expr.class === 'FUNCTION' && METRIC_AGG_FNS.has(lowerText(expr.function_name))) return true
  return hasAggregateCall([expr])
}

function collectAggExprSignatures(selectList: readonly SqlAstExpression[] | undefined): Set<string> {
  const sigs = new Set<string>()
  for (const expr of selectList ?? []) {
    if (!isSimpleAggExpr(expr)) continue
    sigs.add(JSON.stringify(canonicalAstValue(expr)))
  }
  return sigs
}

function isTrueLiteral(expr: SqlAstExpression): boolean {
  if (expr.class !== 'CONSTANT') return false
  return expr.literal?.kind === 'BOOLEAN' && expr.literal.text.toLowerCase() === 'true'
}

function collectConjuncts(expr: SqlAstExpression | null | undefined, out: Set<string>): void {
  if (!expr || isTrueLiteral(expr)) return
  if (expr.class === 'CONJUNCTION' && expr.type === 'CONJUNCTION_AND') {
    for (const child of expr.children ?? []) collectConjuncts(child, out)
    return
  }
  out.add(JSON.stringify(canonicalAstValue(expr)))
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

function effectiveSelectNode(
  statements: readonly SqlAstStatement[],
  widget: WidgetDef,
): SqlAstQueryNode | null {
  const root = statements[0]?.node
  if (!root) return null
  if (!widget.rows?.trim()) return root
  const from = root.from_table
  if (from?.type === 'SUBQUERY' && from.alias === '_q') return from.subquery?.node ?? root
  return root
}

function openFilterValues(filters: DashboardDef['filters']): FilterValues {
  const values: FilterValues = {}
  for (const filter of filters ?? []) {
    if (filter.type === 'date_range') values[filter.id] = 'all_time'
    else if (filter.type === 'grain') values[filter.id] = 'month'
    else values[filter.id] = null
  }
  return values
}

function sampleBreakdown(widget: WidgetDef): string | null {
  if (!widget.breakdowns || widget.breakdowns.length === 0) return null
  return widget.breakdown ?? widget.breakdowns[0]?.column ?? null
}

function rowsSubqueryWhere(root: SqlAstQueryNode, hasRows: boolean): SqlAstExpression | null | undefined {
  if (!hasRows) return undefined
  const from = root.from_table
  if (from?.type !== 'SUBQUERY' || from.alias !== '_q') return undefined
  return from.subquery?.node.where_clause
}

function collectWidgetNodeConjuncts(root: SqlAstQueryNode, hasRows: boolean): Set<string> | null {
  const from = root.from_table
  if (from?.type === 'SUBQUERY' && (!hasRows || from.alias !== '_q')) return null
  const out = new Set<string>()
  collectConjuncts(root.where_clause, out)
  collectConjuncts(rowsSubqueryWhere(root, hasRows), out)
  for (const entry of root.cte_map?.map ?? []) {
    if (entry.key.toLowerCase() === 'rows') collectConjuncts(entry.value.query_node?.where_clause, out)
  }
  return out
}

async function widgetHardcodedConjuncts(
  parseSqlAst: SqlAstParser['parseSqlAst'],
  widget: WidgetDef,
  filters: DashboardDef['filters'],
): Promise<Set<string> | null> {
  if (!widget.sql?.trim()) return null
  try {
    const compiled = compileWidgetQuery(widget, filters, openFilterValues(filters), ANALYSIS_DAY, {
      breakdown: sampleBreakdown(widget),
    })
    const parsed = await parseSqlAst(inlineParams(compiled.sql, compiled.params))
    if (parsed.kind !== 'parsed') return null
    const root = parsed.statements[0]?.node
    if (!root || root.type !== 'SELECT_NODE') return null
    return collectWidgetNodeConjuncts(root, Boolean(widget.rows?.trim()))
  } catch {
    return null
  }
}

function singleLargeModelRef(statements: readonly SqlAstStatement[], catalog: CatalogIndex) {
  const refs = referencedCatalogTables(statements, catalog)
  if (refs.length !== 1) return null
  const only = refs[0]
  if (
    !only ||
    !only.table.startsWith('models.') ||
    only.rows === null ||
    only.rows < LARGE_MODEL_METRIC_THRESHOLD
  ) {
    return null
  }
  return only
}

function candidateMetricsForModel(
  widgetSigs: ReadonlySet<string>,
  modelTable: string,
  catalog: CatalogIndex,
  metricAsts: ReadonlyMap<string, readonly SqlAstStatement[]>,
): { id: string; where: SqlAstExpression | null | undefined }[] {
  const matched: { id: string; where: SqlAstExpression | null | undefined }[] = []
  for (const [key, mStmts] of metricAsts) {
    if (!key.startsWith('metric:')) continue
    const refs = referencedCatalogTables(mStmts, catalog)
    if (refs.length !== 1 || refs[0]?.table !== modelTable) continue
    const node = mStmts[0]?.node
    const mSigs = collectAggExprSignatures(node?.select_list)
    if ([...mSigs].some((sig) => widgetSigs.has(sig))) {
      matched.push({ id: key.slice('metric:'.length), where: node?.where_clause })
    }
  }
  return matched
}

function formatSuggestion(matched: readonly string[]): string {
  if (matched.length === 1) return `metric: "${matched[0] ?? ''}"`
  return `metrics: [${matched.map((id) => `"${id}"`).join(', ')}] (with columns.<id>.mark/axis for dual-axis combos)`
}

function filterByMatchingPredicates(
  candidates: readonly { id: string; where: SqlAstExpression | null | undefined }[],
  widgetPredicates: ReadonlySet<string>,
): string[] {
  return candidates
    .filter((candidate) => {
      const metricPredicates = new Set<string>()
      collectConjuncts(candidate.where, metricPredicates)
      return sameStringSet(widgetPredicates, metricPredicates)
    })
    .map((candidate) => candidate.id)
    .sort()
}

function selectPreferMetricCandidates(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  widget: WidgetDef,
  metricAsts: ReadonlyMap<string, readonly SqlAstStatement[]> | undefined,
) {
  if (!metricAsts || metricAsts.size === 0 || !METRIC_REPLACEABLE_WIDGET_TYPES.has(widget.type)) return null
  const large = singleLargeModelRef(statements, catalog)
  if (!large) return null
  const root = effectiveSelectNode(statements, widget)
  if (!root || root.type !== 'SELECT_NODE' || root.having) return null
  const widgetSigs = collectAggExprSignatures(root.select_list)
  if (widgetSigs.size === 0) return null
  const candidates = candidateMetricsForModel(widgetSigs, large.table, catalog, metricAsts)
  return candidates.length > 0 ? { large, candidates } : null
}

export async function checkPreferMetricWidget(input: {
  statements: readonly SqlAstStatement[]
  catalog: CatalogIndex
  widget: WidgetDef
  filters: DashboardDef['filters']
  metricAsts: ReadonlyMap<string, readonly SqlAstStatement[]> | undefined
  parseSqlAst: SqlAstParser['parseSqlAst']
  where: string
}): Promise<SqlLintWarning[]> {
  const found = selectPreferMetricCandidates(input.statements, input.catalog, input.widget, input.metricAsts)
  if (!found) return []
  const widgetPredicates = await widgetHardcodedConjuncts(input.parseSqlAst, input.widget, input.filters)
  const matched = widgetPredicates ? filterByMatchingPredicates(found.candidates, widgetPredicates) : []
  if (matched.length === 0) return []
  return [
    {
      code: 'prefer-metric-widget',
      where: input.where,
      message: `Raw SQL ${input.widget.type} widget "${input.widget.id}" scans ${found.large.displayName} (${found.large.rows} rows) and duplicates existing metric(s): ${matched.join(', ')}.`,
      fix: `Use ${formatSuggestion(matched)} instead of sql/rows so automatic metric rollups accelerate this widget.`,
    },
  ]
}
