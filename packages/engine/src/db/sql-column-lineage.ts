import { tokenTableNames } from './revisions.ts'
import {
  extractTablesFromAst,
  type SqlAstCteMap,
  type SqlAstExpression,
  type SqlAstQueryNode,
  type SqlAstStatement,
  type SqlAstTableRef,
} from './sql-ast.ts'
import {
  applyColumnAliases,
  canonicalTableRef,
  dedupeRefs,
  expandStar,
  isRecord,
  lookupSourcesInRelations,
  lookupTableColumns,
  lower,
  recordFilterRefs,
  resolveColumnRef,
  type ColumnProjection,
  type ColumnRef,
  type QueryColumnLineage,
  type QueryFilterRef,
  type Relation,
  type RelationColumn,
  type Scope,
  type WalkState,
} from './sql-ast-scope.ts'

function relationAlias(alias: string | undefined, fallback: string): string {
  return alias && alias !== '' ? alias : fallback
}

function buildBaseRelation(ref: SqlAstTableRef, scope: Scope, state: WalkState): Relation[] {
  const schema = lower(ref.schema_name)
  const tableName = lower(ref.table_name)
  const alias = relationAlias(ref.alias, ref.table_name ?? '')
  const cte = schema === '' && lower(ref.catalog_name) === '' ? scope.ctes.get(tableName) : undefined
  if (cte) {
    const cteCols = applyColumnAliases(cte, ref.column_name_alias)
    return [
      { alias, tableName, fullName: tableName, warehouseTable: null, columns: cteCols, unknownSchema: false },
    ]
  }

  const fullName = canonicalTableRef(ref)
  if (!fullName) return []
  state.tables.add(fullName)
  const knownCols = lookupTableColumns(state.tableColumns, fullName)
  const baseCols: RelationColumn[] = (knownCols ?? []).map((col) => ({
    name: col,
    sources: [{ table: fullName, column: col }],
  }))
  return [
    {
      alias,
      tableName,
      fullName,
      warehouseTable: fullName,
      columns: applyColumnAliases(baseCols, ref.column_name_alias),
      unknownSchema: knownCols === undefined,
    },
  ]
}

function mergeUsingRelations(
  left: Relation[],
  right: Relation[],
  usingColumns: readonly string[],
): Relation[] {
  if (usingColumns.length === 0) return [...left, ...right]
  const usingSet = new Set(usingColumns.map((col) => col.toLowerCase()))
  const mergedLeft = left.map((rel) => ({
    ...rel,
    columns: rel.columns.map((col) => {
      if (!usingSet.has(col.name.toLowerCase())) return col
      const extra = lookupSourcesInRelations(right, col.name)
      return { name: col.name, sources: dedupeRefs([...col.sources, ...extra]) }
    }),
  }))
  const trimmedRight = right.map((rel) => ({
    ...rel,
    columns: rel.columns.filter((col) => !usingSet.has(col.name.toLowerCase())),
  }))
  return [...mergedLeft, ...trimmedRight]
}

function buildJoinRelation(ref: SqlAstTableRef, scope: Scope, state: WalkState): Relation[] {
  const left = ref.left ? buildFromRelations(ref.left, scope, state) : []
  const rightScope: Scope = { ...scope, relations: [...scope.relations, ...left] }
  const right = ref.right ? buildFromRelations(ref.right, rightScope, state) : []
  const joinScope: Scope = { ...scope, relations: [...left, ...right] }
  if (ref.condition) {
    recordFilterRefs(state, exprSources(ref.condition, joinScope, state), 'join')
  }
  const usingColumns = ref.using_columns ?? []
  for (const col of usingColumns) {
    recordFilterRefs(state, lookupSourcesInRelations(left, col), 'join')
    recordFilterRefs(state, lookupSourcesInRelations(right, col), 'join')
  }
  return mergeUsingRelations(left, right, usingColumns)
}

const SINGLE_COLUMN_TABLE_FUNCTIONS = new Set(['unnest', 'generate_series', 'range'])

function tableFunctionColumns(
  ref: SqlAstTableRef,
  fnName: string,
  alias: string,
  sources: ColumnRef[],
): RelationColumn[] {
  const columnAliases = ref.column_name_alias ?? []
  if (SINGLE_COLUMN_TABLE_FUNCTIONS.has(fnName)) {
    const baseCols: RelationColumn[] = [{ name: alias, sources }]
    if (ref.with_ordinality === 'WITH_ORDINALITY') baseCols.push({ name: 'ordinality', sources: [] })
    return applyColumnAliases(baseCols, columnAliases)
  }
  return columnAliases.map((name) => ({ name, sources }))
}

function buildDynamicTableFunction(ref: SqlAstTableRef, fnName: string, state: WalkState): Relation[] {
  state.partialReasons.add(`Dynamic ${fnName}() query`)
  const extracted = extractTablesFromAst([{ node: { type: 'SELECT_NODE', from_table: ref } }])
  for (const table of extracted.tables) state.tables.add(table)
  for (const text of [...extracted.nestedQueries, ...extracted.dynamicArguments]) {
    for (const table of tokenTableNames(text)) state.tables.add(table)
  }
  return [
    {
      alias: relationAlias(ref.alias, fnName),
      tableName: fnName,
      fullName: fnName,
      warehouseTable: null,
      columns: [],
      unknownSchema: true,
    },
  ]
}

function buildTableFunction(ref: SqlAstTableRef, scope: Scope, state: WalkState): Relation[] {
  const fn = ref.function
  const fnName = lower(fn?.function_name)
  if (fnName === 'query' || fnName === 'query_table') return buildDynamicTableFunction(ref, fnName, state)
  const fnSources = fn ? exprSources(fn, scope, state) : []
  if (fnSources.length > 0) recordFilterRefs(state, fnSources, 'join')
  const alias = relationAlias(ref.alias, fnName)
  const columns = tableFunctionColumns(ref, fnName, alias, fnSources)
  return [
    {
      alias,
      tableName: alias,
      fullName: alias,
      warehouseTable: null,
      columns,
      unknownSchema: columns.length === 0,
    },
  ]
}

function expressionListColumnSources(
  rows: readonly (readonly SqlAstExpression[])[],
  index: number,
  scope: Scope,
  state: WalkState,
): ColumnRef[] {
  const sources: ColumnRef[] = []
  for (const row of rows) {
    const cell = row[index]
    if (cell) sources.push(...exprSources(cell, scope, state))
  }
  return dedupeRefs(sources)
}

function buildExpressionListRelation(ref: SqlAstTableRef, scope: Scope, state: WalkState): Relation[] {
  const rows = (Array.isArray(ref.values) ? ref.values : []).filter(Array.isArray)
  const expectedNames = Array.isArray(ref.expected_names) ? ref.expected_names : []
  const width = rows.reduce((max, row) => Math.max(max, row.length), expectedNames.length)
  const rawCols: RelationColumn[] = Array.from({ length: width }, (_, index) => {
    const expected = expectedNames[index]
    return {
      name: expected && expected !== '' ? expected : `col${index}`,
      sources: expressionListColumnSources(rows, index, scope, state),
    }
  })
  const alias = relationAlias(ref.alias, 'valueslist')
  return [
    {
      alias,
      tableName: alias,
      fullName: alias,
      warehouseTable: null,
      columns: applyColumnAliases(rawCols, ref.column_name_alias),
      unknownSchema: false,
    },
  ]
}

function buildFromRelations(
  ref: SqlAstTableRef | null | undefined,
  scope: Scope,
  state: WalkState,
): Relation[] {
  if (!ref) return []
  switch (ref.type) {
    case 'BASE_TABLE':
      return buildBaseRelation(ref, scope, state)
    case 'JOIN':
      return buildJoinRelation(ref, scope, state)
    case 'SUBQUERY': {
      if (!ref.subquery?.node) return []
      const cols = analyzeQueryNode(ref.subquery.node, scope.ctes, scope, state)
      const aliased = applyColumnAliases(cols, ref.column_name_alias)
      const alias = ref.alias ?? ''
      return [
        {
          alias,
          tableName: alias,
          fullName: alias,
          warehouseTable: null,
          columns: aliased,
          unknownSchema: false,
        },
      ]
    }
    case 'TABLE_FUNCTION':
      return buildTableFunction(ref, scope, state)
    case 'EXPRESSION_LIST':
      return buildExpressionListRelation(ref, scope, state)
    default:
      return []
  }
}

function walkSubqueryExpr(value: Record<string, unknown>, scope: Scope, state: WalkState, out: ColumnRef[]) {
  const sub = value.subquery
  if (!isRecord(sub) || !isRecord(sub.node)) return
  const cols = analyzeQueryNode(sub.node as SqlAstQueryNode, scope.ctes, scope, state)
  const [firstCol] = cols
  if (value.subquery_type === 'SCALAR' && firstCol) {
    out.push(...firstCol.sources)
  } else {
    for (const col of cols) out.push(...col.sources)
  }
  if (value.child) walkExprValue(value.child, scope, state, out)
}

function singleLambdaParamName(node: Record<string, unknown>): string | null {
  if (node.class !== 'COLUMN_REF' || !Array.isArray(node.column_names) || node.column_names.length !== 1) {
    return null
  }
  const name = node.column_names[0]
  return typeof name === 'string' && name !== '' ? name.toLowerCase() : null
}

function lambdaTupleArgs(node: Record<string, unknown>): unknown[] | null {
  if (node.class !== 'FUNCTION' || !Array.isArray(node.arguments)) return null
  const fnName = typeof node.function_name === 'string' ? node.function_name.toLowerCase() : ''
  return fnName === 'row' ? node.arguments : null
}

function collectLambdaParams(lhs: unknown, params: Set<string>) {
  if (!isRecord(lhs)) return
  const single = singleLambdaParamName(lhs)
  if (single !== null) {
    params.add(single)
    return
  }
  for (const arg of lambdaTupleArgs(lhs) ?? []) {
    if (isRecord(arg)) collectLambdaParams(arg.expression, params)
  }
}

function walkLambdaExpr(value: Record<string, unknown>, scope: Scope, state: WalkState, out: ColumnRef[]) {
  const params = new Set(scope.lambdaParams)
  collectLambdaParams(value.lhs, params)
  if (value.expr) walkExprValue(value.expr, { ...scope, lambdaParams: params }, state, out)
}

function walkExprRecord(value: Record<string, unknown>, scope: Scope, state: WalkState, out: ColumnRef[]) {
  if (value.class === 'COLUMN_REF' && Array.isArray(value.column_names)) {
    const names = value.column_names.filter((part): part is string => typeof part === 'string')
    const resolved = resolveColumnRef(names, scope)
    if (resolved.kind === 'unresolved') {
      state.partialReasons.add(`Unresolved column ${names.join('.')}`)
    } else {
      out.push(...resolved.sources)
    }
    return
  }
  if (value.class === 'SUBQUERY') {
    walkSubqueryExpr(value, scope, state, out)
    return
  }
  if (value.class === 'LAMBDA' && value.syntax_type === 'LAMBDA_KEYWORD') {
    walkLambdaExpr(value, scope, state, out)
    return
  }
  for (const child of Object.values(value)) walkExprValue(child, scope, state, out)
}

function walkExprValue(value: unknown, scope: Scope, state: WalkState, out: ColumnRef[]) {
  if (Array.isArray(value)) {
    for (const item of value) walkExprValue(item, scope, state, out)
    return
  }
  if (isRecord(value)) walkExprRecord(value, scope, state, out)
}

function exprSources(expr: SqlAstExpression, scope: Scope, state: WalkState): ColumnRef[] {
  const out: ColumnRef[] = []
  walkExprValue(expr, scope, state, out)
  return dedupeRefs(out)
}

function outputNameOf(expr: SqlAstExpression, index: number): string {
  if (expr.alias && expr.alias !== '') return expr.alias
  const last = expr.class === 'COLUMN_REF' ? expr.column_names?.at(-1) : undefined
  if (last !== undefined) return last
  return `col_${index + 1}`
}

function analyzeCteMap(
  cteMap: SqlAstCteMap | undefined,
  outerCtes: ReadonlyMap<string, RelationColumn[]>,
  outer: Scope | null,
  state: WalkState,
): ReadonlyMap<string, RelationColumn[]> {
  if (!cteMap?.map || cteMap.map.length === 0) return outerCtes
  const ctes = new Map(outerCtes)
  for (const entry of cteMap.map) {
    const cols = analyzeQueryNode(entry.value.query_node, ctes, outer, state)
    const aliased = applyColumnAliases(cols, entry.value.aliases)
    const key = lower(entry.key)
    if (key !== '') ctes.set(key, aliased)
  }
  return ctes
}

function recordOrderModifiers(modifiers: readonly unknown[] | undefined, scope: Scope, state: WalkState) {
  for (const modifier of modifiers ?? []) {
    if (!isRecord(modifier) || modifier.type !== 'ORDER_MODIFIER' || !Array.isArray(modifier.orders)) continue
    for (const order of modifier.orders) {
      if (isRecord(order) && isRecord(order.expression)) {
        recordFilterRefs(state, exprSources(order.expression as SqlAstExpression, scope, state), 'order_by')
      }
    }
  }
}

function recordSelectClauses(node: SqlAstQueryNode, clauseScope: Scope, state: WalkState) {
  if (node.where_clause) {
    recordFilterRefs(state, exprSources(node.where_clause, clauseScope, state), 'where')
  }
  for (const groupExpr of node.group_expressions ?? []) {
    recordFilterRefs(state, exprSources(groupExpr, clauseScope, state), 'group_by')
  }
  if (node.having) {
    recordFilterRefs(state, exprSources(node.having, clauseScope, state), 'having')
  }
  if (node.qualify) {
    recordFilterRefs(state, exprSources(node.qualify, clauseScope, state), 'qualify')
  }
  recordOrderModifiers(node.modifiers, clauseScope, state)
}

function analyzeSelectNode(
  node: SqlAstQueryNode,
  outerCtes: ReadonlyMap<string, RelationColumn[]>,
  outer: Scope | null,
  state: WalkState,
): RelationColumn[] {
  const ctes = analyzeCteMap(node.cte_map, outerCtes, outer, state)
  const baseScope: Scope = {
    relations: [],
    ctes,
    outer,
    selectAliases: new Map(),
    lambdaParams: new Set(),
  }
  const relations = buildFromRelations(node.from_table, baseScope, state)
  const aliases = new Map<string, ColumnRef[]>()
  const selectScope: Scope = {
    relations,
    ctes,
    outer,
    selectAliases: aliases,
    lambdaParams: new Set(),
  }

  const outputs: RelationColumn[] = []
  for (const [index, expr] of (node.select_list ?? []).entries()) {
    const projected =
      expr.class === 'STAR'
        ? expandStar(expr, selectScope, state, (nodeExpr) => exprSources(nodeExpr, selectScope, state))
        : [{ name: outputNameOf(expr, index), sources: exprSources(expr, selectScope, state) }]
    for (const col of projected) {
      outputs.push(col)
      aliases.set(col.name.toLowerCase(), col.sources)
    }
  }

  recordSelectClauses(node, selectScope, state)
  return outputs
}

function mergeByPosition(branches: readonly RelationColumn[][]): RelationColumn[] {
  const first = branches[0] ?? []
  return first.map((col, index) => {
    const merged: ColumnRef[] = []
    for (const branch of branches) {
      const item = branch[index]
      if (item) merged.push(...item.sources)
    }
    return { name: col.name, sources: dedupeRefs(merged) }
  })
}

function mergeByName(branches: readonly RelationColumn[][]): RelationColumn[] {
  const merged = new Map<string, { name: string; sources: ColumnRef[] }>()
  for (const branch of branches) {
    for (const col of branch) {
      const key = col.name.toLowerCase()
      let entry = merged.get(key)
      if (!entry) {
        entry = { name: col.name, sources: [] }
        merged.set(key, entry)
      }
      entry.sources.push(...col.sources)
    }
  }
  return [...merged.values()].map(({ name, sources }) => ({
    name,
    sources: dedupeRefs(sources),
  }))
}

function analyzeSetOpNode(
  node: SqlAstQueryNode,
  outerCtes: ReadonlyMap<string, RelationColumn[]>,
  outer: Scope | null,
  state: WalkState,
): RelationColumn[] {
  const ctes = analyzeCteMap(node.cte_map, outerCtes, outer, state)
  const nodes =
    node.children && node.children.length > 0
      ? node.children
      : [node.left, node.right].filter((item): item is SqlAstQueryNode => item != null)
  const branches = nodes.map((branch) => analyzeQueryNode(branch, ctes, outer, state))
  const outputs = node.setop_type === 'UNION_BY_NAME' ? mergeByName(branches) : mergeByPosition(branches)
  const aliases = new Map(outputs.map((col) => [col.name.toLowerCase(), col.sources]))
  recordOrderModifiers(
    node.modifiers,
    { relations: [], ctes, outer, selectAliases: aliases, lambdaParams: new Set() },
    state,
  )
  return outputs
}

function analyzeRecursiveCteNode(
  node: SqlAstQueryNode,
  outerCtes: ReadonlyMap<string, RelationColumn[]>,
  outer: Scope | null,
  state: WalkState,
): RelationColumn[] {
  const ctes = analyzeCteMap(node.cte_map, outerCtes, outer, state)
  const baseCols = node.left ? analyzeQueryNode(node.left, ctes, outer, state) : []
  const recursiveCtes = new Map(ctes)
  const cteName = lower(node.cte_name)
  if (cteName !== '') recursiveCtes.set(cteName, baseCols)
  const stepCols = node.right ? analyzeQueryNode(node.right, recursiveCtes, outer, state) : []
  return stepCols.length > 0 ? mergeByPosition([baseCols, stepCols]) : baseCols
}

function analyzeQueryNode(
  node: SqlAstQueryNode,
  outerCtes: ReadonlyMap<string, RelationColumn[]>,
  outer: Scope | null,
  state: WalkState,
): RelationColumn[] {
  switch (node.type) {
    case 'SELECT_NODE':
      return analyzeSelectNode(node, outerCtes, outer, state)
    case 'SET_OPERATION_NODE':
      return analyzeSetOpNode(node, outerCtes, outer, state)
    case 'RECURSIVE_CTE_NODE':
      return analyzeRecursiveCteNode(node, outerCtes, outer, state)
    default:
      state.partialReasons.add(`Unsupported query node ${node.type}`)
      return []
  }
}

export function extractColumnLineage(
  statements: readonly SqlAstStatement[],
  tableColumns: ReadonlyMap<string, readonly string[]>,
): QueryColumnLineage {
  const state: WalkState = {
    tableColumns,
    tables: new Set(),
    filters: new Map(),
    partialReasons: new Set(),
  }
  const statement = statements[0]
  const rawOutputs = statement ? analyzeQueryNode(statement.node, new Map(), null, state) : []
  const outputs: ColumnProjection[] = rawOutputs.map((col) => ({
    column: col.name,
    sources: dedupeRefs(col.sources),
  }))
  const filters: QueryFilterRef[] = [...state.filters.values()]
    .map(({ ref, clauses }) => ({
      table: ref.table,
      column: ref.column,
      clauses: [...clauses].sort(),
    }))
    .sort((a, b) => (a.table === b.table ? a.column.localeCompare(b.column) : a.table.localeCompare(b.table)))

  return {
    outputs,
    filters,
    tables: [...state.tables].sort(),
    partial: state.partialReasons.size > 0,
    partialReasons: [...state.partialReasons].sort(),
  }
}
