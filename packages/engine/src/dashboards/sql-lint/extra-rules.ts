import type { SqlAstExpression, SqlAstQueryNode, SqlAstStatement, SqlAstTableRef } from '../../db/sql-ast.ts'
import {
  isRecord,
  lowerText,
  positionalArgs,
  walkAstExpressions,
  type CatalogIndex,
  type SqlLintWarning,
} from './ast.ts'
import { aggCallsOf, selectOutputName } from './etlo-rules.ts'
export { checkMissingTableReference } from './missing-table.ts'

interface KeyCol {
  rel: string
  col: string
}

interface ColRef {
  rel: string | null
  col: string
  display: string
}

type KeySet = readonly KeyCol[]

interface FromKeyInfo {
  rels: ReadonlySet<string>
  keySets: readonly KeySet[]
  equivs: readonly [KeyCol, KeyCol][]
}

function stripLocationKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripLocationKeys)
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    if (key === 'alias' || key === 'query_location' || key === 'query_location_length') continue
    out[key] = stripLocationKeys(value[key])
  }
  return out
}

function sameExprShape(a: SqlAstExpression, b: SqlAstExpression): boolean {
  return JSON.stringify(stripLocationKeys(a)) === JSON.stringify(stripLocationKeys(b))
}

function exprHasWindow(expr: SqlAstExpression): boolean {
  let found = false
  walkAstExpressions(
    expr,
    (node) => {
      if (node.class === 'WINDOW') found = true
    },
    true,
  )
  return found
}

function outNamesOfSelect(
  selectList: readonly SqlAstExpression[],
  aliases?: readonly string[],
): (string | null)[] {
  return selectList.map((expr, i) => {
    const override = aliases?.[i]
    if (override !== undefined && override !== '') return override.toLowerCase()
    return selectOutputName(expr)
  })
}

function resolveColumnGroupName(
  names: readonly string[],
  selectList: readonly SqlAstExpression[],
  outNames: readonly (string | null)[],
): string | null {
  const col = names.at(-1)?.toLowerCase()
  if (col === undefined) return null
  const byAlias = outNames.findIndex((n) => n === col)
  if (byAlias >= 0) return outNames[byAlias] ?? null
  const bySource = selectList.findIndex(
    (e) => e.class === 'COLUMN_REF' && e.column_names?.at(-1)?.toLowerCase() === col,
  )
  return bySource >= 0 ? (outNames[bySource] ?? null) : null
}

function resolveGroupTargetName(
  target: SqlAstExpression,
  selectList: readonly SqlAstExpression[],
  outNames: readonly (string | null)[],
): string | null {
  if (target.class === 'CONSTANT' && target.literal?.kind === 'INTEGER') {
    return outNames[Number(target.literal.text) - 1] ?? null
  }
  if (target.class === 'COLUMN_REF' && Array.isArray(target.column_names)) {
    const matched = resolveColumnGroupName(target.column_names, selectList, outNames)
    if (matched !== null) return matched
  }
  const byShape = selectList.findIndex((e) => sameExprShape(e, target))
  return byShape >= 0 ? (outNames[byShape] ?? null) : null
}

function resolveTargetsToKeySet(
  targets: readonly SqlAstExpression[],
  selectList: readonly SqlAstExpression[],
  outNames: readonly (string | null)[],
): ReadonlySet<string> | null {
  if (targets.length === 0) return null
  const keys = new Set<string>()
  for (const target of targets) {
    const name = resolveGroupTargetName(target, selectList, outNames)
    if (name === null) return null
    keys.add(name)
  }
  return keys
}

function distinctModifierOf(node: SqlAstQueryNode): Record<string, unknown> | null {
  for (const mod of node.modifiers ?? []) {
    if (isRecord(mod) && mod.type === 'DISTINCT_MODIFIER') return mod
  }
  return null
}

function keysFromDistinct(
  mod: Record<string, unknown>,
  selectList: readonly SqlAstExpression[],
  outNames: readonly (string | null)[],
): ReadonlySet<string> | null {
  const onTargets = Array.isArray(mod.distinct_on_targets)
    ? (mod.distinct_on_targets as SqlAstExpression[])
    : []
  if (onTargets.length > 0) return resolveTargetsToKeySet(onTargets, selectList, outNames)
  if (selectList.length === 0 || selectList.some((e) => e.class === 'STAR')) return null
  const keys = new Set<string>()
  for (const name of outNames) {
    if (name === null) return null
    keys.add(name)
  }
  return keys
}

function keysFromGroupByAll(
  selectList: readonly SqlAstExpression[],
  outNames: readonly (string | null)[],
): ReadonlySet<string> | null {
  if (selectList.some((e) => e.class === 'STAR')) return null
  const keys = new Set<string>()
  for (let i = 0; i < selectList.length; i += 1) {
    const expr = selectList[i]
    if (!expr || aggCallsOf(expr).length > 0 || exprHasWindow(expr)) continue
    const name = outNames[i] ?? null
    if (name === null) return null
    keys.add(name)
  }
  return keys.size > 0 ? keys : null
}

function uniqueKeysOfSelect(node: SqlAstQueryNode, aliases?: readonly string[]): ReadonlySet<string> | null {
  if (node.type !== 'SELECT_NODE') return null
  const selectList = node.select_list ?? []
  const outNames = outNamesOfSelect(selectList, aliases)
  const distinctMod = distinctModifierOf(node)
  if (distinctMod !== null) return keysFromDistinct(distinctMod, selectList, outNames)
  const groupSets = Array.isArray(node.group_sets) ? node.group_sets : []
  if (groupSets.length > 1) return null
  const groupExprs = node.group_expressions ?? []
  if (groupExprs.length > 0) return resolveTargetsToKeySet(groupExprs, selectList, outNames)
  if (node.aggregate_handling === 'FORCE_AGGREGATES') return keysFromGroupByAll(selectList, outNames)
  return null
}

function parseColRef(expr: SqlAstExpression | null | undefined): ColRef | null {
  if (!expr || expr.class !== 'COLUMN_REF' || !Array.isArray(expr.column_names)) return null
  const parts = expr.column_names.filter((p): p is string => typeof p === 'string' && p !== '')
  const last = parts.at(-1)
  if (last === undefined) return null
  const rel = parts.length >= 2 ? (parts[parts.length - 2]?.toLowerCase() ?? null) : null
  return { rel, col: last.toLowerCase(), display: parts.join('.') }
}

function collectEqualConjuncts(expr: SqlAstExpression | null | undefined, out: [ColRef, ColRef][]) {
  if (!expr) return
  if (expr.class === 'CONJUNCTION' && expr.type === 'CONJUNCTION_AND') {
    for (const child of expr.children ?? []) collectEqualConjuncts(child, out)
    return
  }
  if (expr.class === 'COMPARISON' && expr.type === 'COMPARE_EQUAL') {
    const left = parseColRef(expr.left)
    const right = parseColRef(expr.right)
    if (left !== null && right !== null) out.push([left, right])
  }
}

function orientJoinPair(
  a: ColRef,
  b: ColRef,
  leftRels: ReadonlySet<string>,
  rightRels: ReadonlySet<string>,
): [ColRef, ColRef] | null {
  if (a.rel === null && b.rel === null) return a.col === b.col ? [a, b] : null
  if (a.rel === null || b.rel === null) return null
  if (leftRels.has(a.rel) && rightRels.has(b.rel)) return [a, b]
  if (rightRels.has(a.rel) && leftRels.has(b.rel)) return [b, a]
  return null
}

function extractJoinPairs(
  ref: SqlAstTableRef,
  leftRels: ReadonlySet<string>,
  rightRels: ReadonlySet<string>,
): [ColRef, ColRef][] {
  const pairs: [ColRef, ColRef][] = []
  for (const col of ref.using_columns ?? []) {
    const entry: ColRef = { rel: null, col: col.toLowerCase(), display: col }
    pairs.push([entry, entry])
  }
  const raw: [ColRef, ColRef][] = []
  collectEqualConjuncts(ref.condition, raw)
  for (const [a, b] of raw) {
    const oriented = orientJoinPair(a, b, leftRels, rightRels)
    if (oriented !== null) pairs.push(oriented)
  }
  return pairs
}

function keyMatchesJoinCol(key: KeyCol, ref: ColRef): boolean {
  return key.col === ref.col && (ref.rel === null || ref.rel === key.rel)
}

function hasKeyCoveredByJoin(
  keySets: readonly KeySet[],
  pairs: readonly [ColRef, ColRef][],
  side: 0 | 1,
): boolean {
  return keySets.some(
    (keySet) =>
      keySet.length > 0 && keySet.every((key) => pairs.some((pair) => keyMatchesJoinCol(key, pair[side]))),
  )
}

function findMatchingKeyCol(colRef: ColRef, info: FromKeyInfo): KeyCol | null {
  if (colRef.rel !== null) return { rel: colRef.rel, col: colRef.col }
  for (const keySet of info.keySets) {
    const hit = keySet.find((k) => k.col === colRef.col)
    if (hit !== undefined) return hit
  }
  if (info.rels.size === 1) {
    const onlyRel = [...info.rels][0]
    if (onlyRel !== undefined) return { rel: onlyRel, col: colRef.col }
  }
  return null
}

function pairsToEquivs(
  pairs: readonly [ColRef, ColRef][],
  left: FromKeyInfo,
  right: FromKeyInfo,
): [KeyCol, KeyCol][] {
  const equivs: [KeyCol, KeyCol][] = []
  for (const [lRef, rRef] of pairs) {
    const lKey = findMatchingKeyCol(lRef, left)
    const rKey = findMatchingKeyCol(rRef, right)
    if (lKey !== null && rKey !== null) equivs.push([lKey, rKey])
  }
  return equivs
}

function joinEquivs(
  joinType: string,
  left: FromKeyInfo,
  right: FromKeyInfo,
  pairs: readonly [ColRef, ColRef][],
): readonly [KeyCol, KeyCol][] {
  if (joinType === 'inner') return [...left.equivs, ...right.equivs, ...pairsToEquivs(pairs, left, right)]
  if (joinType === 'left') return left.equivs
  if (joinType === 'right') return right.equivs
  return []
}

function analyzeJoinRef(
  ref: SqlAstTableRef,
  cteKeys: ReadonlyMap<string, ReadonlySet<string> | null>,
): FromKeyInfo {
  const left = analyzeFromRef(ref.left, cteKeys)
  const right = analyzeFromRef(ref.right, cteKeys)
  const rels = new Set([...left.rels, ...right.rels])
  const refType = lowerText(ref.ref_type)
  const joinType = lowerText(ref.join_type)
  if (refType === 'cross') return { rels, keySets: [], equivs: [] }
  if (joinType === 'semi' || joinType === 'anti') return left
  const pairs = extractJoinPairs(ref, left.rels, right.rels)
  const rightUnique = hasKeyCoveredByJoin(right.keySets, pairs, 1)
  const leftUnique = hasKeyCoveredByJoin(left.keySets, pairs, 0)
  const keySets: KeySet[] = []
  if ((joinType === 'inner' || joinType === 'left') && rightUnique) keySets.push(...left.keySets)
  if ((joinType === 'inner' || joinType === 'right') && leftUnique) keySets.push(...right.keySets)
  return { rels, keySets, equivs: joinEquivs(joinType, left, right, pairs) }
}

function leafKeyInfo(alias: string, keys: ReadonlySet<string> | null): FromKeyInfo {
  const rels = alias !== '' ? new Set([alias]) : new Set<string>()
  const keySets = keys ? [[...keys].map((col) => ({ rel: alias, col }))] : []
  return { rels, keySets, equivs: [] }
}

function analyzeFromRef(
  ref: SqlAstTableRef | null | undefined,
  cteKeys: ReadonlyMap<string, ReadonlySet<string> | null>,
): FromKeyInfo {
  if (!ref) return { rels: new Set(), keySets: [], equivs: [] }
  if (ref.type === 'JOIN') return analyzeJoinRef(ref, cteKeys)
  if (ref.type === 'BASE_TABLE') {
    const table = lowerText(ref.table_name)
    const keys = lowerText(ref.schema_name) === '' ? (cteKeys.get(table) ?? null) : null
    return leafKeyInfo(lowerText(ref.alias) || table, keys)
  }
  if (ref.type === 'SUBQUERY' && ref.subquery?.node) {
    return leafKeyInfo(lowerText(ref.alias), uniqueKeysOfSelect(ref.subquery.node, ref.column_name_alias))
  }
  return { rels: new Set(), keySets: [], equivs: [] }
}

function keyId(k: KeyCol): string {
  return `${k.rel}.${k.col}`
}

function equivNeighbor(curId: string, a: KeyCol, b: KeyCol): KeyCol | null {
  if (keyId(a) === curId) return b
  if (keyId(b) === curId) return a
  return null
}

function equivalentKeyCols(start: KeyCol, equivs: readonly [KeyCol, KeyCol][]): KeyCol[] {
  const visited = new Map<string, KeyCol>([[keyId(start), start]])
  const queue: KeyCol[] = [start]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (!cur) break
    const curId = keyId(cur)
    for (const [a, b] of equivs) {
      const next = equivNeighbor(curId, a, b)
      if (next !== null && !visited.has(keyId(next))) {
        visited.set(keyId(next), next)
        queue.push(next)
      }
    }
  }
  return [...visited.values()]
}

function colRefMatchesKey(ref: ColRef, key: KeyCol, equivs: readonly [KeyCol, KeyCol][]): boolean {
  const family = equivalentKeyCols(key, equivs)
  return family.some((k) => k.col === ref.col && (ref.rel === null || ref.rel === k.rel))
}

function resolveOuterGroupExpr(
  expr: SqlAstExpression,
  selectList: readonly SqlAstExpression[],
): SqlAstExpression {
  if (expr.class === 'CONSTANT' && expr.literal?.kind === 'INTEGER') {
    const target = selectList[Number(expr.literal.text) - 1]
    if (target) return target
  }
  if (expr.class === 'COLUMN_REF' && expr.column_names?.length === 1) {
    const name = lowerText(expr.column_names[0])
    const hit = selectList.find((item) => typeof item.alias === 'string' && item.alias.toLowerCase() === name)
    if (hit) return hit
  }
  return expr
}

function rawOuterGroupExprs(node: SqlAstQueryNode): SqlAstExpression[] {
  const selectList = node.select_list ?? []
  if ((node.group_expressions?.length ?? 0) > 0) {
    return (node.group_expressions ?? []).map((g) => resolveOuterGroupExpr(g, selectList))
  }
  if (node.aggregate_handling === 'FORCE_AGGREGATES') {
    return selectList.filter((e) => aggCallsOf(e).length === 0 && !exprHasWindow(e))
  }
  return []
}

function outerGroupRefsOf(node: SqlAstQueryNode): ColRef[] | null {
  const groupSets = Array.isArray(node.group_sets) ? node.group_sets : []
  if (groupSets.length > 1) return null
  const refs: ColRef[] = []
  for (const expr of rawOuterGroupExprs(node)) {
    const colRef = parseColRef(expr)
    if (colRef !== null) refs.push(colRef)
  }
  return refs
}

function countDistinctArgRefs(selectList: readonly SqlAstExpression[] | undefined): ColRef[] {
  const found: ColRef[] = []
  walkAstExpressions(
    selectList,
    (expr) => {
      if (expr.class !== 'FUNCTION' || lowerText(expr.function_name) !== 'count' || expr.distinct !== true) {
        return
      }
      const args = positionalArgs(expr)
      if (args.length !== 1) return
      const ref = parseColRef(args[0])
      if (ref !== null) found.push(ref)
    },
    true,
  )
  return found
}

function isRedundantAgainstKeySet(
  target: ColRef,
  keySet: KeySet,
  groupRefs: readonly ColRef[],
  equivs: readonly [KeyCol, KeyCol][],
): boolean {
  const targetIdx = keySet.findIndex((k) => colRefMatchesKey(target, k, equivs))
  if (targetIdx < 0) return false
  for (let i = 0; i < keySet.length; i += 1) {
    if (i === targetIdx) continue
    const other = keySet[i]
    if (!other || !groupRefs.some((g) => colRefMatchesKey(g, other, equivs))) return false
  }
  return true
}

function findRedundantInSelect(
  node: SqlAstQueryNode,
  cteKeys: ReadonlyMap<string, ReadonlySet<string> | null>,
): ColRef | null {
  const targets = countDistinctArgRefs(node.select_list)
  if (targets.length === 0) return null
  const groupRefs = outerGroupRefsOf(node)
  if (groupRefs === null) return null
  const fromInfo = analyzeFromRef(node.from_table, cteKeys)
  if (fromInfo.keySets.length === 0) return null
  for (const target of targets) {
    if (fromInfo.keySets.some((ks) => isRedundantAgainstKeySet(target, ks, groupRefs, fromInfo.equivs))) {
      return target
    }
  }
  return null
}

function walkFromSubqueriesForDistinct(
  ref: SqlAstTableRef | null | undefined,
  cteKeys: ReadonlyMap<string, ReadonlySet<string> | null>,
): ColRef | null {
  if (!ref) return null
  if (ref.type === 'JOIN') {
    return (
      walkFromSubqueriesForDistinct(ref.left, cteKeys) ?? walkFromSubqueriesForDistinct(ref.right, cteKeys)
    )
  }
  if (ref.type === 'SUBQUERY' && ref.subquery?.node) {
    return scanNodeForRedundantDistinct(ref.subquery.node, cteKeys)
  }
  return null
}

function collectCteScopeForDistinct(
  node: SqlAstQueryNode,
  outerCteKeys: ReadonlyMap<string, ReadonlySet<string> | null>,
): { cteKeys: Map<string, ReadonlySet<string> | null>; hit: ColRef | null } {
  const cteKeys = new Map(outerCteKeys)
  for (const entry of node.cte_map?.map ?? []) {
    const hit = scanNodeForRedundantDistinct(entry.value.query_node, cteKeys)
    if (hit !== null) return { cteKeys, hit }
    const key = lowerText(entry.key)
    if (key !== '') cteKeys.set(key, uniqueKeysOfSelect(entry.value.query_node, entry.value.aliases))
  }
  return { cteKeys, hit: null }
}

function scanNodeForRedundantDistinct(
  node: SqlAstQueryNode | null | undefined,
  outerCteKeys: ReadonlyMap<string, ReadonlySet<string> | null>,
): ColRef | null {
  if (!node) return null
  const { cteKeys, hit: cteHit } = collectCteScopeForDistinct(node, outerCteKeys)
  if (cteHit !== null) return cteHit
  if (node.type === 'SELECT_NODE') {
    return findRedundantInSelect(node, cteKeys) ?? walkFromSubqueriesForDistinct(node.from_table, cteKeys)
  }
  for (const branch of [node.left, node.right, ...(node.children ?? [])]) {
    const hit = scanNodeForRedundantDistinct(branch, cteKeys)
    if (hit !== null) return hit
  }
  return null
}

export function checkRedundantCountDistinct(
  statements: readonly SqlAstStatement[],
  _catalog: CatalogIndex,
  where: string,
): SqlLintWarning[] {
  for (const stmt of statements) {
    const hit = scanNodeForRedundantDistinct(stmt.node, new Map())
    if (hit === null) continue
    return [
      {
        code: 'redundant-count-distinct',
        where,
        message: `COUNT(DISTINCT ${hit.display}) is redundant because "${hit.display}" is already unique per group at this query grain.`,
        fix: `Replace COUNT(DISTINCT ${hit.display}) with exact COUNT(*) (or COUNT(${hit.display}) if nullable) to avoid an unnecessary distinct aggregation.`,
      },
    ]
  }
  return []
}
