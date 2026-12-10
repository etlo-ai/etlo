import {
  extractTablesFromAst,
  type SqlAstExpression,
  type SqlAstQueryNode,
  type SqlAstStatement,
  type SqlAstTableRef,
} from '../../db/sql-ast.ts'
import { WAREHOUSE_CATALOGS } from '../../db/revisions.ts'

export type ColumnSemanticType = 'TIMESTAMP' | 'DATE' | 'LOCAL_TIMESTAMP' | 'OTHER'

export interface SqlLintWarning {
  code: string
  where: string
  message: string
  fix: string
}

export interface CatalogEntry {
  table: string
  rows: number | null
  columns: readonly string[]
}

export interface CatalogTableInfo {
  table: string
  displayName: string
  rows: number | null
  columnTypes: ReadonlyMap<string, ColumnSemanticType>
  columnCount: number
  hasDeletedColumn: boolean
}

export interface CatalogIndex {
  byFullName: ReadonlyMap<string, CatalogTableInfo>
  byBareName: ReadonlyMap<string, CatalogTableInfo | null>
}

export interface RelationScope {
  alias: string
  tableName: string
  fullName: string
  catalogInfo: CatalogTableInfo | null
  columnTypes: ReadonlyMap<string, ColumnSemanticType>
  wideStarSource?: CatalogTableInfo | null
}

export interface SelectNodeContext {
  node: SqlAstQueryNode
  relations: readonly RelationScope[]
  cteRowNumberAliases: ReadonlyMap<string, ReadonlySet<string>>
}

export interface OutputColumn {
  name: string | null
  type: ColumnSemanticType
}

interface CteScope {
  types: ReadonlyMap<string, ReadonlyMap<string, ColumnSemanticType>>
  wideStar: ReadonlyMap<string, CatalogTableInfo | null>
  rn: ReadonlyMap<string, ReadonlySet<string>>
}

const EMPTY_SCOPE: CteScope = { types: new Map(), wideStar: new Map(), rn: new Map() }
const MULTI_WORD_TYPE_RE = /\s+(?:(?:timestamp|time)\s+with(?:out)?\s+time\s+zone|double\s+precision)$/i
const UTC_ZONES = new Set(['utc', 'etc/utc', 'gmt', 'etc/gmt', 'z', '+00:00', 'utc+0'])
const DEDUP_TYPES = new Set(['WINDOW_ROW_NUMBER', 'WINDOW_RANK', 'WINDOW_RANK_DENSE'])
const DEDUP_FNS = new Set(['row_number', 'rank', 'dense_rank'])

export function collectJoinConditions(ref: SqlAstTableRef | null | undefined, out: SqlAstExpression[]) {
  if (!ref || ref.type !== 'JOIN') return
  if (ref.condition) out.push(ref.condition)
  collectJoinConditions(ref.left, out)
  collectJoinConditions(ref.right, out)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function lowerText(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : ''
}

export function stringLiteralText(expr: SqlAstExpression | null | undefined): string | null {
  return expr?.class === 'CONSTANT' && expr.literal?.kind === 'STRING' ? expr.literal.text : null
}

function classifyColumnType(rawType: string): ColumnSemanticType {
  const upper = rawType.trim().toUpperCase()
  if (upper.endsWith(']')) return 'OTHER'
  if (upper.startsWith('TIMESTAMP')) return 'TIMESTAMP'
  return upper === 'DATE' ? 'DATE' : 'OTHER'
}

function unquoteCol(raw: string): string {
  const s = raw.trim()
  return s.length >= 2 && s.startsWith('"') && s.endsWith('"')
    ? s.slice(1, -1).replaceAll('""', '"').toLowerCase()
    : s.toLowerCase()
}

function matchingOpenParen(text: string, closeIdx: number): number {
  let depth = 0
  for (let i = closeIdx; i >= 0; i -= 1) {
    if (text[i] === ')') {
      depth += 1
    } else if (text[i] === '(') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function findCatalogTypeSplit(entry: string): number {
  let end = entry.length - 1
  while (end >= 0 && entry[end] === ']') {
    const open = entry.lastIndexOf('[', end)
    if (open < 0) break
    end = open - 1
  }
  if (end >= 0 && entry[end] === ')') {
    const open = matchingOpenParen(entry, end)
    if (open > 0) return entry.lastIndexOf(' ', open - 1)
  }
  const match = MULTI_WORD_TYPE_RE.exec(entry.slice(0, end + 1))
  return match ? match.index : entry.lastIndexOf(' ', end)
}

function parseCatalogColumns(entries: readonly string[]): Map<string, ColumnSemanticType> {
  const map = new Map<string, ColumnSemanticType>()
  for (const raw of entries) {
    const entry = raw.trim()
    const split = findCatalogTypeSplit(entry)
    if (split < 1) continue
    const name = unquoteCol(entry.slice(0, split))
    if (name !== '') map.set(name, classifyColumnType(entry.slice(split + 1)))
  }
  return map
}

export function buildCatalogIndex(entries: readonly CatalogEntry[]): CatalogIndex {
  const byFullName = new Map<string, CatalogTableInfo>()
  const byBareName = new Map<string, CatalogTableInfo | null>()
  for (const e of entries) {
    const full = e.table.toLowerCase()
    const columnTypes = parseCatalogColumns(e.columns)
    const info: CatalogTableInfo = {
      table: full,
      displayName: e.table,
      rows: e.rows,
      columnTypes,
      columnCount: e.columns.length,
      hasDeletedColumn: columnTypes.has('_deleted'),
    }
    byFullName.set(full, info)
    const bare = full.slice(full.indexOf('.') + 1)
    byBareName.set(bare, byBareName.has(bare) ? null : info)
  }
  return { byFullName, byBareName }
}

export function lookupCatalogTable(index: CatalogIndex, name: string): CatalogTableInfo | null {
  const key = name.toLowerCase()
  return index.byFullName.get(key) ?? index.byBareName.get(key) ?? null
}

export function positionalArgs(expr: SqlAstExpression): SqlAstExpression[] {
  if (!Array.isArray(expr.arguments)) return []
  return expr.arguments.filter((a) => a.name === '' || a.name === undefined).map((a) => a.expression)
}

function pushCaseChildren(expr: SqlAstExpression, out: SqlAstExpression[]) {
  if (Array.isArray(expr.case_checks)) {
    for (const b of expr.case_checks) {
      if (!isRecord(b)) continue
      if (isRecord(b.when_expr)) out.push(b.when_expr as SqlAstExpression)
      if (isRecord(b.then_expr)) out.push(b.then_expr as SqlAstExpression)
    }
  }
  if (isRecord(expr.else_expr)) out.push(expr.else_expr as SqlAstExpression)
}

export function childExpressionsOf(expr: SqlAstExpression): SqlAstExpression[] {
  const out = [expr.child, expr.left, expr.right, expr.expr, expr.lhs].filter((c): c is SqlAstExpression =>
    Boolean(c),
  )
  out.push(...(expr.children ?? []), ...positionalArgs(expr))
  pushCaseChildren(expr, out)
  return out
}

export function isLocalizingCall(expr: SqlAstExpression): boolean {
  if (expr.class !== 'FUNCTION') return false
  const fn = lowerText(expr.function_name)
  if (fn === 'local_time' || fn === 'local_day_start') return true
  if (fn !== 'timezone') return false
  const tz = stringLiteralText(positionalArgs(expr)[0])
  return tz === null || !UTC_ZONES.has(tz.trim().toLowerCase())
}

export function isIntegerOne(expr: SqlAstExpression | null | undefined): boolean {
  return expr?.class === 'CONSTANT' && expr.literal?.kind === 'INTEGER' && expr.literal.text === '1'
}

export function isOrderedRowNumber(expr: SqlAstExpression | null | undefined): boolean {
  if (!expr || expr.class !== 'WINDOW') return false
  const isDedup = DEDUP_TYPES.has(expr.type) || DEDUP_FNS.has(lowerText(expr.function_name))
  return isDedup && Array.isArray(expr.orders) && expr.orders.length > 0
}

export function canonicalTableName(ref: SqlAstTableRef): string | null {
  const [cat, schema, table] = [
    lowerText(ref.catalog_name),
    lowerText(ref.schema_name),
    lowerText(ref.table_name),
  ]
  if (table === '' || (cat !== '' && !WAREHOUSE_CATALOGS.has(cat))) return null
  return schema !== '' ? `${schema}.${table}` : table
}

export function matchRelationByQualifier(rel: RelationScope, qualifier: string): boolean {
  const t = qualifier.toLowerCase()
  return rel.alias === t || rel.tableName === t || rel.fullName === t
}

function resolveUnqualified(col: string, rels: readonly RelationScope[]): ColumnSemanticType | null {
  let matched: ColumnSemanticType | null = null
  for (const rel of rels) {
    const found = rel.columnTypes.get(col)
    if (found === undefined) continue
    if (matched === null) matched = found
    else if (matched !== found) return 'OTHER'
  }
  return matched
}

function resolveQualified(
  qual: string,
  col: string,
  rels: readonly RelationScope[],
): ColumnSemanticType | null {
  for (const rel of rels) {
    if (!matchRelationByQualifier(rel, qual)) continue
    const found = rel.columnTypes.get(col)
    if (found !== undefined) return found
  }
  return null
}

function resolveMultiPart(
  parts: readonly string[],
  rels: readonly RelationScope[],
): ColumnSemanticType | null {
  const off = parts.length >= 4 && parts[0] !== undefined && WAREHOUSE_CATALOGS.has(parts[0]) ? 1 : 0
  const [schema, table, col] = [parts[off], parts[off + 1], parts[off + 2]]
  if (schema === undefined || table === undefined || col === undefined) return null
  return resolveQualified(`${schema}.${table}`, col, rels) ?? resolveQualified(table, col, rels)
}

export function resolveColumnType(
  names: readonly string[] | undefined,
  rels: readonly RelationScope[],
): ColumnSemanticType | null {
  if (!names || names.length === 0) return null
  const p = names.map((s) => s.toLowerCase())
  if (p.length === 1 && p[0] !== undefined) return resolveUnqualified(p[0], rels)
  if (p.length === 2 && p[0] !== undefined && p[1] !== undefined) return resolveQualified(p[0], p[1], rels)
  return resolveMultiPart(p, rels)
}

export function inferExpressionType(
  expr: SqlAstExpression,
  rels: readonly RelationScope[],
): ColumnSemanticType {
  if (expr.class === 'COLUMN_REF') return resolveColumnType(expr.column_names, rels) ?? 'OTHER'
  if (expr.class === 'FUNCTION') {
    if (isLocalizingCall(expr)) return 'LOCAL_TIMESTAMP'
    if (lowerText(expr.function_name) === 'timezone') {
      const target = positionalArgs(expr)[1]
      return target ? inferExpressionType(target, rels) : 'OTHER'
    }
  }
  if (expr.class === 'CAST') {
    const t = isRecord(expr.type_expr) ? expr.type_expr : null
    return classifyColumnType(lowerText(t?.type_name))
  }
  return 'OTHER'
}

function outputNameOf(expr: SqlAstExpression): string | null {
  if (typeof expr.alias === 'string' && expr.alias !== '') return expr.alias.toLowerCase()
  if (expr.class === 'COLUMN_REF' && Array.isArray(expr.column_names)) {
    return expr.column_names.at(-1)?.toLowerCase() ?? null
  }
  return null
}

function isStarExcluded(expr: SqlAstExpression, rel: RelationScope, col: string): boolean {
  if ((expr.exclude_list ?? []).some((n) => n.toLowerCase() === col)) return true
  return (expr.qualified_exclude_list ?? []).some((q) => {
    if (lowerText(q.column) !== col) return false
    const t = lowerText(q.table)
    return t === '' || matchRelationByQualifier(rel, t)
  })
}

function starRename(expr: SqlAstExpression, rel: RelationScope, col: string): string {
  for (const e of expr.rename_list ?? []) {
    if (lowerText(e.key.column) !== col) continue
    const t = lowerText(e.key.table)
    if (t === '' || matchRelationByQualifier(rel, t)) return e.value.toLowerCase()
  }
  return col
}

function appendRelStarCols(
  expr: SqlAstExpression,
  rel: RelationScope,
  rels: readonly RelationScope[],
  out: OutputColumn[],
) {
  for (const [col, base] of rel.columnTypes) {
    if (isStarExcluded(expr, rel, col)) continue
    const rep = (expr.replace_list ?? []).find((e) => e.key.toLowerCase() === col)?.value
    out.push({ name: starRename(expr, rel, col), type: rep ? inferExpressionType(rep, rels) : base })
  }
}

function copyStarColumns(
  expr: SqlAstExpression,
  rels: readonly RelationScope[],
  out: OutputColumn[],
): CatalogTableInfo | null {
  const target = lowerText(expr.relation_name)
  let wide: CatalogTableInfo | null = null
  for (const rel of rels) {
    if (target !== '' && !matchRelationByQualifier(rel, target)) continue
    if (wide === null) wide = rel.catalogInfo ?? rel.wideStarSource ?? null
    appendRelStarCols(expr, rel, rels, out)
  }
  return wide
}

function colsToMap(
  cols: readonly OutputColumn[],
  aliases?: readonly string[],
): Map<string, ColumnSemanticType> {
  const out = new Map<string, ColumnSemanticType>()
  for (let i = 0; i < cols.length; i += 1) {
    const col = cols[i]
    if (!col) continue
    const alias = aliases?.[i]
    const name = alias !== undefined && alias !== '' ? alias.toLowerCase() : col.name
    if (name !== null) out.set(name, col.type)
  }
  return out
}

function inferSelectShape(
  node: SqlAstQueryNode,
  cat: CatalogIndex,
  scope: CteScope,
): { cols: OutputColumn[]; wideStar: CatalogTableInfo | null } {
  if (node.type !== 'SELECT_NODE') {
    const first = node.left ?? node.children?.[0]
    return first ? inferSelectShape(first, cat, scope) : { cols: [], wideStar: null }
  }
  const inner = collectCteContexts(node, cat, scope, null)
  const rels = collectFromRelations(node.from_table, cat, inner)
  const cols: OutputColumn[] = []
  let wideStar: CatalogTableInfo | null = null
  for (const expr of node.select_list ?? []) {
    if (expr.class === 'STAR') wideStar = copyStarColumns(expr, rels, cols) ?? wideStar
    else cols.push({ name: outputNameOf(expr), type: inferExpressionType(expr, rels) })
  }
  return { cols, wideStar }
}

export function inferSelectOutputColumns(node: SqlAstQueryNode, cat: CatalogIndex): OutputColumn[] {
  return inferSelectShape(node, cat, EMPTY_SCOPE).cols
}

function effectiveAlias(expr: SqlAstExpression, override: string | undefined): string | null {
  const raw = override !== undefined && override !== '' ? override : expr.alias
  return typeof raw === 'string' && raw !== '' ? raw.toLowerCase() : null
}

export function rowNumberAliasesOfSelect(node: SqlAstQueryNode, aliases?: readonly string[]): Set<string> {
  const found = new Set<string>()
  if (node.type !== 'SELECT_NODE') return found
  const list = node.select_list ?? []
  for (let i = 0; i < list.length; i += 1) {
    const expr = list[i]
    if (!expr || !isOrderedRowNumber(expr)) continue
    const name = effectiveAlias(expr, aliases?.[i])
    if (name !== null) found.add(name)
  }
  return found
}

function catalogRelation(
  ref: SqlAstTableRef,
  table: string,
  alias: string,
  cat: CatalogIndex,
): RelationScope {
  const fullName = canonicalTableName(ref)
  const info = fullName !== null ? lookupCatalogTable(cat, fullName) : null
  return {
    alias,
    tableName: table,
    fullName: fullName ?? table,
    catalogInfo: info,
    columnTypes: info?.columnTypes ?? new Map(),
    wideStarSource: null,
  }
}

function collectTableRelation(ref: SqlAstTableRef, cat: CatalogIndex, scope: CteScope): RelationScope | null {
  const table = lowerText(ref.table_name)
  if (table === '') return null
  const alias = lowerText(ref.alias) || table
  if (lowerText(ref.schema_name) === '' && scope.types.has(table)) {
    return {
      alias,
      tableName: table,
      fullName: table,
      catalogInfo: null,
      columnTypes: scope.types.get(table) ?? new Map(),
      wideStarSource: scope.wideStar.get(table) ?? null,
    }
  }
  return catalogRelation(ref, table, alias, cat)
}

function collectFromRelations(
  ref: SqlAstTableRef | null | undefined,
  cat: CatalogIndex,
  scope: CteScope,
): RelationScope[] {
  if (!ref) return []
  if (ref.type === 'BASE_TABLE') {
    const single = collectTableRelation(ref, cat, scope)
    return single ? [single] : []
  }
  if (ref.type === 'JOIN') {
    return [...collectFromRelations(ref.left, cat, scope), ...collectFromRelations(ref.right, cat, scope)]
  }
  if (ref.type === 'SUBQUERY' && ref.subquery?.node) {
    const alias = lowerText(ref.alias)
    const s = inferSelectShape(ref.subquery.node, cat, scope)
    return [
      {
        alias,
        tableName: alias,
        fullName: alias,
        catalogInfo: null,
        columnTypes: colsToMap(s.cols, ref.column_name_alias),
        wideStarSource: s.wideStar,
      },
    ]
  }
  return []
}

function walkFromSubqueries(
  ref: SqlAstTableRef | null | undefined,
  cat: CatalogIndex,
  scope: CteScope,
  out: SelectNodeContext[],
) {
  if (!ref) return
  if (ref.type === 'JOIN') {
    walkFromSubqueries(ref.left, cat, scope, out)
    walkFromSubqueries(ref.right, cat, scope, out)
    walkExprSubqueries(ref.condition, cat, scope, out)
    return
  }
  if (ref.type === 'SUBQUERY' && ref.subquery?.node) {
    collectNodeContexts(ref.subquery.node, cat, scope, out)
  }
}

function walkExprSubqueries(val: unknown, cat: CatalogIndex, scope: CteScope, out: SelectNodeContext[]) {
  if (Array.isArray(val)) {
    for (const item of val) walkExprSubqueries(item, cat, scope, out)
    return
  }
  if (!isRecord(val)) return
  if (val.class === 'SUBQUERY' && isRecord(val.subquery) && isRecord(val.subquery.node)) {
    collectNodeContexts(val.subquery.node as SqlAstQueryNode, cat, scope, out)
    return
  }
  for (const child of Object.values(val)) walkExprSubqueries(child, cat, scope, out)
}

function collectCteContexts(
  node: SqlAstQueryNode,
  cat: CatalogIndex,
  outer: CteScope,
  out: SelectNodeContext[] | null,
): CteScope {
  const entries = node.cte_map?.map
  if (!entries || entries.length === 0) return outer
  const types = new Map(outer.types)
  const wideStar = new Map(outer.wideStar)
  const rn = new Map(outer.rn)
  const scope: CteScope = { types, wideStar, rn }
  for (const e of entries) {
    const key = lowerText(e.key)
    if (out !== null) collectNodeContexts(e.value.query_node, cat, scope, out)
    if (key === '') continue
    const shape = inferSelectShape(e.value.query_node, cat, scope)
    types.set(key, colsToMap(shape.cols, e.value.aliases))
    wideStar.set(key, shape.wideStar)
    const rnAliases = rowNumberAliasesOfSelect(e.value.query_node, e.value.aliases)
    if (rnAliases.size > 0) rn.set(key, rnAliases)
  }
  return scope
}

function collectNodeContexts(
  node: SqlAstQueryNode | null | undefined,
  cat: CatalogIndex,
  outer: CteScope,
  out: SelectNodeContext[],
) {
  if (!node) return
  const scope = collectCteContexts(node, cat, outer, out)
  if (node.type === 'SELECT_NODE') {
    const relations = collectFromRelations(node.from_table, cat, scope)
    out.push({ node, relations, cteRowNumberAliases: scope.rn })
    walkFromSubqueries(node.from_table, cat, scope, out)
    walkExprSubqueries([node.select_list, node.where_clause, node.having, node.qualify], cat, scope, out)
    return
  }
  for (const b of [node.left, node.right, ...(node.children ?? [])]) {
    collectNodeContexts(b, cat, scope, out)
  }
}

export function collectSelectContexts(
  statements: readonly SqlAstStatement[],
  cat: CatalogIndex,
): SelectNodeContext[] {
  const out: SelectNodeContext[] = []
  for (const stmt of statements) collectNodeContexts(stmt.node, cat, EMPTY_SCOPE, out)
  return out
}

export function referencedCatalogTables(
  statements: readonly SqlAstStatement[],
  cat: CatalogIndex,
): CatalogTableInfo[] {
  const found: CatalogTableInfo[] = []
  const seen = new Set<string>()
  for (const name of extractTablesFromAst(statements).tables) {
    const info = lookupCatalogTable(cat, name)
    if (info && !seen.has(info.table)) {
      seen.add(info.table)
      found.push(info)
    }
  }
  return found
}

export function walkAstExpressions(
  value: unknown,
  visit: (expr: SqlAstExpression) => void,
  skipSubqueries = false,
) {
  if (Array.isArray(value)) {
    for (const item of value) walkAstExpressions(item, visit, skipSubqueries)
    return
  }
  if (!isRecord(value) || (skipSubqueries && value.class === 'SUBQUERY')) return
  if (typeof value.class === 'string' && typeof value.type === 'string') visit(value as SqlAstExpression)
  for (const child of Object.values(value)) walkAstExpressions(child, visit, skipSubqueries)
}
