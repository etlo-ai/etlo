import type { SqlAstExpression, SqlAstQueryNode, SqlAstStatement, SqlAstTableRef } from '../../db/sql-ast.ts'
import { AGGREGATE_FNS } from '../../shared/sql-aggregates.ts'
import {
  collectSelectContexts,
  isRecord,
  lowerText,
  matchRelationByQualifier,
  walkAstExpressions,
  type CatalogIndex,
  type RelationScope,
  type SqlLintWarning,
} from './ast.ts'
import {
  effectiveNonProjectionParent,
  normalizePlanTable,
  parseExplainPlan,
  planCardinality,
  planExtraStrings,
  PROJECTION_ONLY,
  PROJECTION_OR_FILTER,
  scanNodeTableRows,
  subtreeMaxScanRows,
  unwrapPassthrough,
  walkPlanNodes,
  type ExplainPlanNode,
} from './plan-tree.ts'

export {
  normalizePlanTable,
  parseExplainPlan,
  planCardinality,
  planExtraStrings,
  walkPlanNodes,
  type ExplainPlanNode,
}

const UNION_DISTINCT_THRESHOLD = 10_000
const JOIN_KEY_CAST_THRESHOLD = 50_000
const SEMI_JOIN_THRESHOLD = 50_000
const APPROX_AGG_INPUT_THRESHOLD = 10_000_000
const COMPLEX_REGEX_ROW_THRESHOLD = 500_000

const ORDER_CONSUMING_PARENTS = new Set(['LIMIT', 'STREAMING_LIMIT', 'TOP_N', 'WINDOW', 'ASOF_JOIN'])
const GROUP_BY_OPS = new Set(['HASH_GROUP_BY', 'PERFECT_HASH_GROUP_BY'])
const AGGREGATE_OPS = new Set(['HASH_GROUP_BY', 'PERFECT_HASH_GROUP_BY', 'UNGROUPED_AGGREGATE'])
const ORDER_SENSITIVE_AGG_FNS = new Set([
  'first',
  'last',
  'any_value',
  'string_agg',
  'group_concat',
  'list',
  'list_agg',
  'listagg',
  'array_agg',
  'arg_min',
  'arg_max',
  'arg_min_null',
  'arg_max_null',
  'min_by',
  'max_by',
])
const ORDER_SENSITIVE_AGG_RE = new RegExp(
  `(?:^|[^\\w"])"?(?:${[...ORDER_SENSITIVE_AGG_FNS].join('|')})"?\\s*\\(`,
  'i',
)
const ASOF_BASE_JOINS = new Set(['PIECEWISE_MERGE_JOIN', 'IE_JOIN'])
const EXACT_QUANTILE_FNS = new Set(['median', 'quantile', 'quantile_cont', 'percentile_cont'])

const APPROX_AGG_EXTRA_RE =
  /\b(?:count(?:_star|_distinct)?|quantile(?:_cont|_disc)?|median|percentile_(?:cont|disc))\s*\(/i
const COUNT_AGG_EXTRA_RE = /\bcount(?:_star)?\s*\(/i

const INEQUALITY_RE = /(?:>=|<=|[<>])/
const REGEXP_MATCHES_RE = /regexp_matches\([^,]+,\s*'((?:[^']|'')*)'/gi
const REDUNDANT_DOTSTAR_RE = /^(?:\.\*[^.*+?[\](){}|\\^$]+(?:\.\*)?|[^.*+?[\](){}|\\^$]+\.\*)$/
const SIMPLE_ALTERNATION_RE = /^[^.*+?[\](){}|\\^$]+(?:\|[^.*+?[\](){}|\\^$]+)+$/

function aggregateNodeInputRows(node: ExplainPlanNode, catalog: CatalogIndex): number {
  let maxRows = 0
  for (const child of node.children) {
    const card = planCardinality(child) ?? subtreeMaxScanRows(child, catalog)
    if (card > maxRows) maxRows = card
  }
  return maxRows
}

function approxAggregateTarget(node: ExplainPlanNode): ExplainPlanNode | null {
  if (!AGGREGATE_OPS.has(node.name)) return null
  if (!('Aggregates' in node.extra)) return node
  const aggs = planExtraStrings(node, 'Aggregates')
  if (!aggs.some((a) => APPROX_AGG_EXTRA_RE.test(a))) return null
  if (aggs.some((a) => COUNT_AGG_EXTRA_RE.test(a))) {
    const dedup = unwrapPassthrough(node, PROJECTION_ONLY)
    if (dedup && GROUP_BY_OPS.has(dedup.name) && planExtraStrings(dedup, 'Aggregates').length === 0) {
      return dedup
    }
  }
  return node
}

function maxAggregateInputRows(roots: readonly ExplainPlanNode[], catalog: CatalogIndex): number {
  let maxRows = 0
  walkPlanNodes(roots, (node) => {
    const target = approxAggregateTarget(node)
    if (target === null) return
    const rows = aggregateNodeInputRows(target, catalog)
    if (rows > maxRows) maxRows = rows
  })
  return maxRows
}

function queryHasOrderSensitiveAggregate(statements: readonly SqlAstStatement[]): boolean {
  let hit = false
  walkAstExpressions(
    statements,
    (expr) => {
      if (!hit && expr.class === 'FUNCTION' && ORDER_SENSITIVE_AGG_FNS.has(lowerText(expr.function_name))) {
        hit = true
      }
    },
    true,
  )
  return hit
}

function subtreeHasCteScan(root: ExplainPlanNode): boolean {
  let hit = false
  walkPlanNodes([root], (node) => {
    if (!hit && node.name === 'CTE_SCAN') hit = true
  })
  return hit
}

function subtreeHasOrderSensitiveAgg(root: ExplainPlanNode | undefined, fallback: boolean): boolean {
  if (!root) return false
  let found = false
  walkPlanNodes([root], (node) => {
    if (found || !AGGREGATE_OPS.has(node.name) || !subtreeHasCteScan(node)) return
    if ('Aggregates' in node.extra) {
      if (planExtraStrings(node, 'Aggregates').some((agg) => ORDER_SENSITIVE_AGG_RE.test(agg))) found = true
    } else if (fallback) {
      found = true
    }
  })
  return found
}

function parentConsumesOrder(parent: ExplainPlanNode, hasOrderSensitiveAggInAst: boolean): boolean {
  if (ORDER_CONSUMING_PARENTS.has(parent.name)) return true
  if (parent.name === 'CTE') return subtreeHasOrderSensitiveAgg(parent.children[1], hasOrderSensitiveAggInAst)
  if (!AGGREGATE_OPS.has(parent.name)) return false
  if ('Aggregates' in parent.extra) {
    return planExtraStrings(parent, 'Aggregates').some((agg) => ORDER_SENSITIVE_AGG_RE.test(agg))
  }
  return hasOrderSensitiveAggInAst
}

function checkUnnecessarySubqueryOrder(
  roots: readonly ExplainPlanNode[],
  statements: readonly SqlAstStatement[],
  where: string,
): SqlLintWarning | null {
  const hasOrderSensitiveAgg = queryHasOrderSensitiveAggregate(statements)
  let found = false
  walkPlanNodes(roots, (node, ancestors) => {
    if (found || node.name !== 'ORDER_BY') return
    const parent = effectiveNonProjectionParent(ancestors, node)
    if (parent !== null && !parentConsumesOrder(parent, hasOrderSensitiveAgg)) found = true
  })
  if (!found) return null
  return {
    code: 'unnecessary-subquery-order',
    where,
    message: 'Query keeps an intermediate ORDER BY underneath another operator that discards row order.',
    fix: 'Remove ORDER BY from inner subqueries/CTEs unless paired with LIMIT, WINDOW, or ASOF JOIN.',
  }
}

function unionEstimatedRows(unionNode: ExplainPlanNode, fallbackNode: ExplainPlanNode): number {
  const direct = planCardinality(unionNode)
  if (direct !== null) return direct
  let sum = 0
  let anyChild = false
  for (const child of unionNode.children) {
    const childCard =
      child.name === 'UNION' ? unionEstimatedRows(child, fallbackNode) : planCardinality(child)
    if (childCard !== null) {
      sum += childCard
      anyChild = true
    }
  }
  if (anyChild) return sum
  return planCardinality(fallbackNode) ?? 0
}

function checkUnionDistinct(roots: readonly ExplainPlanNode[], where: string): SqlLintWarning | null {
  let hitRows = 0
  walkPlanNodes(roots, (node) => {
    if (hitRows > 0 || !GROUP_BY_OPS.has(node.name)) return
    if (planExtraStrings(node, 'Aggregates').length > 0) return
    const child = unwrapPassthrough(node, PROJECTION_ONLY)
    if (!child || child.name !== 'UNION') return
    const rows = unionEstimatedRows(child, node)
    if (rows >= UNION_DISTINCT_THRESHOLD) hitRows = rows
  })
  if (hitRows === 0) return null
  return {
    code: 'union-distinct',
    where,
    message: `UNION deduplicates ~${Math.round(hitRows)} rows via HASH_GROUP_BY across branches.`,
    fix: 'Use UNION ALL instead of UNION when branches are already disjoint or duplicates do not need deduplication.',
  }
}

function checkJoinKeyCast(
  roots: readonly ExplainPlanNode[],
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning | null {
  let hitCondition: string | null = null
  walkPlanNodes(roots, (node) => {
    if (hitCondition !== null || node.name !== 'HASH_JOIN') return
    const cond = planExtraStrings(node, 'Conditions').find((c) => /cast\(/i.test(c))
    if (!cond) return
    const bigSide = node.children.some(
      (child) => subtreeMaxScanRows(child, catalog) >= JOIN_KEY_CAST_THRESHOLD,
    )
    if (bigSide) hitCondition = cond
  })
  if (hitCondition === null) return null
  return {
    code: 'join-key-cast',
    where,
    message: `HASH_JOIN casts a join key on a large input (${hitCondition}), adding per-row conversion overhead.`,
    fix: 'Align join key column types in the upstream model so both sides share the exact same type.',
  }
}

function isInequalityJoinNode(node: ExplainPlanNode): boolean {
  if (ASOF_BASE_JOINS.has(node.name)) return true
  if (node.name !== 'HASH_JOIN') return false
  return planExtraStrings(node, 'Conditions').some((cond) => INEQUALITY_RE.test(cond))
}

function isDedupOverInequalityJoin(node: ExplainPlanNode): boolean {
  if (node.name === 'WINDOW') {
    const child = unwrapPassthrough(node, PROJECTION_OR_FILTER)
    return child !== null && isInequalityJoinNode(child)
  }
  if (!GROUP_BY_OPS.has(node.name)) return false
  const hasArgExtreme = planExtraStrings(node, 'Aggregates').some((agg) => /arg_(?:max|min)/i.test(agg))
  if (!hasArgExtreme) return false
  const child = unwrapPassthrough(node, PROJECTION_OR_FILTER)
  return child !== null && isInequalityJoinNode(child)
}

function checkAsofJoinCandidate(roots: readonly ExplainPlanNode[], where: string): SqlLintWarning | null {
  let found = false
  walkPlanNodes(roots, (node) => {
    if (!found && isDedupOverInequalityJoin(node)) found = true
  })
  if (!found) return null
  return {
    code: 'asof-join-candidate',
    where,
    message:
      'Inequality range join feeds a deduplicating aggregation or window, expanding intermediate rows.',
    fix: 'Rewrite as an ASOF JOIN (matching the latest/earliest key directly without blowing up intermediate pairs).',
  }
}

function hasDistinctModifier(node: SqlAstQueryNode): boolean {
  return (node.modifiers ?? []).some((mod) => isRecord(mod) && mod.type === 'DISTINCT_MODIFIER')
}

function relationQualifiersFromRef(ref: SqlAstTableRef | null | undefined, out: Set<string>) {
  if (!ref) return
  if (ref.type === 'JOIN') {
    relationQualifiersFromRef(ref.left, out)
    relationQualifiersFromRef(ref.right, out)
    return
  }
  const alias = lowerText(ref.alias)
  const table = lowerText(ref.table_name)
  if (alias !== '') out.add(alias)
  if (table !== '') out.add(table)
}

function markStarSides(
  expr: SqlAstExpression,
  leftRelations: readonly RelationScope[],
  rightRelations: readonly RelationScope[],
  sides: { left: boolean; right: boolean },
) {
  const target = lowerText(expr.relation_name)
  if (target === '') {
    sides.left = true
    sides.right = true
    return
  }
  if (leftRelations.some((r) => matchRelationByQualifier(r, target))) sides.left = true
  if (rightRelations.some((r) => matchRelationByQualifier(r, target))) sides.right = true
}

function markColumnSides(
  names: readonly string[],
  leftRelations: readonly RelationScope[],
  rightRelations: readonly RelationScope[],
  sides: { left: boolean; right: boolean },
) {
  const parts = names.map((p) => p.toLowerCase())
  const col = parts.at(-1)
  if (col === undefined) return
  if (parts.length >= 2) {
    const qual = parts[parts.length - 2] ?? ''
    if (leftRelations.some((r) => matchRelationByQualifier(r, qual))) sides.left = true
    if (rightRelations.some((r) => matchRelationByQualifier(r, qual))) sides.right = true
    return
  }
  if (leftRelations.some((r) => r.columnTypes.has(col))) sides.left = true
  if (rightRelations.some((r) => r.columnTypes.has(col))) sides.right = true
}

function projectedJoinSides(
  selectList: readonly SqlAstExpression[] | undefined,
  leftRelations: readonly RelationScope[],
  rightRelations: readonly RelationScope[],
): { left: boolean; right: boolean } {
  const sides = { left: false, right: false }
  walkAstExpressions(selectList, (expr) => {
    if (expr.class === 'STAR') {
      markStarSides(expr, leftRelations, rightRelations, sides)
    } else if (expr.class === 'COLUMN_REF' && Array.isArray(expr.column_names)) {
      markColumnSides(expr.column_names, leftRelations, rightRelations, sides)
    }
  })
  return sides
}

function hasAggregateInSelect(expressions: readonly SqlAstExpression[] | undefined): boolean {
  let found = false
  walkAstExpressions(
    expressions,
    (expr) => {
      if (!found && expr.class === 'FUNCTION' && AGGREGATE_FNS.has(lowerText(expr.function_name))) {
        found = true
      }
    },
    true,
  )
  return found
}

function isDistinctInnerJoinSelect(node: SqlAstQueryNode): SqlAstTableRef | null {
  const isDistinct =
    hasDistinctModifier(node) ||
    ((node.group_expressions?.length ?? 0) > 0 && !hasAggregateInSelect(node.select_list))
  const from = node.from_table
  if (!isDistinct || !from || from.type !== 'JOIN') return null
  if (lowerText(from.join_type) !== 'inner' || lowerText(from.ref_type) === 'cross') return null
  return from
}

function astHasSingleSideDistinctInnerJoin(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
): { otherRows: number } | null {
  for (const ctx of collectSelectContexts(statements, catalog)) {
    const from = isDistinctInnerJoinSelect(ctx.node)
    if (!from) continue
    const leftQuals = new Set<string>()
    const rightQuals = new Set<string>()
    relationQualifiersFromRef(from.left, leftQuals)
    relationQualifiersFromRef(from.right, rightQuals)
    const leftRels = ctx.relations.filter((r) => leftQuals.has(r.alias) || leftQuals.has(r.tableName))
    const rightRels = ctx.relations.filter((r) => rightQuals.has(r.alias) || rightQuals.has(r.tableName))
    const sides = projectedJoinSides(ctx.node.select_list, leftRels, rightRels)
    if (sides.left === sides.right) continue
    const otherRels = sides.left ? rightRels : leftRels
    return { otherRows: Math.max(0, ...otherRels.map((r) => r.catalogInfo?.rows ?? 0)) }
  }
  return null
}

function planHasDistinctOverInnerHashJoin(roots: readonly ExplainPlanNode[], catalog: CatalogIndex): number {
  let maxOtherChildRows = -1
  walkPlanNodes(roots, (node) => {
    if (maxOtherChildRows >= 0 || !GROUP_BY_OPS.has(node.name)) return
    if (planExtraStrings(node, 'Aggregates').length > 0) return
    const child = unwrapPassthrough(node, PROJECTION_ONLY)
    if (!child || child.name !== 'HASH_JOIN') return
    if (planExtraStrings(child, 'Join Type')[0]?.toUpperCase() !== 'INNER') return
    const childRows = child.children.map((c) => subtreeMaxScanRows(c, catalog))
    maxOtherChildRows = Math.min(...childRows)
  })
  return maxOtherChildRows
}

function checkSemiJoinCandidate(
  roots: readonly ExplainPlanNode[],
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning | null {
  const planChildRows = planHasDistinctOverInnerHashJoin(roots, catalog)
  if (planChildRows < 0) return null
  const astMatch = astHasSingleSideDistinctInnerJoin(statements, catalog)
  if (astMatch === null) return null
  if (Math.max(astMatch.otherRows, planChildRows) < SEMI_JOIN_THRESHOLD) return null
  return {
    code: 'semi-join-candidate',
    where,
    message:
      'SELECT DISTINCT over an INNER JOIN projects only one side and deduplicates join matches afterward.',
    fix: 'Rewrite with WHERE EXISTS (...) (SEMI JOIN) to stop at the first match and avoid post-join deduplication.',
  }
}

function scanSelectApproxAggregates(node: SqlAstQueryNode): {
  hasCountDistinct: boolean
  hasExactQuantile: boolean
  isGrouped: boolean
} {
  let hasCountDistinct = false
  let hasExactQuantile = false
  walkAstExpressions(node.select_list, (expr) => {
    if (expr.class !== 'FUNCTION') return
    const fn = lowerText(expr.function_name)
    if (fn === 'count' && expr.distinct === true) hasCountDistinct = true
    if (EXACT_QUANTILE_FNS.has(fn)) hasExactQuantile = true
  })
  const isGrouped =
    (node.group_expressions?.length ?? 0) > 0 || node.aggregate_handling === 'FORCE_AGGREGATES'
  return { hasCountDistinct, hasExactQuantile, isGrouped }
}

function checkApproxAggregateCandidate(
  roots: readonly ExplainPlanNode[],
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning | null {
  const inputRows = maxAggregateInputRows(roots, catalog)
  if (inputRows < APPROX_AGG_INPUT_THRESHOLD) return null
  for (const ctx of collectSelectContexts(statements, catalog)) {
    const info = scanSelectApproxAggregates(ctx.node)
    if (info.hasCountDistinct && info.hasExactQuantile) {
      return {
        code: 'approx-aggregate-candidate',
        where,
        message: `Query combines exact COUNT(DISTINCT ...) and MEDIAN/QUANTILE_CONT over ~${Math.round(inputRows)} rows.`,
        fix: 'Use approx_count_distinct() and approx_quantile() if small relative error is acceptable for dashboard speed.',
      }
    }
    if (info.hasCountDistinct) {
      return {
        code: 'approx-aggregate-candidate',
        where,
        message: `Exact COUNT(DISTINCT ...) aggregates ~${Math.round(inputRows)} rows.`,
        fix: 'Consider approx_count_distinct() when exact cardinality is not required.',
      }
    }
    if (info.hasExactQuantile && !info.isGrouped) {
      return {
        code: 'approx-aggregate-candidate',
        where,
        message: `Ungrouped exact MEDIAN/QUANTILE_CONT aggregates ~${Math.round(inputRows)} rows.`,
        fix: 'Consider approx_quantile() for faster approximate percentiles on large ungrouped scans.',
      }
    }
  }
  return null
}

function findSimplifiableRegexPattern(texts: readonly string[]): string | null {
  for (const text of texts) {
    REGEXP_MATCHES_RE.lastIndex = 0
    let match = REGEXP_MATCHES_RE.exec(text)
    while (match !== null) {
      const pattern = (match[1] ?? '').replaceAll("''", "'")
      if (REDUNDANT_DOTSTAR_RE.test(pattern) || SIMPLE_ALTERNATION_RE.test(pattern)) return pattern
      match = REGEXP_MATCHES_RE.exec(text)
    }
  }
  return null
}

function checkComplexRegexFilter(
  roots: readonly ExplainPlanNode[],
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning | null {
  let hitPattern: string | null = null
  walkPlanNodes(roots, (node) => {
    if (hitPattern !== null) return
    if (node.name === 'SEQ_SCAN') {
      if (scanNodeTableRows(node, catalog) < COMPLEX_REGEX_ROW_THRESHOLD) return
      hitPattern = findSimplifiableRegexPattern(planExtraStrings(node, 'Filters'))
    } else if (node.name === 'FILTER') {
      if (subtreeMaxScanRows(node, catalog) < COMPLEX_REGEX_ROW_THRESHOLD) return
      hitPattern = findSimplifiableRegexPattern(planExtraStrings(node, 'Expression'))
    }
  })
  if (hitPattern === null) return null
  return {
    code: 'complex-regex-filter',
    where,
    message: `Regex filter '${hitPattern}' stays as regexp_matches() on a large scan instead of fast substring matching.`,
    fix: "Drop redundant '.*' wrappers (use contains()/LIKE) or split simple 'a|b' alternations into OR / contains().",
  }
}

export interface PhysicalPlanRuleOptions {
  allowApprox?: boolean
}

export function checkPhysicalPlanRules(
  planJson: string | null,
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
  options?: PhysicalPlanRuleOptions,
): SqlLintWarning[] {
  const roots = parseExplainPlan(planJson)
  if (roots.length === 0) return []
  const allowApprox = options?.allowApprox ?? true
  const candidates = [
    checkUnnecessarySubqueryOrder(roots, statements, where),
    checkUnionDistinct(roots, where),
    checkJoinKeyCast(roots, catalog, where),
    checkAsofJoinCandidate(roots, where),
    checkSemiJoinCandidate(roots, statements, catalog, where),
    allowApprox ? checkApproxAggregateCandidate(roots, statements, catalog, where) : null,
    checkComplexRegexFilter(roots, catalog, where),
  ]
  return candidates.filter((warning): warning is SqlLintWarning => warning !== null)
}
