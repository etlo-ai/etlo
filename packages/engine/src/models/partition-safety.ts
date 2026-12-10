import { canonicalTableRef, isRecord } from '../db/sql-ast-scope.ts'
import type {
  SqlAstExpression,
  SqlAstQueryNode,
  SqlAstResult,
  SqlAstStatement,
  SqlAstTableRef,
} from '../db/sql-ast.ts'
import { extractColumnLineage } from '../db/sql-column-lineage.ts'
import type { PartitionFallbackReason, PartitionSafetyDiagnosis } from '../shared/partition-safety.ts'
import { AGGREGATE_FNS } from '../shared/sql-aggregates.ts'

export type { PartitionFallbackReason, PartitionSafetyDiagnosis }

const UNSAFE_NODE_TYPES = new Set(
  'TABLE_FUNCTION RECURSIVE_CTE_NODE LIMIT_MODIFIER LIMIT_PERCENT_MODIFIER'.split(' '),
)

interface SafetyCheck {
  safe: boolean
  usesLocalTime: boolean
}

type CteCounts = ReadonlyMap<string, ReadonlyMap<string, number>>
type TableColumns = ReadonlyMap<string, readonly string[]>
type Reasons = Set<PartitionFallbackReason>

const UNSAFE: SafetyCheck = { safe: false, usesLocalTime: false }
const SAFE: SafetyCheck = { safe: true, usesLocalTime: false }

function lower(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : ''
}

function outputNameOf(expr: SqlAstExpression, index: number): string {
  if (expr.alias && expr.alias !== '') return expr.alias
  if (expr.class === 'COLUMN_REF' && expr.column_names && expr.column_names.length > 0) {
    return expr.column_names[expr.column_names.length - 1] ?? `col_${index + 1}`
  }
  return `col_${index + 1}`
}

function isDateCastTarget(expr: Record<string, unknown>): boolean {
  // DuckDB: 2.0 puts CAST target in type_expr.type_name; pre-2.0 used cast_type.
  const target = expr.type_expr ?? expr.cast_type
  if (typeof target === 'string') return target.toUpperCase() === 'DATE'
  if (!isRecord(target)) return false
  if (Array.isArray(target.children) && target.children.length > 0) return false
  return lower(target.type_name) === 'date' || lower(target.id) === 'date'
}

function checkDatePreservingFunction(expr: Record<string, unknown>): SafetyCheck {
  const fn = lower(expr.function_name)
  const args = Array.isArray(expr.arguments) ? expr.arguments : []
  if (args.length !== 1 || !isRecord(args[0])) return UNSAFE
  if (fn === 'local_time') {
    const inner = checkDatePreservingExpr(args[0].expression)
    return inner.safe ? { safe: true, usesLocalTime: true } : UNSAFE
  }
  return fn === 'date' ? checkDatePreservingExpr(args[0].expression) : UNSAFE
}

function checkDatePreservingExpr(expr: unknown): SafetyCheck {
  if (!isRecord(expr)) return UNSAFE
  if (expr.class === 'COLUMN_REF') return SAFE
  if (expr.class === 'CAST' && isDateCastTarget(expr)) {
    return checkDatePreservingExpr(expr.child)
  }
  if (expr.class === 'FUNCTION') return checkDatePreservingFunction(expr)
  return UNSAFE
}

function hasUnsafeGroupSets(value: Record<string, unknown>): boolean {
  if (!Array.isArray(value.group_sets)) return false
  return value.group_sets.length > 1 || value.group_sets.some((set) => Array.isArray(set) && set.length === 0)
}

function isUnsafeAstSelf(value: Record<string, unknown>): boolean {
  if (value.class === 'WINDOW') return true
  if (typeof value.type === 'string' && UNSAFE_NODE_TYPES.has(value.type)) return true
  if (hasUnsafeGroupSets(value)) return true
  if (value.type === 'DISTINCT_MODIFIER') {
    if (Array.isArray(value.distinct_on_targets) && value.distinct_on_targets.length > 0) return true
  }
  return value.sample !== null && value.sample !== undefined
}

function hasUnsafeWindowOrNode(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUnsafeWindowOrNode)
  if (!isRecord(value)) return false
  if (isUnsafeAstSelf(value)) return true
  return Object.values(value).some(hasUnsafeWindowOrNode)
}

function mergeTableCounts(target: Map<string, number>, extra: ReadonlyMap<string, number>) {
  for (const [table, count] of extra) target.set(table, (target.get(table) ?? 0) + count)
}

function countCteScope(cteMap: unknown, cteCounts: CteCounts): CteCounts {
  if (!isRecord(cteMap) || !Array.isArray(cteMap.map) || cteMap.map.length === 0) return cteCounts
  const nextScope = new Map(cteCounts)
  for (const entry of cteMap.map) {
    if (!isRecord(entry) || !isRecord(entry.value)) continue
    const entryCounts = new Map<string, number>()
    countTableRefs(entry.value.query_node, nextScope, entryCounts)
    const key = lower(entry.key)
    if (key !== '') nextScope.set(key, entryCounts)
  }
  return nextScope
}

function countTableRefNode(value: Record<string, unknown>, cteCounts: CteCounts, out: Map<string, number>) {
  const table = lower(value.table_name)
  const cte = cteCounts.get(table)
  if (lower(value.schema_name) === '' && lower(value.catalog_name) === '' && cte !== undefined) {
    mergeTableCounts(out, cte)
    return
  }
  const ref: SqlAstTableRef = {
    type: 'BASE_TABLE',
    table_name: typeof value.table_name === 'string' ? value.table_name : undefined,
    schema_name: typeof value.schema_name === 'string' ? value.schema_name : undefined,
    catalog_name: typeof value.catalog_name === 'string' ? value.catalog_name : undefined,
  }
  const key = canonicalTableRef(ref)
  if (key !== null) out.set(key, (out.get(key) ?? 0) + 1)
}

function countTableRefs(value: unknown, cteCounts: CteCounts, out: Map<string, number>) {
  if (Array.isArray(value)) {
    for (const item of value) countTableRefs(item, cteCounts, out)
    return
  }
  if (!isRecord(value)) return
  if (value.type === 'BASE_TABLE') {
    countTableRefNode(value, cteCounts, out)
    return
  }
  const scope = countCteScope(value.cte_map, cteCounts)
  for (const [key, child] of Object.entries(value)) {
    if (key !== 'cte_map') countTableRefs(child, scope, out)
  }
}

function hasSelfJoinedPartitionSource(node: SqlAstQueryNode, sourceColsByTable: TableColumns): boolean {
  const counts = new Map<string, number>()
  countTableRefs(node, new Map(), counts)
  for (const table of sourceColsByTable.keys()) {
    if ((counts.get(table) ?? 0) > 1) return true
  }
  return false
}

function containsAggregate(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsAggregate)
  if (!isRecord(value)) return false
  if (value.class === 'FUNCTION' && AGGREGATE_FNS.has(lower(value.function_name))) return true
  return Object.values(value).some(containsAggregate)
}

function stripLocation(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripLocation)
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'query_location' || key === 'query_location_length' || key === 'alias') continue
    out[key] = stripLocation(child)
  }
  return out
}

function groupExprMatchesPartition(
  groupExpr: SqlAstExpression,
  partIndex: number,
  partCol: string,
  partExpr: SqlAstExpression,
): boolean {
  if (groupExpr.class === 'CONSTANT' && isRecord(groupExpr.value)) {
    if (Number(groupExpr.value.value) === partIndex + 1) return true
  }
  if (groupExpr.class === 'CONSTANT' && isRecord(groupExpr.literal)) {
    if (Number(groupExpr.literal.text) === partIndex + 1) return true
  }
  if (groupExpr.class === 'COLUMN_REF' && Array.isArray(groupExpr.column_names)) {
    if (lower(groupExpr.column_names[groupExpr.column_names.length - 1]) === partCol) return true
  }
  return JSON.stringify(stripLocation(groupExpr)) === JSON.stringify(stripLocation(partExpr))
}

function collectColumnNames(expr: unknown, out: Set<string>) {
  if (Array.isArray(expr)) {
    for (const item of expr) collectColumnNames(item, out)
    return
  }
  if (!isRecord(expr)) return
  if (expr.class === 'COLUMN_REF' && Array.isArray(expr.column_names) && expr.column_names.length > 0) {
    const col = lower(expr.column_names[expr.column_names.length - 1])
    if (col !== '') out.add(col)
    return
  }
  for (const child of Object.values(expr)) collectColumnNames(child, out)
}

function checkDerivedSources(
  node: SqlAstQueryNode,
  targetCols: ReadonlySet<string>,
  reasons: Reasons,
): boolean {
  const cteLocalTime = checkCtePartitionSafety(node, targetCols, reasons)
  const subLocalTime = checkFromSubquerySafety(node.from_table, targetCols, reasons)
  return cteLocalTime || subLocalTime
}

function inspectDerivedOutputs(
  list: readonly SqlAstExpression[],
  targetCols: ReadonlySet<string>,
  reasons: Reasons,
  nextTargets: Set<string>,
  aliases?: readonly string[],
): boolean {
  let usesLocalTime = false
  for (let i = 0; i < list.length; i++) {
    const expr = list[i]
    const outName = aliases?.[i]?.toLowerCase() || (expr ? outputNameOf(expr, i).toLowerCase() : '')
    if (!expr || !targetCols.has(outName)) continue
    const check = checkDatePreservingExpr(expr)
    if (!check.safe) reasons.add('cte-transform')
    usesLocalTime = usesLocalTime || check.usesLocalTime
    collectColumnNames(expr, nextTargets)
  }
  return usesLocalTime
}

function checkDerivedQuerySafety(
  query: SqlAstQueryNode,
  targetCols: ReadonlySet<string>,
  reasons: Reasons,
  propagatedTargets?: Set<string>,
  aliases?: readonly string[],
): boolean {
  if (query.type !== 'SELECT_NODE') {
    reasons.add('cte-transform')
    return false
  }
  const nextTargets = new Set<string>()
  let usesLocalTime = inspectDerivedOutputs(
    query.select_list ?? [],
    targetCols,
    reasons,
    nextTargets,
    aliases,
  )
  if (propagatedTargets) {
    for (const col of nextTargets) propagatedTargets.add(col)
  }
  if (nextTargets.size > 0) {
    const nested = checkDerivedSources(query, nextTargets, reasons)
    usesLocalTime = usesLocalTime || nested
  }
  return usesLocalTime
}

function checkFromSubquerySafety(
  ref: SqlAstTableRef | null | undefined,
  targetCols: ReadonlySet<string>,
  reasons: Reasons,
): boolean {
  if (!ref) return false
  if (ref.type === 'JOIN') {
    const left = checkFromSubquerySafety(ref.left, targetCols, reasons)
    const right = checkFromSubquerySafety(ref.right, targetCols, reasons)
    return left || right
  }
  if (ref.type === 'SUBQUERY' && ref.subquery?.node) {
    return checkDerivedQuerySafety(ref.subquery.node, targetCols, reasons, undefined, ref.column_name_alias)
  }
  return false
}

function collectUnqualifiedTableNames(value: unknown, out: Set<string>) {
  if (Array.isArray(value)) {
    for (const item of value) collectUnqualifiedTableNames(item, out)
    return
  }
  if (!isRecord(value)) return
  if (value.type === 'BASE_TABLE' && lower(value.schema_name) === '' && lower(value.catalog_name) === '') {
    const name = lower(value.table_name)
    if (name !== '') out.add(name)
    return
  }
  for (const [key, child] of Object.entries(value)) {
    if (key !== 'cte_map') collectUnqualifiedTableNames(child, out)
  }
}

function checkCtePartitionSafety(
  node: SqlAstQueryNode,
  targetCols: ReadonlySet<string>,
  reasons: Reasons,
): boolean {
  const entries = node.cte_map?.map ?? []
  if (entries.length === 0) return false
  const referenced = new Set<string>()
  collectUnqualifiedTableNames(node, referenced)
  const activeTargets = new Set(targetCols)
  let usesLocalTime = false
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]
    if (!entry || !referenced.has(lower(entry.key))) continue
    collectUnqualifiedTableNames(entry.value.query_node, referenced)
    const entryLocalTime = checkDerivedQuerySafety(
      entry.value.query_node,
      activeTargets,
      reasons,
      activeTargets,
      entry.value.aliases,
    )
    usesLocalTime = usesLocalTime || entryLocalTime
  }
  return usesLocalTime
}

function hasAggregation(node: SqlAstQueryNode, selectList: readonly SqlAstExpression[]): boolean {
  return (
    (node.group_expressions?.length ?? 0) > 0 ||
    node.aggregate_handling === 'FORCE_AGGREGATES' ||
    node.having != null ||
    selectList.some(containsAggregate)
  )
}

function partitionGroupMatches(
  node: SqlAstQueryNode,
  selectList: readonly SqlAstExpression[],
  partIndex: number,
  partCol: string,
  partExpr: SqlAstExpression,
): boolean {
  if (!hasAggregation(node, selectList) || node.aggregate_handling === 'FORCE_AGGREGATES') return true
  return (node.group_expressions ?? []).some((expr) =>
    groupExprMatchesPartition(expr, partIndex, partCol, partExpr),
  )
}

function checkPartitionSafeSelect(node: SqlAstQueryNode, partCol: string, reasons: Reasons): boolean {
  if (hasUnsafeWindowOrNode(node)) reasons.add('unsafe-node')
  const selectList = node.select_list ?? []
  const partIndex = selectList.findIndex((expr, i) => outputNameOf(expr, i).toLowerCase() === partCol)
  const partExpr = selectList[partIndex]
  const derivedTargets = new Set<string>([partCol])
  if (partExpr) collectColumnNames(partExpr, derivedTargets)
  const derivedLocalTime = checkDerivedSources(node, derivedTargets, reasons)
  if (!partExpr) {
    reasons.add('missing-column')
    return derivedLocalTime
  }
  const part = checkDatePreservingExpr(partExpr)
  if (!part.safe) reasons.add('non-date-preserving')
  if (!partitionGroupMatches(node, selectList, partIndex, partCol, partExpr)) {
    reasons.add('missing-group-by')
  }
  return derivedLocalTime || part.usesLocalTime
}

function unionAllBranches(node: SqlAstQueryNode): SqlAstQueryNode[] | null {
  if (node.type !== 'SET_OPERATION_NODE' || node.setop_type !== 'UNION' || node.setop_all !== true) {
    return null
  }
  const branches =
    node.children && node.children.length > 0
      ? node.children
      : [node.left, node.right].filter((item): item is SqlAstQueryNode => item != null)
  return branches.length > 0 ? branches : null
}

function checkPartitionSafeQuery(node: SqlAstQueryNode, partCol: string, reasons: Reasons): boolean {
  if (node.type === 'SELECT_NODE') return checkPartitionSafeSelect(node, partCol, reasons)
  if (hasUnsafeWindowOrNode(node)) reasons.add('unsafe-node')
  let usesLocalTime = checkCtePartitionSafety(node, new Set([partCol]), reasons)
  const branches = unionAllBranches(node)
  if (!branches) {
    reasons.add('unsupported-set-op')
    return usesLocalTime
  }
  for (const branch of branches) {
    const branchLocalTime = checkPartitionSafeQuery(branch, partCol, reasons)
    usesLocalTime ||= branchLocalTime
  }
  return usesLocalTime
}

function partitionSourceMap(
  statements: readonly SqlAstStatement[],
  tableColumns: TableColumns,
  partCol: string,
): Map<string, string[]> | null {
  const lineage = extractColumnLineage(statements, tableColumns)
  if (lineage.partial) return null
  const partOutput = lineage.outputs.find((out) => out.column.toLowerCase() === partCol)
  if (!partOutput || partOutput.sources.length === 0) return null
  const map = new Map<string, string[]>()
  for (const src of partOutput.sources) {
    const key = src.table.toLowerCase()
    const list = map.get(key) ?? []
    list.push(src.column)
    map.set(key, list)
  }
  return map
}

export type PartitionSafetyAnalysis =
  | { safe: true; usesLocalTime: boolean; sourceColsByTable: Map<string, string[]> }
  | { safe: false; reasons: PartitionFallbackReason[] }

export function analyzePartitionSafety(
  parsed: SqlAstResult,
  partitionBy: string,
  tableColumns: TableColumns,
): PartitionSafetyAnalysis {
  if (parsed.kind !== 'parsed' || parsed.statements.length !== 1) {
    return { safe: false, reasons: ['parse-error'] }
  }
  const statement = parsed.statements[0]
  if (!statement) return { safe: false, reasons: ['parse-error'] }
  const partCol = partitionBy.toLowerCase()
  const rootNode = statement.node
  const reasons: Reasons = new Set()
  const usesLocalTime = checkPartitionSafeQuery(rootNode, partCol, reasons)
  const sourceColsByTable = partitionSourceMap(parsed.statements, tableColumns, partCol)
  if (!sourceColsByTable) {
    if (!reasons.has('missing-column')) reasons.add('partial-lineage')
    return { safe: false, reasons: [...reasons] }
  }
  if (hasSelfJoinedPartitionSource(rootNode, sourceColsByTable)) reasons.add('self-join')
  if (reasons.size > 0) return { safe: false, reasons: [...reasons] }
  return { safe: true, usesLocalTime, sourceColsByTable }
}

export function diagnosePartitionSafety(options: {
  parsed: SqlAstResult
  partitionBy: string
  tableColumns: TableColumns
}): PartitionSafetyDiagnosis {
  const result = analyzePartitionSafety(options.parsed, options.partitionBy, options.tableColumns)
  return result.safe ? { safe: true, usesLocalTime: result.usesLocalTime } : result
}
