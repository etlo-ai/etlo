import type { SqlAstExpression, SqlAstQueryNode, SqlAstStatement, SqlAstTableRef } from '../../db/sql-ast.ts'
import {
  canonicalTableName,
  collectJoinConditions,
  collectSelectContexts,
  isIntegerOne,
  isOrderedRowNumber,
  isRecord,
  lookupCatalogTable,
  lowerText,
  matchRelationByQualifier,
  positionalArgs,
  rowNumberAliasesOfSelect,
  stringLiteralText,
  walkAstExpressions,
  type CatalogIndex,
  type CatalogTableInfo,
  type ColumnSemanticType,
  type RelationScope,
  type SelectNodeContext,
  type SqlLintWarning,
} from './ast.ts'
import { parseExplainPlan, walkPlanNodes, type ExplainPlanNode } from './plan-rules.ts'
import { checkNonSargableTimeWhere, findColumnOfTypes, hasAggregateCall } from './storage-rules.ts'

export { checkNonSargableTimeWhere, type SqlLintWarning }

const WIDE_TABLE_COLUMN_THRESHOLD = 12
const SECOND_ARG_UTC_FNS = new Set(['date_trunc', 'date_part', 'extract', 'time_bucket', 'date_bin'])
const FIRST_ARG_UTC_FNS = new Set(
  'hour dayname dayofweek year month day quarter week dayofmonth dayofyear isodow isoyear monthname weekofyear yearweek'.split(
    ' ',
  ),
)
const WHERE_UTC_FNS = new Set([...FIRST_ARG_UTC_FNS, 'extract', 'date_part'])
const UTC_INVARIANT_TRUNC_UNITS = new Set([
  'minute',
  'minutes',
  'second',
  'seconds',
  'millisecond',
  'milliseconds',
  'microsecond',
  'microseconds',
])
const PLAN_JOIN_OPS = new Set([
  'HASH_JOIN',
  'PIECEWISE_MERGE_JOIN',
  'IE_JOIN',
  'NESTED_LOOP_JOIN',
  'BLOCKWISE_NL_JOIN',
])
const TIMESTAMP_ONLY: ReadonlySet<ColumnSemanticType> = new Set(['TIMESTAMP'])

function collectDeletedQualifiers(parts: unknown): { unqualified: boolean; qualifiers: Set<string> } {
  let unqualified = false
  const qualifiers = new Set<string>()
  walkAstExpressions(
    parts,
    (expr) => {
      if (expr.class !== 'COLUMN_REF' || !Array.isArray(expr.column_names)) return
      const p = expr.column_names.map((s) => s.toLowerCase())
      if (p.at(-1) !== '_deleted') return
      if (p.length === 1) {
        unqualified = true
        return
      }
      const qual = p[p.length - 2]
      if (qual !== undefined) qualifiers.add(qual)
      const schema = p.length >= 3 ? p[p.length - 3] : undefined
      if (schema !== undefined && qual !== undefined) qualifiers.add(`${schema}.${qual}`)
    },
    true,
  )
  return { unqualified, qualifiers }
}

function isSoftDeletedTable(info: CatalogTableInfo | null): info is CatalogTableInfo {
  return info !== null && !info.table.endsWith('__current') && info.hasDeletedColumn
}

function relationHasDeletedFilter(
  rel: RelationScope,
  refs: { unqualified: boolean; qualifiers: ReadonlySet<string> },
  deletedCount: number,
): boolean {
  if (refs.unqualified && deletedCount === 1) return true
  return [...refs.qualifiers].some((q) => matchRelationByQualifier(rel, q))
}

export function checkMissingDeletedFilter(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning[] {
  const unfiltered: CatalogTableInfo[] = []
  const seen = new Set<string>()
  for (const ctx of collectSelectContexts(statements, catalog)) {
    const softRels = ctx.relations.filter((rel) => isSoftDeletedTable(rel.catalogInfo))
    if (softRels.length === 0) continue
    const joinConds: SqlAstExpression[] = []
    collectJoinConditions(ctx.node.from_table, joinConds)
    const refs = collectDeletedQualifiers([ctx.node.where_clause, ...joinConds])
    const deletedCount = ctx.relations.filter((rel) => rel.columnTypes.has('_deleted')).length
    for (const rel of softRels) {
      const info = rel.catalogInfo
      if (!info || relationHasDeletedFilter(rel, refs, deletedCount) || seen.has(info.table)) continue
      seen.add(info.table)
      unfiltered.push(info)
    }
  }
  if (unfiltered.length === 0) return []
  const names = unfiltered.map((info) => info.displayName).join(', ')
  return [
    {
      code: 'missing-deleted-filter',
      where,
      message: `Table ${names} carries a _deleted column (soft-delete mode), but the query never filters out deleted rows.`,
      fix: 'Add WHERE NOT _deleted (or COALESCE(_deleted, FALSE) = FALSE) unless deleted rows are intentionally included.',
    },
  ]
}

function isUtcInvariantBucketCall(fn: string, args: readonly SqlAstExpression[]): boolean {
  const unit = stringLiteralText(args[0])?.trim().toLowerCase()
  if (unit === undefined) return false
  return (
    ((fn === 'extract' || fn === 'date_part') && unit === 'epoch') ||
    (fn === 'date_trunc' && UTC_INVARIANT_TRUNC_UNITS.has(unit))
  )
}

function bucketTargetArgs(expr: SqlAstExpression): SqlAstExpression[] {
  const fn = lowerText(expr.function_name)
  const args = positionalArgs(expr)
  if (isUtcInvariantBucketCall(fn, args)) return []
  if (fn === 'strftime') return args.slice(0, 2)
  if (SECOND_ARG_UTC_FNS.has(fn)) return args[1] ? [args[1]] : []
  if (FIRST_ARG_UTC_FNS.has(fn)) return args[0] ? [args[0]] : []
  return []
}

function castDateUtcHit(
  expr: SqlAstExpression,
  relations: readonly RelationScope[],
): { fn: string; column: string } | null {
  const typeExpr = isRecord(expr.type_expr) ? expr.type_expr : null
  if (lowerText(typeExpr?.type_name) !== 'date') return null
  const col = findColumnOfTypes(expr.child, relations, TIMESTAMP_ONLY, true)
  return col !== null ? { fn: 'CAST(... AS DATE)', column: col } : null
}

function utcBucketHitForExpr(
  expr: SqlAstExpression,
  relations: readonly RelationScope[],
  allowedFns: ReadonlySet<string> | null,
): { fn: string; column: string } | null {
  if (allowedFns === null && expr.class === 'CAST') return castDateUtcHit(expr, relations)
  if (expr.class !== 'FUNCTION') return null
  const fn = lowerText(expr.function_name)
  if (allowedFns !== null && !allowedFns.has(fn)) return null
  for (const target of bucketTargetArgs(expr)) {
    const col = findColumnOfTypes(target, relations, TIMESTAMP_ONLY, true)
    if (col !== null) return { fn, column: col }
  }
  return null
}

function findUtcBucketInParts(
  parts: unknown,
  relations: readonly RelationScope[],
  allowedFns: ReadonlySet<string> | null,
): { fn: string; column: string } | null {
  let hit: { fn: string; column: string } | null = null
  walkAstExpressions(
    parts,
    (expr) => {
      if (hit === null) hit = utcBucketHitForExpr(expr, relations, allowedFns)
    },
    true,
  )
  return hit
}

export function checkUtcTimestampBucket(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  timezone: string,
  where: string,
): SqlLintWarning[] {
  if (timezone === 'UTC') return []
  for (const ctx of collectSelectContexts(statements, catalog)) {
    const mainParts = [ctx.node.select_list, ctx.node.group_expressions, ctx.node.having, ctx.node.qualify]
    const hit =
      findUtcBucketInParts(mainParts, ctx.relations, null) ??
      findUtcBucketInParts(ctx.node.where_clause, ctx.relations, WHERE_UTC_FNS)
    if (hit === null) continue
    const label = hit.fn.endsWith(')') ? hit.fn : `${hit.fn}(...)`
    return [
      {
        code: 'utc-timestamp-bucket',
        where,
        message: `${label} operates directly on UTC TIMESTAMP column "${hit.column}" while project timezone is ${timezone}.`,
        fix: `Wrap "${hit.column}" in local_time(${hit.column}) before calling ${label} (or use {{grain: ${hit.column}}} in dashboard widgets).`,
      },
    ]
  }
  return []
}

function excludedStarColumns(expr: SqlAstExpression): number {
  const plain = Array.isArray(expr.exclude_list) ? expr.exclude_list.length : 0
  const qualified = Array.isArray(expr.qualified_exclude_list) ? expr.qualified_exclude_list.length : 0
  return plain + qualified
}

function wideStarTableForExpr(
  expr: SqlAstExpression,
  relations: readonly RelationScope[],
): CatalogTableInfo | null {
  const excluded = excludedStarColumns(expr)
  const target = lowerText(expr.relation_name)
  for (const rel of relations) {
    if (target !== '' && !matchRelationByQualifier(rel, target)) continue
    const source = rel.catalogInfo ?? rel.wideStarSource ?? null
    if (!source) continue
    const count = rel.catalogInfo ? rel.catalogInfo.columnCount : rel.columnTypes.size
    if (count - excluded >= WIDE_TABLE_COLUMN_THRESHOLD) return source
  }
  return null
}

function collectTopSelectNodes(node: SqlAstQueryNode | null | undefined, out: Set<SqlAstQueryNode>) {
  if (!node) return
  if (node.type === 'SELECT_NODE') {
    out.add(node)
    return
  }
  collectTopSelectNodes(node.left, out)
  collectTopSelectNodes(node.right, out)
  for (const child of node.children ?? []) collectTopSelectNodes(child, out)
}

export function checkWideSelectStar(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning[] {
  const topNodes = new Set<SqlAstQueryNode>()
  for (const statement of statements) collectTopSelectNodes(statement.node, topNodes)
  for (const ctx of collectSelectContexts(statements, catalog)) {
    if (!topNodes.has(ctx.node)) continue
    for (const expr of ctx.node.select_list ?? []) {
      if (expr.class !== 'STAR') continue
      const wide = wideStarTableForExpr(expr, ctx.relations)
      if (wide === null) continue
      return [
        {
          code: 'wide-select-star',
          where,
          message: `Model uses SELECT * on ${wide.displayName} (${wide.columnCount} columns), copying every unused column into the materialized table.`,
          fix: `Select only the specific columns needed from ${wide.displayName}.`,
        },
      ]
    }
  }
  return []
}

function hasFanoutCapableJoin(ref: SqlAstTableRef | null | undefined): boolean {
  if (!ref || ref.type !== 'JOIN') return false
  const joinType = lowerText(ref.join_type)
  if (joinType !== 'semi' && joinType !== 'anti') return true
  return hasFanoutCapableJoin(ref.left) || hasFanoutCapableJoin(ref.right)
}

function cteSingleTableInfo(
  node: SqlAstQueryNode,
  name: string,
  catalog: CatalogIndex,
): CatalogTableInfo | null {
  const cte = (node.cte_map?.map ?? []).find((entry) => lowerText(entry.key) === name)
  const query = cte?.value.query_node
  if (!query || query.type !== 'SELECT_NODE' || query.from_table?.type !== 'BASE_TABLE') return null
  const innerName = canonicalTableName(query.from_table)
  return innerName !== null ? lookupCatalogTable(catalog, innerName) : null
}

function tableRefCatalogInfo(
  ref: SqlAstTableRef,
  root: SqlAstQueryNode,
  catalog: CatalogIndex,
): CatalogTableInfo | null {
  const name = canonicalTableName(ref)
  return name !== null ? (lookupCatalogTable(catalog, name) ?? cteSingleTableInfo(root, name, catalog)) : null
}

function largerCatalogTable(
  left: CatalogTableInfo | null,
  right: CatalogTableInfo | null,
): CatalogTableInfo | null {
  if (!left || left.rows === null) return null
  if (!right || right.rows === null) return left
  return right.rows > left.rows ? right : left
}

function drivingCeilingTable(
  ref: SqlAstTableRef | null | undefined,
  root: SqlAstQueryNode,
  catalog: CatalogIndex,
): CatalogTableInfo | null {
  if (!ref) return null
  if (ref.type === 'BASE_TABLE') return tableRefCatalogInfo(ref, root, catalog)
  if (ref.type !== 'JOIN') return null
  const joinType = lowerText(ref.join_type)
  if (joinType === 'right' || joinType === 'full') return null
  const left = drivingCeilingTable(ref.left, root, catalog)
  if (joinType !== 'inner' || lowerText(ref.ref_type) === 'cross') return left
  return largerCatalogTable(left, drivingCeilingTable(ref.right, root, catalog))
}

function isUnaggregatedJoinRoot(node: SqlAstQueryNode | undefined): node is SqlAstQueryNode {
  if (!node || node.type !== 'SELECT_NODE' || node.aggregate_handling === 'FORCE_AGGREGATES') return false
  return (
    hasFanoutCapableJoin(node.from_table) &&
    (node.group_expressions?.length ?? 0) === 0 &&
    !hasAggregateCall(node.select_list)
  )
}

export function checkJoinFanout(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  builtRows: number,
  where: string,
): SqlLintWarning[] {
  const root = statements[0]?.node
  if (!isUnaggregatedJoinRoot(root)) return []
  const driving = drivingCeilingTable(root.from_table, root, catalog)
  if (driving === null || driving.rows === null || builtRows <= driving.rows) return []
  return [
    {
      code: 'join-fanout',
      where,
      message: `Unaggregated JOIN produced ${builtRows} rows from driving table ${driving.displayName} (${driving.rows} rows), indicating a 1-to-many fan-out.`,
      fix: 'Pre-aggregate the right-hand table to one row per join key in a CTE, add GROUP BY, or use a SEMI JOIN (WHERE EXISTS / IN).',
    },
  ]
}

interface ScopedRnAliases {
  local: ReadonlySet<string>
  byRelation: readonly { alias: string; tableName: string; aliases: ReadonlySet<string> }[]
}

function isScopedRnRef(expr: SqlAstExpression | null | undefined, scoped: ScopedRnAliases): boolean {
  if (!expr || expr.class !== 'COLUMN_REF' || !Array.isArray(expr.column_names)) return false
  const parts = expr.column_names.map((p) => p.toLowerCase())
  const col = parts.at(-1)
  if (col === undefined) return false
  if (parts.length === 1) return scoped.local.has(col) || scoped.byRelation.some((e) => e.aliases.has(col))
  const qual = parts[parts.length - 2] ?? ''
  return scoped.byRelation.some((e) => (e.alias === qual || e.tableName === qual) && e.aliases.has(col))
}

function isDedupSide(expr: SqlAstExpression | null | undefined, scoped: ScopedRnAliases): boolean {
  return isOrderedRowNumber(expr) || isScopedRnRef(expr, scoped)
}

function comparisonMatchesDedupOne(node: SqlAstExpression, scoped: ScopedRnAliases): boolean {
  const leftOne = isIntegerOne(node.left)
  const rightOne = isIntegerOne(node.right)
  if (node.type === 'COMPARE_EQUAL') {
    return (rightOne && isDedupSide(node.left, scoped)) || (leftOne && isDedupSide(node.right, scoped))
  }
  if (node.type === 'COMPARE_LESSTHANOREQUALTO') return rightOne && isDedupSide(node.left, scoped)
  if (node.type === 'COMPARE_GREATERTHANOREQUALTO') return leftOne && isDedupSide(node.right, scoped)
  return false
}

function predicateHasDedupOne(expr: SqlAstExpression | null | undefined, scoped: ScopedRnAliases): boolean {
  let hit = false
  walkAstExpressions(
    expr,
    (node) => {
      if (!hit && node.class === 'COMPARISON' && comparisonMatchesDedupOne(node, scoped)) hit = true
    },
    true,
  )
  return hit
}

function collectSubqueryRnAliases(
  ref: SqlAstTableRef | null | undefined,
  out: { alias: string; tableName: string; aliases: ReadonlySet<string> }[],
) {
  if (!ref) return
  if (ref.type === 'JOIN') {
    collectSubqueryRnAliases(ref.left, out)
    collectSubqueryRnAliases(ref.right, out)
    return
  }
  if (ref.type === 'SUBQUERY' && ref.subquery?.node) {
    const aliases = rowNumberAliasesOfSelect(ref.subquery.node, ref.column_name_alias)
    if (aliases.size > 0) {
      const alias = lowerText(ref.alias)
      out.push({ alias, tableName: alias, aliases })
    }
  }
}

function visibleScopedRnAliases(ctx: SelectNodeContext): ScopedRnAliases {
  const byRelation: { alias: string; tableName: string; aliases: ReadonlySet<string> }[] = []
  for (const rel of ctx.relations) {
    const cteAliases = ctx.cteRowNumberAliases.get(rel.tableName)
    if (cteAliases && cteAliases.size > 0) {
      byRelation.push({ alias: rel.alias, tableName: rel.tableName, aliases: cteAliases })
    }
  }
  collectSubqueryRnAliases(ctx.node.from_table, byRelation)
  return { local: new Set(), byRelation }
}

function ownerRelationAlias(expr: SqlAstExpression, relations: readonly RelationScope[]): string | null {
  if (expr.class !== 'COLUMN_REF' || !Array.isArray(expr.column_names)) return null
  const parts = expr.column_names.map((p) => p.toLowerCase())
  const col = parts.at(-1)
  if (col === undefined) return null
  const qual = parts.length >= 2 ? parts[parts.length - 2] : undefined
  const owner = relations.find((rel) =>
    qual !== undefined ? matchRelationByQualifier(rel, qual) : rel.columnTypes.has(col),
  )
  return owner?.alias ?? null
}

function partitionTargetsSingleJoinSide(
  expr: SqlAstExpression,
  node: SqlAstQueryNode,
  relations: readonly RelationScope[],
): boolean {
  if (node.from_table?.type !== 'JOIN') return false
  const partitions = Array.isArray(expr.partitions) ? (expr.partitions as SqlAstExpression[]) : []
  if (partitions.length === 0) return false
  const matched = new Set<string>()
  for (const part of partitions) {
    const alias = ownerRelationAlias(part, relations)
    if (alias === null) return false
    matched.add(alias)
  }
  return matched.size === 1
}

function extractDedupWindowMeta(contexts: readonly SelectNodeContext[]) {
  const meta = { multiKey: false, afterSingleSideJoin: false }
  for (const ctx of contexts) {
    walkAstExpressions(
      [ctx.node.select_list, ctx.node.qualify],
      (expr) => {
        if (!isOrderedRowNumber(expr)) return
        if (Array.isArray(expr.orders) && expr.orders.length > 1) meta.multiKey = true
        if (partitionTargetsSingleJoinSide(expr, ctx.node, ctx.relations)) meta.afterSingleSideJoin = true
      },
      true,
    )
  }
  return meta
}

function planDedupSignals(roots: readonly ExplainPlanNode[]) {
  let hasWindow = false
  let hasJoin = false
  walkPlanNodes(roots, (node) => {
    if (node.name === 'WINDOW') hasWindow = true
    if (PLAN_JOIN_OPS.has(node.name)) hasJoin = true
  })
  return { hasWindow, hasJoin }
}

function buildDedupWarning(
  where: string,
  multiKey: boolean,
  mode: 'window' | 'post-join' | 'ast',
): SqlLintWarning {
  if (mode === 'post-join') {
    return {
      code: 'row-number-dedup',
      where,
      message:
        'Query deduplicates with ROW_NUMBER() = 1 after a JOIN while partitioning on a single table key.',
      fix: 'Push the deduplication into a CTE before the JOIN so DuckDB shrinks that table prior to joining.',
    }
  }
  if (mode === 'window' && multiKey) {
    return {
      code: 'row-number-dedup',
      where,
      message:
        'Multi-key ROW_NUMBER() OVER (ORDER BY ...) = 1 prevents DuckDB late-materialization and keeps a full WINDOW sort.',
      fix: 'Use GROUP BY with arg_max_null(val, (ts, id)) or drop the tie-breaker key to a single-key QUALIFY ROW_NUMBER() = 1.',
    }
  }
  return {
    code: 'row-number-dedup',
    where,
    message:
      'Query deduplicates with a window rank filter (= 1 / <= 1) that keeps a full WINDOW sort in the plan.',
    fix: 'Replace with GROUP BY and arg_max_null(val, ts) / arg_min_null(val, ts) (or single-key QUALIFY ROW_NUMBER() = 1 when ties do not matter).',
  }
}

export function checkRowNumberDedup(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
  planJson?: string | null,
): SqlLintWarning[] {
  const contexts = collectSelectContexts(statements, catalog)
  const matched = contexts.some((ctx) => {
    const localScoped: ScopedRnAliases = { local: rowNumberAliasesOfSelect(ctx.node), byRelation: [] }
    if (predicateHasDedupOne(ctx.node.qualify, localScoped)) return true
    const fromScoped = visibleScopedRnAliases(ctx)
    return fromScoped.byRelation.length > 0 && predicateHasDedupOne(ctx.node.where_clause, fromScoped)
  })
  if (!matched) return []
  const meta = extractDedupWindowMeta(contexts)
  const planRoots = parseExplainPlan(planJson)
  if (planRoots.length === 0) return [buildDedupWarning(where, meta.multiKey, 'ast')]
  const signals = planDedupSignals(planRoots)
  if (signals.hasWindow) return [buildDedupWarning(where, meta.multiKey, 'window')]
  if (signals.hasJoin && meta.afterSingleSideJoin) {
    return [buildDedupWarning(where, meta.multiKey, 'post-join')]
  }
  return []
}
