import { WAREHOUSE_CATALOGS } from './revisions.ts'
import type { SqlAstExpression, SqlAstQualifiedColumn, SqlAstTableRef } from './sql-ast.ts'

export interface ColumnRef {
  table: string
  column: string
}

export type FilterClause = 'where' | 'join' | 'group_by' | 'having' | 'qualify' | 'order_by'

export interface ColumnProjection {
  column: string
  sources: ColumnRef[]
}

export interface QueryFilterRef {
  table: string
  column: string
  clauses: FilterClause[]
}

export interface QueryColumnLineage {
  outputs: ColumnProjection[]
  filters: QueryFilterRef[]
  tables: string[]
  partial: boolean
  partialReasons: string[]
}

export interface RelationColumn {
  name: string
  sources: ColumnRef[]
}

export interface Relation {
  alias: string
  tableName: string
  fullName: string
  warehouseTable: string | null
  columns: RelationColumn[]
  unknownSchema: boolean
}

type ColumnLookup = { kind: 'resolved'; sources: ColumnRef[] } | { kind: 'unresolved' }

export interface Scope {
  relations: Relation[]
  ctes: ReadonlyMap<string, RelationColumn[]>
  outer: Scope | null
  selectAliases: ReadonlyMap<string, ColumnRef[]>
  lambdaParams: ReadonlySet<string>
}

export interface WalkState {
  tableColumns: ReadonlyMap<string, readonly string[]>
  tables: Set<string>
  filters: Map<string, { ref: ColumnRef; clauses: Set<FilterClause> }>
  partialReasons: Set<string>
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function lower(value: string | undefined): string {
  return typeof value === 'string' ? value.toLowerCase() : ''
}

function refKey(ref: ColumnRef): string {
  return `${ref.table.toLowerCase()}\0${ref.column.toLowerCase()}`
}

export function dedupeRefs(refs: readonly ColumnRef[]): ColumnRef[] {
  const seen = new Map<string, ColumnRef>()
  for (const ref of refs) {
    const key = refKey(ref)
    if (!seen.has(key)) seen.set(key, ref)
  }
  return [...seen.values()].sort((a, b) =>
    a.table === b.table ? a.column.localeCompare(b.column) : a.table.localeCompare(b.table),
  )
}

export function recordFilterRefs(state: WalkState, refs: readonly ColumnRef[], clause: FilterClause) {
  for (const ref of refs) {
    const key = refKey(ref)
    let entry = state.filters.get(key)
    if (!entry) {
      entry = { ref, clauses: new Set() }
      state.filters.set(key, entry)
    }
    entry.clauses.add(clause)
  }
}

export function applyColumnAliases(
  columns: readonly RelationColumn[],
  aliases: readonly string[] | undefined,
): RelationColumn[] {
  if (!aliases || aliases.length === 0) return [...columns]
  return columns.map((col, index) => ({
    name: aliases[index] ?? col.name,
    sources: col.sources,
  }))
}

export function canonicalTableRef(ref: SqlAstTableRef): string | null {
  const catalog = lower(ref.catalog_name)
  const schema = lower(ref.schema_name)
  const table = lower(ref.table_name)
  if (table === '') return null
  if (catalog !== '' && !WAREHOUSE_CATALOGS.has(catalog)) return null
  return schema !== '' ? `${schema}.${table}` : table
}

export function lookupTableColumns(
  tableColumns: ReadonlyMap<string, readonly string[]>,
  fullName: string,
): readonly string[] | undefined {
  const direct = tableColumns.get(fullName)
  if (direct) return direct
  const key = fullName.toLowerCase()
  for (const [candidate, cols] of tableColumns) {
    if (candidate.toLowerCase() === key) return cols
  }
  return undefined
}

function matchRelation(rel: Relation, qualifier: string): boolean {
  const target = qualifier.toLowerCase()
  return rel.alias.toLowerCase() === target || rel.tableName.toLowerCase() === target
}

const UNRESOLVED: ColumnLookup = { kind: 'unresolved' }

function resolvedLookup(sources: ColumnRef[]): ColumnLookup {
  return { kind: 'resolved', sources }
}

function lookupColumnInRelation(rel: Relation, columnName: string): ColumnLookup {
  const target = columnName.toLowerCase()
  const match = rel.columns.find((col) => col.name.toLowerCase() === target)
  if (match) return resolvedLookup(match.sources)
  if (rel.unknownSchema && rel.warehouseTable) {
    return resolvedLookup([{ table: rel.warehouseTable, column: columnName }])
  }
  return UNRESOLVED
}

function lookupInRelations(relations: readonly Relation[], columnName: string): ColumnLookup {
  const found: ColumnRef[] = []
  let matched = false
  for (const rel of relations) {
    const hit = lookupColumnInRelation(rel, columnName)
    if (hit.kind === 'resolved') {
      matched = true
      found.push(...hit.sources)
    }
  }
  return matched ? resolvedLookup(dedupeRefs(found)) : UNRESOLVED
}

export function lookupSourcesInRelations(relations: readonly Relation[], columnName: string): ColumnRef[] {
  const hit = lookupInRelations(relations, columnName)
  return hit.kind === 'resolved' ? hit.sources : []
}

function lookupInMatchedRelations(matched: readonly Relation[], column: string): ColumnLookup {
  const found = lookupInRelations(matched, column)
  if (found.kind === 'resolved') return found
  const fallback = matched.find((rel) => rel.warehouseTable)
  if (fallback?.warehouseTable) return resolvedLookup([{ table: fallback.warehouseTable, column }])
  return UNRESOLVED
}

function resolveUnqualifiedExact(name: string, scope: Scope): ColumnLookup {
  const lowerName = name.toLowerCase()
  if (scope.lambdaParams.has(lowerName)) return resolvedLookup([])
  const fromRelations = lookupInRelations(scope.relations, name)
  if (fromRelations.kind === 'resolved') return fromRelations
  const aliased = scope.selectAliases.get(lowerName)
  if (aliased !== undefined) return resolvedLookup(aliased)
  return scope.outer ? resolveUnqualifiedExact(name, scope.outer) : UNRESOLVED
}

function resolveUnqualified(name: string, scope: Scope): ColumnLookup {
  const exact = resolveUnqualifiedExact(name, scope)
  if (exact.kind === 'resolved') return exact
  const only = scope.relations.length === 1 ? scope.relations[0] : undefined
  if (only?.warehouseTable) {
    return resolvedLookup([{ table: only.warehouseTable, column: name }])
  }
  return UNRESOLVED
}

function resolveTwoPart(qualifier: string, column: string, scope: Scope): ColumnLookup {
  const lowerQualifier = qualifier.toLowerCase()
  const matched = scope.relations.filter((rel) => matchRelation(rel, qualifier))
  if (matched.length > 0) {
    const found = lookupInRelations(matched, column)
    if (found.kind === 'resolved') return found
    if (!scope.lambdaParams.has(lowerQualifier)) {
      const fallback = matched.find((rel) => rel.warehouseTable)
      if (fallback?.warehouseTable) return resolvedLookup([{ table: fallback.warehouseTable, column }])
    }
  }
  const asStruct = lookupInRelations(scope.relations, qualifier)
  if (asStruct.kind === 'resolved') return asStruct
  const aliasedStruct = scope.selectAliases.get(lowerQualifier)
  if (aliasedStruct !== undefined) return resolvedLookup(aliasedStruct)
  if (scope.lambdaParams.has(lowerQualifier)) return resolvedLookup([])
  return scope.outer ? resolveTwoPart(qualifier, column, scope.outer) : UNRESOLVED
}

function resolveThreePart(first: string, second: string, third: string, scope: Scope): ColumnLookup {
  const full = `${first.toLowerCase()}.${second.toLowerCase()}`
  const matched = scope.relations.filter((rel) => rel.fullName.toLowerCase() === full)
  if (matched.length > 0) {
    const hit = lookupInMatchedRelations(matched, third)
    if (hit.kind === 'resolved') return hit
  }
  return resolveTwoPart(first, second, scope)
}

export function resolveColumnRef(names: readonly string[], scope: Scope): ColumnLookup {
  const [first, second, third, fourth] = names
  if (first === undefined) return UNRESOLVED
  if (second === undefined) return resolveUnqualified(first, scope)
  if (third === undefined) return resolveTwoPart(first, second, scope)
  if (fourth === undefined) return resolveThreePart(first, second, third, scope)
  if (WAREHOUSE_CATALOGS.has(first.toLowerCase())) return resolveThreePart(second, third, fourth, scope)
  return resolveThreePart(first, second, third, scope)
}

function matchesQualified(entry: SqlAstQualifiedColumn, rel: Relation, colName: string): boolean {
  if (lower(entry.column) !== colName.toLowerCase()) return false
  if (entry.table && entry.table !== '' && !matchRelation(rel, entry.table)) return false
  return true
}

function isExcluded(expr: SqlAstExpression, rel: Relation, colName: string): boolean {
  const target = colName.toLowerCase()
  if ((expr.exclude_list ?? []).some((name) => name.toLowerCase() === target)) return true
  return (expr.qualified_exclude_list ?? []).some((entry) => matchesQualified(entry, rel, colName))
}

function replacementFor(expr: SqlAstExpression, colName: string): SqlAstExpression | undefined {
  const target = colName.toLowerCase()
  return (expr.replace_list ?? []).find((entry) => entry.key.toLowerCase() === target)?.value
}

function renameFor(expr: SqlAstExpression, rel: Relation, colName: string): string {
  const renamed = (expr.rename_list ?? []).find((entry) => matchesQualified(entry.key, rel, colName))
  return renamed ? renamed.value : colName
}

function expandRelationStar(
  rel: Relation,
  expr: SqlAstExpression,
  resolveExpr: (node: SqlAstExpression) => ColumnRef[],
  state: WalkState,
): RelationColumn[] {
  if (rel.unknownSchema) {
    state.partialReasons.add('Star expansion on table with unknown schema')
    return []
  }
  const expanded: RelationColumn[] = []
  for (const col of rel.columns) {
    if (isExcluded(expr, rel, col.name)) continue
    const replacement = replacementFor(expr, col.name)
    const sources = replacement ? resolveExpr(replacement) : col.sources
    expanded.push({ name: renameFor(expr, rel, col.name), sources })
  }
  return expanded
}

export function expandStar(
  expr: SqlAstExpression,
  scope: Scope,
  state: WalkState,
  resolveExpr: (node: SqlAstExpression) => ColumnRef[],
): RelationColumn[] {
  if (expr.columns) state.partialReasons.add('Dynamic COLUMNS() star expression')
  const relationName = expr.relation_name ?? ''
  const selected =
    relationName !== '' ? scope.relations.filter((rel) => matchRelation(rel, relationName)) : scope.relations
  if (selected.length === 0) {
    state.partialReasons.add(
      relationName !== '' ? `Unresolved ${relationName}.* expansion` : 'Unresolved SELECT * expansion',
    )
    return []
  }
  return selected.flatMap((rel) => expandRelationStar(rel, expr, resolveExpr, state))
}
