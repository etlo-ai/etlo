import type { SqlAstExpression, SqlAstQueryNode, SqlAstStatement } from '../../db/sql-ast.ts'
import type { TableStorageClustering } from '../../db/warehouse-storage.ts'
import { AGGREGATE_FNS } from '../../shared/sql-aggregates.ts'
import {
  childExpressionsOf,
  collectSelectContexts,
  inferExpressionType,
  inferSelectOutputColumns,
  isLocalizingCall,
  isRecord,
  lookupCatalogTable,
  lowerText,
  positionalArgs,
  resolveColumnType,
  stringLiteralText,
  walkAstExpressions,
  type CatalogIndex,
  type CatalogTableInfo,
  type ColumnSemanticType,
  type OutputColumn,
  type RelationScope,
  type SqlLintWarning,
} from './ast.ts'
import {
  normalizePlanTable,
  parseExplainPlan,
  planCardinality,
  planExtraStrings,
  walkPlanNodes,
  type ExplainPlanNode,
} from './plan-rules.ts'

const ROW_GROUP_SIZE = 122_880
const BOOKKEEPING_COLUMNS = new Set([
  '_deleted',
  '_synced_at',
  '_sync_errors',
  '_valid_from',
  '_valid_to',
  '_active',
])
const NON_SARGABLE_TIME_FNS = new Set([
  'date_trunc',
  'local_time',
  'timezone',
  'strftime',
  'date',
  'to_date',
  '+',
  '-',
])
const PERIODIC_PARTS = new Set([
  'month',
  'day',
  'hour',
  'dow',
  'dayofweek',
  'isodow',
  'doy',
  'dayofyear',
  'week',
  'weekofyear',
  'quarter',
  'dayofmonth',
  'minute',
  'second',
  'yearweek',
])
const PERIODIC_UNARY_FNS = new Set([...PERIODIC_PARTS, 'dayname', 'monthname'])
const LIKE_OPS = new Set([
  '~~',
  '~~*',
  '!~~',
  '!~~*',
  'like_escape',
  'ilike_escape',
  'prefix',
  'contains',
  'suffix',
])
const TEMPORAL_TYPES: ReadonlySet<ColumnSemanticType> = new Set(['TIMESTAMP', 'DATE'])

interface NonSargableHit {
  column: string
  viaDateTrunc: boolean
  reason: string
}

export function hasAggregateCall(expressions: readonly SqlAstExpression[] | undefined): boolean {
  const walk = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(walk)
    if (!isRecord(value) || value.class === 'SUBQUERY') return false
    if (value.class === 'FUNCTION' && AGGREGATE_FNS.has(lowerText(value.function_name))) return true
    return Object.values(value).some(walk)
  }
  return walk(expressions)
}

function isTemporalType(type: ColumnSemanticType | null): boolean {
  return type === 'TIMESTAMP' || type === 'DATE' || type === 'LOCAL_TIMESTAMP'
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchColumnRefType(
  expr: SqlAstExpression,
  relations: readonly RelationScope[],
  allowed: ReadonlySet<ColumnSemanticType>,
): string | null {
  const type = resolveColumnType(expr.column_names, relations)
  return type !== null && allowed.has(type) ? (expr.column_names?.join('.') ?? 'timestamp') : null
}

export function findColumnOfTypes(
  expr: SqlAstExpression | null | undefined,
  relations: readonly RelationScope[],
  allowed: ReadonlySet<ColumnSemanticType>,
  stopAtLocalizing: boolean,
): string | null {
  if (!expr || expr.class === 'SUBQUERY') return null
  if (stopAtLocalizing && isLocalizingCall(expr)) return null
  if (expr.class === 'COLUMN_REF') return matchColumnRefType(expr, relations, allowed)
  for (const child of childExpressionsOf(expr)) {
    const hit = findColumnOfTypes(child, relations, allowed, stopAtLocalizing)
    if (hit !== null) return hit
  }
  return null
}

function planTextMentionsColumn(text: string, col: string): boolean {
  return new RegExp(`(?:^|[^a-zA-Z0-9_])"?${escapeRegex(col)}"?(?:$|[^a-zA-Z0-9_])`, 'i').test(text)
}

function bareColumnName(col: string): string {
  const dot = col.lastIndexOf('.')
  return (dot >= 0 ? col.slice(dot + 1) : col).toLowerCase()
}

function planFoldedDateTrunc(roots: readonly ExplainPlanNode[], column: string): boolean {
  if (roots.length === 0) return false
  const bare = bareColumnName(column)
  let unpruned = false
  walkPlanNodes(roots, (node) => {
    if (unpruned) return
    if (node.name === 'FILTER') {
      if (
        planExtraStrings(node, 'Expression').some(
          (t) => /date_trunc\(/i.test(t) || planTextMentionsColumn(t, bare),
        )
      ) {
        unpruned = true
      }
    } else if (node.name === 'SEQ_SCAN') {
      if (planExtraStrings(node, 'Filters').some((t) => /date_trunc\(/i.test(t))) unpruned = true
    }
  })
  return !unpruned
}

function directChildSeqScan(node: ExplainPlanNode): ExplainPlanNode | null {
  let cur: ExplainPlanNode | undefined = node.children[0]
  while (cur && cur.name === 'PROJECTION') {
    if (cur.children.length !== 1) return null
    cur = cur.children[0]
  }
  return cur && cur.name === 'SEQ_SCAN' ? cur : null
}

function scanLargeTableInfo(scan: ExplainPlanNode, catalog: CatalogIndex): CatalogTableInfo | null {
  const tableRaw = planExtraStrings(scan, 'Table')[0]
  if (!tableRaw) return null
  const info = lookupCatalogTable(catalog, normalizePlanTable(tableRaw))
  if (!info) return null
  return Math.max(info.rows ?? 0, planCardinality(scan) ?? 0) >= ROW_GROUP_SIZE ? info : null
}

function findUnprunedTemporalCol(
  info: CatalogTableInfo,
  filterExpr: string,
  scanFilters: string,
): string | null {
  const hasOptional = /optional:/i.test(scanFilters)
  for (const [col, type] of info.columnTypes) {
    if (type !== 'TIMESTAMP' && type !== 'DATE') continue
    if (!planTextMentionsColumn(filterExpr, col)) continue
    if (hasOptional && planTextMentionsColumn(scanFilters, col)) continue
    return col
  }
  return null
}

function findPlanResidualTemporalFilter(
  roots: readonly ExplainPlanNode[],
  catalog: CatalogIndex,
): string | null {
  let hit: string | null = null
  walkPlanNodes(roots, (node) => {
    if (hit !== null || node.name !== 'FILTER') return
    const scan = directChildSeqScan(node)
    const info = scan ? scanLargeTableInfo(scan, catalog) : null
    if (!scan || !info) return
    hit = findUnprunedTemporalCol(
      info,
      planExtraStrings(node, 'Expression').join(' '),
      planExtraStrings(scan, 'Filters').join(' '),
    )
  })
  return hit
}

function isNoopTemporalCast(
  child: SqlAstExpression | null | undefined,
  targetType: string,
  relations: readonly RelationScope[],
): boolean {
  if (child?.class !== 'COLUMN_REF') return false
  const src = resolveColumnType(child.column_names, relations)
  return (
    (src === 'TIMESTAMP' && targetType.startsWith('timestamp')) || (src === 'DATE' && targetType === 'date')
  )
}

function transformedCastTemporal(
  expr: SqlAstExpression,
  relations: readonly RelationScope[],
): NonSargableHit | null {
  const typeExpr = isRecord(expr.type_expr) ? expr.type_expr : null
  const targetType = lowerText(typeExpr?.type_name)
  const childCol = findColumnOfTypes(expr.child, relations, TEMPORAL_TYPES, false)
  if (childCol === null || isNoopTemporalCast(expr.child, targetType, relations)) return null
  if (targetType.startsWith('timestamp')) return transformedTemporalOnSide(expr.child, relations)
  return { column: childCol, viaDateTrunc: false, reason: `CAST to ${targetType || 'another type'}` }
}

function transformedExtractTemporal(
  fn: string,
  args: readonly SqlAstExpression[],
  relations: readonly RelationScope[],
): NonSargableHit | null {
  const part = stringLiteralText(args[0])?.trim().toLowerCase() ?? ''
  if (!PERIODIC_PARTS.has(part)) return null
  const col = findColumnOfTypes(args[1], relations, TEMPORAL_TYPES, false)
  return col !== null ? { column: col, viaDateTrunc: false, reason: `${fn}(${part})` } : null
}

function transformedFunctionTemporal(
  expr: SqlAstExpression,
  relations: readonly RelationScope[],
): NonSargableHit | null {
  const fn = lowerText(expr.function_name)
  if (fn === 'local_day_start') return null
  const args = positionalArgs(expr)
  if (fn === 'extract' || fn === 'date_part') return transformedExtractTemporal(fn, args, relations)
  if (!NON_SARGABLE_TIME_FNS.has(fn) && !PERIODIC_UNARY_FNS.has(fn)) return null
  for (const arg of args) {
    const col = findColumnOfTypes(arg, relations, TEMPORAL_TYPES, false)
    if (col !== null) return { column: col, viaDateTrunc: fn === 'date_trunc', reason: fn }
  }
  return null
}

function transformedTemporalOnSide(
  expr: SqlAstExpression | null | undefined,
  relations: readonly RelationScope[],
): NonSargableHit | null {
  if (!expr) return null
  if (expr.class === 'CAST') return transformedCastTemporal(expr, relations)
  if (expr.class === 'FUNCTION') return transformedFunctionTemporal(expr, relations)
  return null
}

function findCrossColumnOrTemporal(
  children: readonly SqlAstExpression[] | undefined,
  relations: readonly RelationScope[],
): NonSargableHit | null {
  if (!children || children.length < 2) return null
  let temporalCol: string | null = null
  const cols = new Set<string>()
  walkAstExpressions(
    children,
    (expr) => {
      if (expr.class !== 'COLUMN_REF' || !Array.isArray(expr.column_names)) return
      const key = expr.column_names.at(-1)?.toLowerCase()
      if (key === undefined) return
      cols.add(key)
      const type = resolveColumnType(expr.column_names, relations)
      if (temporalCol === null && (type === 'TIMESTAMP' || type === 'DATE')) {
        temporalCol = expr.column_names.join('.')
      }
    },
    true,
  )
  return temporalCol !== null && cols.size >= 2
    ? { column: temporalCol, viaDateTrunc: false, reason: 'cross-column OR' }
    : null
}

function findNonSargableInList(
  children: readonly SqlAstExpression[] | undefined,
  relations: readonly RelationScope[],
): NonSargableHit | null {
  for (const child of children ?? []) {
    const hit = findNonSargableInPredicate(child, relations)
    if (hit !== null) return hit
  }
  return null
}

function findNonSargableOperator(
  expr: SqlAstExpression,
  relations: readonly RelationScope[],
): NonSargableHit | null {
  if (expr.type === 'OPERATOR_NOT') return findNonSargableInList(expr.children, relations)
  if (expr.type === 'COMPARE_IN' || expr.type === 'COMPARE_NOT_IN') {
    return transformedTemporalOnSide(expr.children?.[0], relations)
  }
  return null
}

function findNonSargableInPredicate(
  expr: SqlAstExpression | null | undefined,
  relations: readonly RelationScope[],
): NonSargableHit | null {
  if (!expr) return null
  switch (expr.class) {
    case 'CONJUNCTION':
      return (
        findNonSargableInList(expr.children, relations) ??
        (expr.type === 'CONJUNCTION_OR' ? findCrossColumnOrTemporal(expr.children, relations) : null)
      )
    case 'COMPARISON':
      return (
        transformedTemporalOnSide(expr.left, relations) ?? transformedTemporalOnSide(expr.right, relations)
      )
    case 'BETWEEN':
      return isRecord(expr.input)
        ? transformedTemporalOnSide(expr.input as SqlAstExpression, relations)
        : null
    case 'FUNCTION':
      return LIKE_OPS.has(lowerText(expr.function_name))
        ? transformedTemporalOnSide(positionalArgs(expr)[0], relations)
        : null
    default:
      return findNonSargableOperator(expr, relations)
  }
}

export function checkNonSargableTimeWhere(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
  planJson?: string | null,
): SqlLintWarning[] {
  const planRoots = parseExplainPlan(planJson)
  for (const ctx of collectSelectContexts(statements, catalog)) {
    const hit = findNonSargableInPredicate(ctx.node.where_clause, ctx.relations)
    if (hit === null) continue
    if (hit.viaDateTrunc && planRoots.length > 0 && planFoldedDateTrunc(planRoots, hit.column)) continue
    return [
      {
        code: 'non-sargable-time-where',
        where,
        message: `WHERE predicate applies ${hit.reason} to temporal column "${hit.column}", disabling DuckDB row-group pruning.`,
        fix: `Compare raw "${hit.column}" against half-open bounds using local_day_start(${hit.column}, 'YYYY-MM-DD') (or {{period: ${hit.column}}} in widgets).`,
      },
    ]
  }
  const planCol = findPlanResidualTemporalFilter(planRoots, catalog)
  if (planCol === null) return []
  return [
    {
      code: 'non-sargable-time-where',
      where,
      message: `WHERE filter on temporal column "${planCol}" remains as a residual FILTER above SEQ_SCAN, disabling row-group pruning.`,
      fix: `Rewrite the predicate as direct range bounds on raw "${planCol}" so DuckDB pushes zonemap filters into SEQ_SCAN.`,
    },
  ]
}

function firstOrderExpression(node: SqlAstQueryNode): SqlAstExpression | null {
  for (const mod of node.modifiers ?? []) {
    if (!isRecord(mod) || mod.type !== 'ORDER_MODIFIER' || !Array.isArray(mod.orders)) continue
    const first = mod.orders[0]
    if (isRecord(first) && isRecord(first.expression)) return first.expression as SqlAstExpression
  }
  return null
}

function columnRefIsTemporal(
  names: readonly string[],
  outputCols: readonly OutputColumn[],
  relations: readonly RelationScope[],
): boolean {
  const single = names.length === 1 ? names[0]?.toLowerCase() : undefined
  if (single !== undefined) {
    const matched = outputCols.find((col) => col.name === single)
    if (matched) return isTemporalType(matched.type)
  }
  return isTemporalType(resolveColumnType(names, relations))
}

function orderExprReferencesTemporal(
  expr: SqlAstExpression,
  outputCols: readonly OutputColumn[],
  relations: readonly RelationScope[],
): boolean {
  if (expr.class === 'CONSTANT' && expr.literal?.kind === 'INTEGER') {
    return isTemporalType(outputCols[Number(expr.literal.text) - 1]?.type ?? null)
  }
  if (expr.class === 'COLUMN_REF' && Array.isArray(expr.column_names)) {
    return columnRefIsTemporal(expr.column_names, outputCols, relations)
  }
  if (isTemporalType(inferExpressionType(expr, relations))) return true
  return childExpressionsOf(expr).some((child) => orderExprReferencesTemporal(child, outputCols, relations))
}

function describeOrderExpr(expr: SqlAstExpression, outputCols: readonly OutputColumn[]): string {
  if (expr.class === 'CONSTANT' && expr.literal?.kind === 'INTEGER') {
    const col = outputCols[Number(expr.literal.text) - 1]
    return col?.name ?? `column #${expr.literal.text}`
  }
  if (expr.class === 'COLUMN_REF' && Array.isArray(expr.column_names)) return expr.column_names.join('.')
  return 'a non-temporal expression'
}

function findTemporalModelOutput(cols: readonly OutputColumn[]): OutputColumn | null {
  return (
    cols.find(
      (col) => isTemporalType(col.type) && (col.name === null || !BOOKKEEPING_COLUMNS.has(col.name)),
    ) ?? null
  )
}

function rootSelectRelations(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  root: SqlAstQueryNode,
): readonly RelationScope[] {
  return collectSelectContexts(statements, catalog).find((ctx) => ctx.node === root)?.relations ?? []
}

export function checkOrderByDisablesClustering(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  builtRows: number,
  where: string,
): SqlLintWarning[] {
  if (builtRows < ROW_GROUP_SIZE) return []
  const root = statements[0]?.node
  const orderExpr = root ? firstOrderExpression(root) : null
  if (!root || orderExpr === null) return []
  const outputCols = inferSelectOutputColumns(root, catalog)
  const temporalOutput = findTemporalModelOutput(outputCols)
  if (temporalOutput === null) return []
  if (orderExprReferencesTemporal(orderExpr, outputCols, rootSelectRelations(statements, catalog, root))) {
    return []
  }
  const timeCol = temporalOutput.name ?? 'the timestamp column'
  return [
    {
      code: 'order-by-disables-clustering',
      where,
      message: `Top-level ORDER BY ${describeOrderExpr(orderExpr, outputCols)} on a ${builtRows}-row model skips automatic time clustering on "${timeCol}".`,
      fix: `Remove the top-level ORDER BY so Etlo clusters by "${timeCol}" automatically, or order by "${timeCol}" instead.`,
    },
  ]
}

function filterHasRangeOnColumn(filterText: string, colName: string): boolean {
  const escaped = escapeRegex(colName)
  if (new RegExp(`(?:^|[^a-zA-Z0-9_])"?${escaped}"?\\s*(?:>=|>|<=|<|\\bbetween\\b)`, 'i').test(filterText)) {
    return true
  }
  return new RegExp(`(?:>=|>|<=|<)\\s*"?${escaped}"?(?:$|[^a-zA-Z0-9_])`, 'i').test(filterText)
}

function indexStorageByLower(
  storage: ReadonlyMap<string, TableStorageClustering>,
): Map<string, TableStorageClustering> {
  const map = new Map<string, TableStorageClustering>()
  for (const [key, value] of storage) {
    map.set(lowerText(key), value)
    map.set(lowerText(value.table), value)
  }
  return map
}

function whereReferencedColumns(statements: readonly SqlAstStatement[], catalog: CatalogIndex): Set<string> {
  const cols = new Set<string>()
  for (const ctx of collectSelectContexts(statements, catalog)) {
    if (!ctx.node.where_clause) continue
    walkAstExpressions(ctx.node.where_clause, (expr) => {
      if (expr.class !== 'COLUMN_REF' || !Array.isArray(expr.column_names)) return
      const last = expr.column_names.at(-1)
      if (last !== undefined) cols.add(last.toLowerCase())
    })
  }
  return cols
}

function findUnclusteredRangeColumn(
  clustering: TableStorageClustering,
  filters: readonly string[],
  whereCols: ReadonlySet<string>,
): { column: string; overlaps: number } | null {
  for (const [column, state] of clustering.columns) {
    if (
      !state.sorted &&
      whereCols.has(column.toLowerCase()) &&
      filters.some((text) => filterHasRangeOnColumn(text, column))
    ) {
      return { column, overlaps: state.overlaps }
    }
  }
  return null
}

function unclusteredRangeFix(table: string, column: string): string {
  if (table.toLowerCase().startsWith('models.')) {
    return `Cluster ${table} by "${column}" (ORDER BY "${column}" in its model or set partitionBy: "${column}").`
  }
  return `Create a model over ${table} clustered by "${column}" (ORDER BY "${column}" or partitionBy: "${column}").`
}

export function checkUnclusteredRangeFilter(
  planJson: string | null,
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  storage: ReadonlyMap<string, TableStorageClustering>,
  where: string,
): SqlLintWarning[] {
  if (!planJson || storage.size === 0) return []
  const whereCols = whereReferencedColumns(statements, catalog)
  if (whereCols.size === 0) return []
  const roots = parseExplainPlan(planJson)
  if (roots.length === 0) return []
  const storageByLower = indexStorageByLower(storage)
  let hit: { table: string; rowGroups: number; column: string; overlaps: number } | null = null
  walkPlanNodes(roots, (node) => {
    if (hit !== null || node.name !== 'SEQ_SCAN') return
    const tableRaw = planExtraStrings(node, 'Table')[0]
    const clustering = tableRaw ? storageByLower.get(normalizePlanTable(tableRaw)) : undefined
    if (!clustering || clustering.rowGroups < 2) return
    const filters = planExtraStrings(node, 'Filters')
    const badCol = filters.length > 0 ? findUnclusteredRangeColumn(clustering, filters, whereCols) : null
    if (badCol) hit = { table: clustering.table, rowGroups: clustering.rowGroups, ...badCol }
  })
  if (hit === null) return []
  const found: { table: string; rowGroups: number; column: string; overlaps: number } = hit
  return [
    {
      code: 'unclustered-range-filter',
      where,
      message: `Range filter on ${found.table}."${found.column}" scans ${found.rowGroups} overlapping row groups (${found.overlaps} overlaps), preventing zonemap pruning.`,
      fix: unclusteredRangeFix(found.table, found.column),
    },
  ]
}
