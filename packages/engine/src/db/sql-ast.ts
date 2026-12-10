import { errorMessage } from '@etlo/connector-sdk'
import { tokenTableNames, WAREHOUSE_CATALOGS } from './revisions.ts'

interface SqlAstCteEntry {
  key: string
  value: {
    aliases?: string[]
    query_node: SqlAstQueryNode
  }
}

export interface SqlAstCteMap {
  map: SqlAstCteEntry[]
}

export interface SqlAstQueryNode {
  type: string
  cte_map?: SqlAstCteMap
  select_list?: SqlAstExpression[]
  from_table?: SqlAstTableRef | null
  where_clause?: SqlAstExpression | null
  group_expressions?: SqlAstExpression[]
  having?: SqlAstExpression | null
  qualify?: SqlAstExpression | null
  modifiers?: unknown[]
  setop_type?: string
  left?: SqlAstQueryNode | null
  right?: SqlAstQueryNode | null
  children?: SqlAstQueryNode[]
  cte_name?: string
  [key: string]: unknown
}

export interface SqlAstStatement {
  node: SqlAstQueryNode
  named_param_map?: unknown[]
}

export interface SqlAstTableRef {
  type: string
  alias?: string
  catalog_name?: string
  schema_name?: string
  table_name?: string
  column_name_alias?: string[]
  left?: SqlAstTableRef | null
  right?: SqlAstTableRef | null
  condition?: SqlAstExpression | null
  using_columns?: string[]
  subquery?: SqlAstStatement | null
  function?: SqlAstExpression | null
  source?: SqlAstTableRef | null
  expected_names?: string[]
  values?: SqlAstExpression[][]
  with_ordinality?: 'WITH_ORDINALITY' | 'WITHOUT_ORDINALITY'
  [key: string]: unknown
}

export interface SqlAstQualifiedColumn {
  catalog?: string
  schema?: string
  table?: string
  column?: string
}

export interface SqlAstExpression {
  class: string
  type: string
  alias?: string
  column_names?: string[]
  relation_name?: string
  exclude_list?: string[]
  qualified_exclude_list?: SqlAstQualifiedColumn[]
  replace_list?: { key: string; value: SqlAstExpression }[]
  rename_list?: { key: SqlAstQualifiedColumn; value: string }[]
  columns?: boolean
  expr?: SqlAstExpression | null
  function_name?: string
  schema?: string
  catalog?: string
  arguments?: { name: string; expression: SqlAstExpression }[]
  literal?: { kind: string; text: string }
  subquery?: SqlAstStatement | null
  subquery_type?: string
  child?: SqlAstExpression | null
  children?: SqlAstExpression[]
  left?: SqlAstExpression | null
  right?: SqlAstExpression | null
  lhs?: SqlAstExpression | null
  syntax_type?: string
  filter?: SqlAstExpression | null
  [key: string]: unknown
}

export type SqlAstResult =
  | { kind: 'parsed'; statements: SqlAstStatement[] }
  | { kind: 'error'; errorType: string; message: string }

export interface SqlAstParser {
  parseSqlAst(sql: string): Promise<SqlAstResult>
}

export interface AstTableReference {
  catalog: string
  schema: string
  table: string
}

interface AstShowReference {
  showType: string
  ofQuery: boolean
}

export interface AstTableExtraction {
  tables: ReadonlySet<string>
  nestedQueries: string[]
  dynamicArguments: string[]
  hasDynamicQuery: boolean
  references: AstTableReference[]
  tableFunctions: string[]
  functions: string[]
  qualifiedFunctions: string[]
  shows: AstShowReference[]
}

interface RawSqlAst {
  error?: boolean
  error_type?: string
  error_message?: string
  statements?: SqlAstStatement[]
}

function decodeSqlAst(raw: unknown): SqlAstResult {
  if (typeof raw !== 'string') {
    return { kind: 'error', errorType: 'invalid', message: 'DuckDB returned no SQL AST text' }
  }
  try {
    const parsed = JSON.parse(raw) as RawSqlAst
    if (parsed.error) {
      return {
        kind: 'error',
        errorType: parsed.error_type ?? 'unknown',
        message: parsed.error_message ?? 'SQL parse error',
      }
    }
    return { kind: 'parsed', statements: Array.isArray(parsed.statements) ? parsed.statements : [] }
  } catch (error) {
    return { kind: 'error', errorType: 'json', message: errorMessage(error) }
  }
}

export async function parseSqlWith(
  run: (sql: string, params: { sql: string }) => Promise<{ ast: unknown }[]>,
  sql: string,
): Promise<SqlAstResult> {
  try {
    const [row] = await run('select json_serialize_sql($sql) as ast', { sql })
    return decodeSqlAst(row?.ast)
  } catch (error) {
    return { kind: 'error', errorType: 'exception', message: errorMessage(error) }
  }
}

interface MutableExtraction extends AstTableExtraction {
  tables: Set<string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function lowerString(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : ''
}

function stringLiteral(expr: unknown): string | null {
  if (!isRecord(expr) || expr.class !== 'CONSTANT') return null
  const literal = expr.literal
  if (!isRecord(literal) || literal.kind !== 'STRING' || typeof literal.text !== 'string') return null
  return literal.text
}

function addTokenTables(text: string, tables: Set<string>) {
  for (const name of tokenTableNames(text)) tables.add(name)
}

function collectDottedColumnRefs(names: unknown[], out: string[]) {
  for (const part of names) {
    if (typeof part === 'string' && part.includes('.')) out.push(part)
  }
}

function collectDynamicText(value: unknown, out: string[]) {
  if (Array.isArray(value)) {
    for (const item of value) collectDynamicText(item, out)
    return
  }
  if (!isRecord(value)) return
  const text = stringLiteral(value)
  if (text !== null) {
    out.push(text)
    return
  }
  if (value.class === 'COLUMN_REF' && Array.isArray(value.column_names)) {
    collectDottedColumnRefs(value.column_names, out)
    return
  }
  for (const child of Object.values(value)) collectDynamicText(child, out)
}

function positionalArgs(fn: Record<string, unknown>): unknown[] {
  if (!Array.isArray(fn.arguments)) return []
  return fn.arguments
    .filter((arg) => isRecord(arg) && (arg.name === '' || arg.name === undefined))
    .map((arg) => (arg as Record<string, unknown>).expression)
}

function extractQueryTableList(expr: Record<string, unknown>, out: MutableExtraction): boolean {
  if (expr.class !== 'FUNCTION' || lowerString(expr.function_name) !== 'list_value') return false
  if (!Array.isArray(expr.arguments)) return false
  let allStatic = true
  for (const arg of expr.arguments) {
    const item = isRecord(arg) ? arg.expression : undefined
    const text = stringLiteral(item)
    if (text !== null) {
      addTokenTables(text, out.tables)
    } else {
      allStatic = false
      collectDynamicText(item, out.dynamicArguments)
    }
  }
  return allStatic
}

function extractQueryTableMultiArg(literals: string[], out: MutableExtraction): boolean {
  const [first, second, third] = literals
  if (literals.length === 2 && first !== undefined && second !== undefined) {
    out.tables.add(`${first.toLowerCase()}.${second.toLowerCase()}`)
    return true
  }
  if (literals.length === 3 && first !== undefined && second !== undefined && third !== undefined) {
    if (WAREHOUSE_CATALOGS.has(first.toLowerCase())) {
      out.tables.add(`${second.toLowerCase()}.${third.toLowerCase()}`)
    }
    return true
  }
  return false
}

function extractColumnRefTables(arg: Record<string, unknown>, out: MutableExtraction): boolean {
  if (arg.class !== 'COLUMN_REF' || !Array.isArray(arg.column_names)) return false
  const names = arg.column_names.filter((part): part is string => typeof part === 'string')
  const [first, second] = names
  if (names.length === 1 && first !== undefined && first.includes('.')) {
    addTokenTables(first, out.tables)
    return true
  }
  if (names.length === 2 && first !== undefined && second !== undefined) {
    out.tables.add(`${first.toLowerCase()}.${second.toLowerCase()}`)
    return true
  }
  return false
}

function extractQueryTableSingleArg(arg: unknown, out: MutableExtraction): boolean {
  const single = stringLiteral(arg)
  if (single !== null) {
    addTokenTables(single, out.tables)
    return true
  }
  if (!isRecord(arg)) return false
  return extractQueryTableList(arg, out) || extractColumnRefTables(arg, out)
}

function extractQueryTableArgs(fn: Record<string, unknown>, out: MutableExtraction) {
  const args = positionalArgs(fn)
  if (args.length === 1 && extractQueryTableSingleArg(args[0], out)) return
  const literals = args.map(stringLiteral)
  if (literals.every((item): item is string => item !== null) && extractQueryTableMultiArg(literals, out)) {
    return
  }
  collectDynamicText(args, out.dynamicArguments)
}

function extractQueryArgs(fn: Record<string, unknown>, out: MutableExtraction) {
  const args = positionalArgs(fn)
  if (args.length === 1) {
    const sql = stringLiteral(args[0])
    if (sql !== null) {
      out.nestedQueries.push(sql)
      return
    }
  }
  collectDynamicText(args, out.dynamicArguments)
}

function recordReference(reference: AstTableReference, ctes: ReadonlySet<string>, out: MutableExtraction) {
  const { catalog, schema, table } = reference
  if (catalog !== '' || schema !== '' || !ctes.has(table)) out.references.push(reference)
}

function recordTableRef(obj: Record<string, unknown>, ctes: ReadonlySet<string>, out: MutableExtraction) {
  const catalog = lowerString(obj.catalog_name)
  const schema = lowerString(obj.schema_name)
  const table = lowerString(obj.table_name)
  if (table === '') return
  recordReference({ catalog, schema, table }, ctes, out)
  if (catalog !== '' && !WAREHOUSE_CATALOGS.has(catalog)) return
  if (schema !== '') {
    out.tables.add(`${schema}.${table}`)
    return
  }
  if (catalog === '' && !table.includes('.') && !ctes.has(table)) {
    out.tables.add(table)
  }
}

function recordQualifiedFunction(fn: Record<string, unknown>, out: MutableExtraction) {
  const catalog = lowerString(fn.catalog)
  const schema = lowerString(fn.schema)
  if (catalog === '' && schema === '') return
  const name = lowerString(fn.function_name)
  out.qualifiedFunctions.push([catalog, schema, name].filter((part) => part !== '').join('.'))
}

function walkTableFunction(obj: Record<string, unknown>, ctes: ReadonlySet<string>, out: MutableExtraction) {
  const fn = obj.function
  if (isRecord(fn)) {
    const name = lowerString(fn.function_name)
    out.tableFunctions.push(name)
    recordQualifiedFunction(fn, out)
    if (name === 'query_table') {
      out.hasDynamicQuery = true
      extractQueryTableArgs(fn, out)
    } else if (name === 'query') {
      out.hasDynamicQuery = true
      extractQueryArgs(fn, out)
    }
    for (const child of Object.values(fn)) walkValue(child, ctes, out)
  }
  for (const [key, child] of Object.entries(obj)) {
    if (key !== 'function') walkValue(child, ctes, out)
  }
}

function walkCteMap(cteMap: unknown, ctes: ReadonlySet<string>, out: MutableExtraction): ReadonlySet<string> {
  if (!isRecord(cteMap) || !Array.isArray(cteMap.map) || cteMap.map.length === 0) return ctes
  const scope = new Set(ctes)
  for (const entry of cteMap.map) {
    if (!isRecord(entry)) continue
    walkValue(entry.value, scope, out)
    const key = lowerString(entry.key)
    if (key !== '') scope.add(key)
  }
  return scope
}

function walkRecursiveCte(obj: Record<string, unknown>, ctes: ReadonlySet<string>, out: MutableExtraction) {
  const scope = walkCteMap(obj.cte_map, ctes, out)
  walkValue(obj.left, scope, out)
  const recursiveScope = new Set(scope)
  const cteName = lowerString(obj.cte_name)
  if (cteName !== '') recursiveScope.add(cteName)
  for (const [key, child] of Object.entries(obj)) {
    if (key === 'cte_map' || key === 'left') continue
    walkValue(child, recursiveScope, out)
  }
}

function walkObject(obj: Record<string, unknown>, ctes: ReadonlySet<string>, out: MutableExtraction) {
  if (obj.type === 'BASE_TABLE') {
    recordTableRef(obj, ctes, out)
    return
  }
  if (obj.type === 'TABLE_FUNCTION') {
    walkTableFunction(obj, ctes, out)
    return
  }
  if (obj.type === 'RECURSIVE_CTE_NODE') {
    walkRecursiveCte(obj, ctes, out)
    return
  }
  if (obj.class === 'FUNCTION') {
    out.functions.push(lowerString(obj.function_name))
    recordQualifiedFunction(obj, out)
  }
  if (obj.type === 'SHOW_REF') {
    out.shows.push({ showType: lowerString(obj.show_type), ofQuery: isRecord(obj.query) })
  }
  const scope = walkCteMap(obj.cte_map, ctes, out)
  for (const [key, child] of Object.entries(obj)) {
    if (key === 'cte_map') continue
    walkValue(child, scope, out)
  }
}

function walkValue(value: unknown, ctes: ReadonlySet<string>, out: MutableExtraction) {
  if (Array.isArray(value)) {
    for (const item of value) walkValue(item, ctes, out)
    return
  }
  if (isRecord(value)) walkObject(value, ctes, out)
}

export function extractTablesFromAst(statements: readonly SqlAstStatement[]): AstTableExtraction {
  const out: MutableExtraction = {
    tables: new Set(),
    nestedQueries: [],
    dynamicArguments: [],
    hasDynamicQuery: false,
    references: [],
    tableFunctions: [],
    functions: [],
    qualifiedFunctions: [],
    shows: [],
  }
  walkValue(statements, new Set(), out)
  return out
}

const MAX_REMEMBERED_PARSES = 5000
const MAX_NESTED_QUERY_DEPTH = 4
const parsedNamesByParser = new WeakMap<SqlAstParser, Map<string, ReadonlySet<string>>>()
const staticNamesByParser = new WeakMap<SqlAstParser, Map<string, ReadonlySet<string> | null>>()

function cacheFor(parser: SqlAstParser) {
  let cache = parsedNamesByParser.get(parser)
  if (!cache) {
    cache = new Map()
    parsedNamesByParser.set(parser, cache)
  }
  return cache
}

function staticCacheFor(parser: SqlAstParser) {
  let cache = staticNamesByParser.get(parser)
  if (!cache) {
    cache = new Map()
    staticNamesByParser.set(parser, cache)
  }
  return cache
}

async function astTableNamesFromParsed(
  parser: SqlAstParser,
  sql: string,
  parsed: SqlAstResult,
  depth = 0,
): Promise<ReadonlySet<string>> {
  if (parsed.kind === 'error') return tokenTableNames(sql)

  const extracted = extractTablesFromAst(parsed.statements)
  const names = new Set(extracted.tables)
  for (const arg of extracted.dynamicArguments) addTokenTables(arg, names)
  for (const nestedSql of extracted.nestedQueries) {
    const nested =
      depth < MAX_NESTED_QUERY_DEPTH
        ? await astTableNames(parser, nestedSql, depth + 1)
        : tokenTableNames(nestedSql)
    for (const name of nested) names.add(name)
  }
  return names
}

async function astTableNames(parser: SqlAstParser, sql: string, depth = 0): Promise<ReadonlySet<string>> {
  const cache = cacheFor(parser)
  const remembered = cache.get(sql)
  if (remembered) return remembered

  const parsed = await parser.parseSqlAst(sql)
  const names = await astTableNamesFromParsed(parser, sql, parsed, depth)
  remember(cache, sql, names)
  return names
}

export async function astStaticTableNames(
  parser: SqlAstParser,
  sql: string,
): Promise<ReadonlySet<string> | null> {
  const cache = staticCacheFor(parser)
  if (cache.has(sql)) return cache.get(sql) ?? null

  const parsed = await parser.parseSqlAst(sql)
  const names =
    parsed.kind === 'parsed'
      ? (() => {
          const extracted = extractTablesFromAst(parsed.statements)
          return extracted.hasDynamicQuery ? null : (extracted.tables as ReadonlySet<string>)
        })()
      : null
  if (cache.size >= MAX_REMEMBERED_PARSES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(sql, names)
  return names
}

function remember(cache: Map<string, ReadonlySet<string>>, sql: string, names: ReadonlySet<string>) {
  if (cache.size >= MAX_REMEMBERED_PARSES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(sql, names)
}

function matchKnownTables(named: ReadonlySet<string>, knownTables: Iterable<string>): string[] {
  if (named.size === 0) return []
  const matched: string[] = []
  for (const table of knownTables) {
    if (named.has(table.toLowerCase())) matched.push(table)
  }
  if (matched.length > 1) matched.sort()
  return matched
}

const MAX_REMEMBERED_REVISION_DEPS = 2_048
const resolvedDepsByRevisions = new WeakMap<
  ReadonlyMap<string, number>,
  WeakMap<SqlAstParser, Map<string, string[]>>
>()

export async function astTableDependenciesForRevisions(
  parser: SqlAstParser,
  sql: string,
  revisions: ReadonlyMap<string, number>,
): Promise<string[]> {
  let byParser = resolvedDepsByRevisions.get(revisions)
  let bySql = byParser?.get(parser)
  const cached = bySql?.get(sql)
  if (cached !== undefined) return cached
  const remembered = parsedNamesByParser.get(parser)?.get(sql)
  const deps =
    remembered !== undefined
      ? matchKnownTables(remembered, revisions.keys())
      : await astTableDependencies(parser, sql, revisions.keys())
  if (byParser === undefined) {
    byParser = new WeakMap()
    resolvedDepsByRevisions.set(revisions, byParser)
  }
  if (bySql === undefined) {
    bySql = new Map()
    byParser.set(parser, bySql)
  }
  if (bySql.size < MAX_REMEMBERED_REVISION_DEPS) bySql.set(sql, deps)
  return deps
}

export async function astTableDependenciesFromParsed(
  parser: SqlAstParser,
  sql: string,
  parsed: SqlAstResult,
  knownTables: Iterable<string>,
): Promise<string[]> {
  return matchKnownTables(await astTableNamesFromParsed(parser, sql, parsed), knownTables)
}

export async function astTableDependencies(
  parser: SqlAstParser,
  sql: string,
  knownTables: Iterable<string>,
): Promise<string[]> {
  return matchKnownTables(await astTableNames(parser, sql), knownTables)
}
