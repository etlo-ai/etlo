import type { SqlAstExpression, SqlAstQueryNode, SqlAstStatement } from '../../db/sql-ast.ts'
import {
  collectSelectContexts,
  lookupCatalogTable,
  lowerText,
  positionalArgs,
  referencedCatalogTables,
  walkAstExpressions,
  type CatalogIndex,
  type CatalogTableInfo,
  type RelationScope,
  type SelectNodeContext,
} from './ast.ts'
import {
  addGrain,
  additiveKind,
  aggCallsOf,
  colRefsOf,
  groupDimsOf,
  modelAstOf,
  nonAdditiveLabel,
  selectOutputName,
  truncGrainOf,
  type AdditiveFn,
  type AstMap,
} from './etlo-rules.ts'
import type {
  LintColumnLineage as Lineage,
  LintModelNode as Model,
  LintProjectGraph as Graph,
} from './graph.ts'
import type { SqlLintWarning } from './rules.ts'

const TIME_PREF = ['created_at', 'updated_at', 'date']
const ROLLUP_MIN_MAX_WIDGET_MS = 200
const ROLLUP_MIN_TOTAL_WIDGET_MS = 1_000

type Measure = { fn: AdditiveFn; cols: ReadonlySet<string>; isStarCount: boolean }
type Shape = {
  dims: Set<string>
  grains: Map<string, number>
  measures: Measure[]
  filtersDeletedOnly?: boolean
}
type BadCol = { table: string; col: string; agg: string }
type BadColMap = ReadonlyMap<RelationScope, ReadonlyMap<string, BadCol>>

function isNonNullConstant(expr: SqlAstExpression): boolean {
  if (expr.class !== 'CONSTANT') return false
  if (expr.literal) return !expr.literal.kind.toUpperCase().includes('NULL')
  const val = expr.value as { is_null?: boolean } | undefined
  return val !== undefined && val.is_null !== true
}

function isStarCountCall(call: SqlAstExpression, fn: AdditiveFn): boolean {
  if (fn !== 'count') return false
  if (lowerText(call.function_name) === 'count_star') return true
  const args = positionalArgs(call)
  if (args.length === 0) return true
  const first = args[0]
  return first !== undefined && (first.class === 'STAR' || isNonNullConstant(first))
}

function queryNeeds(node: SqlAstQueryNode, hasDeletedColumn: boolean): Shape | null {
  const aggs = aggCallsOf([node.select_list, node.having])
  if (aggs.length === 0) return null
  const measures: Measure[] = []
  for (const call of aggs) {
    if (call.filter != null) return null
    const fn = additiveKind(call)
    if (fn === null) return null
    measures.push({ fn, cols: colRefsOf(positionalArgs(call)), isStarCount: isStarCountCall(call, fn) })
  }
  const { dims, grouped, grains } = groupDimsOf(node)
  const filtersDeletedOnly = hasDeletedColumn && dims.has('_deleted') && !grouped.has('_deleted')
  return { dims, grains, measures, filtersDeletedOnly }
}

function srcColsOf(model: Model, expr: SqlAstExpression, srcTable: string) {
  const name = selectOutputName(expr)
  const out = name === null ? undefined : model.lineage.outputs.find((o) => o.column.toLowerCase() === name)
  const cols = new Set<string>()
  for (const s of out?.sources ?? []) {
    if (s.table.toLowerCase() === srcTable) cols.add(s.column.toLowerCase())
  }
  return cols
}

function rollupShape(model: Model, node: SqlAstQueryNode, srcTable: string): Shape {
  const dims = new Set<string>()
  const grains = new Map<string, number>()
  const measures: Measure[] = []
  for (const expr of node.select_list ?? []) {
    const cols = srcColsOf(model, expr, srcTable)
    const aggs = aggCallsOf(expr)
    if (aggs.length === 0) {
      const grain = truncGrainOf(expr)
      for (const col of cols) {
        dims.add(col)
        addGrain(grains, col, grain)
      }
      continue
    }
    for (const agg of aggs) {
      if (agg.filter != null) continue
      const fn = additiveKind(agg)
      if (fn !== null) measures.push({ fn, cols, isStarCount: isStarCountCall(agg, fn) })
    }
  }
  return { dims, grains, measures }
}

function measureMatches(avail: Measure, need: Measure) {
  if (avail.fn !== need.fn) return false
  if (need.fn === 'count') {
    if (need.isStarCount) return avail.isStarCount
    return !avail.isStarCount && need.cols.size > 0 && [...need.cols].every((col) => avail.cols.has(col))
  }
  return need.cols.size > 0 && [...need.cols].every((col) => avail.cols.has(col))
}

function covers(cov: Shape, needs: Shape) {
  for (const dim of needs.dims) {
    if (!cov.dims.has(dim)) return false
    const rg = cov.grains.get(dim)
    const qg = needs.grains.get(dim)
    if (rg !== undefined && qg !== undefined && rg > qg) return false
  }
  return needs.measures.every((n) => cov.measures.some((a) => measureMatches(a, n)))
}

function groupedRoot(ast: readonly SqlAstStatement[] | undefined) {
  const root = ast?.[0]?.node
  if (!root || root.type !== 'SELECT_NODE') return null
  return (root.group_expressions?.length ?? 0) > 0 || root.aggregate_handling === 'FORCE_AGGREGATES'
    ? root
    : null
}

function isRollupModel(model: Model, srcTable: string, exclude: string | undefined) {
  if (model.lineage.partial || model.table.toLowerCase() === srcTable) return false
  if (exclude !== undefined && model.name.toLowerCase() === exclude) return false
  return model.lineage.tables.length === 1 && model.lineage.tables[0]?.toLowerCase() === srcTable
}

function modelFiltersDeleted(model: Model, root: SqlAstQueryNode, srcTable: string) {
  return (
    colRefsOf(root.where_clause).has('_deleted') ||
    model.lineage.filters.some(
      (f) =>
        f.table.toLowerCase() === srcTable &&
        f.column.toLowerCase() === '_deleted' &&
        f.clauses.includes('where'),
    )
  )
}

function effectiveNeedsForModel(needs: Shape, model: Model, root: SqlAstQueryNode, srcTable: string): Shape {
  if (!needs.filtersDeletedOnly || !modelFiltersDeleted(model, root, srcTable)) return needs
  const dims = new Set(needs.dims)
  dims.delete('_deleted')
  return { ...needs, dims }
}

function matchingRollupRows(
  model: Model,
  input: { catalog: CatalogIndex; modelAsts: AstMap; excludeModel?: string },
  src: CatalogTableInfo,
  needs: Shape,
) {
  if (!isRollupModel(model, src.table, input.excludeModel?.toLowerCase())) return null
  const info = lookupCatalogTable(input.catalog, model.table)
  if (!info || info.rows === null || info.rows >= (src.rows ?? 0) * 0.2) return null
  const root = groupedRoot(modelAstOf(input.modelAsts, model))
  if (!root) return null
  const req = effectiveNeedsForModel(needs, model, root, src.table)
  return covers(rollupShape(model, root, src.table), req) ? info.rows : null
}

function singleLargeSource(statements: readonly SqlAstStatement[], catalog: CatalogIndex) {
  const [stmt] = statements
  if (statements.length !== 1 || !stmt) return null
  const { node } = stmt
  if (node.type !== 'SELECT_NODE' || node.from_table?.type !== 'BASE_TABLE') return null
  const tables = referencedCatalogTables(statements, catalog)
  const src = tables.length === 1 ? tables[0] : undefined
  return src && src.rows !== null && src.rows >= 50_000 ? { root: node, src } : null
}

function bestRollup(
  input: { graph: Graph; catalog: CatalogIndex; modelAsts: AstMap; excludeModel?: string },
  src: CatalogTableInfo,
  needs: Shape,
) {
  let best: { model: Model; rows: number } | null = null
  for (const model of input.graph.models.values()) {
    const rows = matchingRollupRows(model, input, src, needs)
    if (rows !== null && (best === null || rows < best.rows)) best = { model, rows }
  }
  return best
}

export function checkUseExistingRollup(input: {
  statements: readonly SqlAstStatement[]
  catalog: CatalogIndex
  graph: Graph
  modelAsts: AstMap
  where: string
  excludeModel?: string
}): SqlLintWarning[] {
  const hit = singleLargeSource(input.statements, input.catalog)
  const needs = hit ? queryNeeds(hit.root, hit.src.hasDeletedColumn) : null
  const best = hit && needs ? bestRollup(input, hit.src, needs) : null
  if (!hit || !best) return []
  return [
    {
      code: 'use-existing-rollup',
      where: input.where,
      message: `Query aggregates ${hit.src.displayName} (${hit.src.rows} rows) already in ${best.model.table} (${best.rows} rows).`,
      fix: `Query ${best.model.table} instead of ${hit.src.displayName} and re-aggregate its rollup columns.`,
    },
  ]
}

function evalAstReader(ast: readonly SqlAstStatement[]) {
  const root = ast[0]?.node
  if (!root || root.type !== 'SELECT_NODE') return null
  const aggs = aggCallsOf([root.select_list, root.having])
  if (!root.group_expressions?.length && aggs.length === 0) return null
  if (aggs.some((a) => nonAdditiveLabel(a) !== null && lowerText(a.function_name) !== 'avg')) return null
  return groupDimsOf(root).dims
}

function isRowList(lineage: Lineage) {
  if (lineage.filters.some((f) => f.clauses.includes('group_by') || f.clauses.includes('having'))) {
    return false
  }
  return lineage.outputs.length >= 4 || lineage.outputs.some((o) => o.column.toLowerCase() === 'id')
}

function evalLineageReader(lineage: Lineage, info: CatalogTableInfo, isMetric: boolean) {
  if (!isMetric && isRowList(lineage)) return null
  const dims = new Set<string>()
  for (const f of lineage.filters) {
    if (f.table.toLowerCase() === info.table) dims.add(f.column.toLowerCase())
  }
  return dims
}

function pickPartCol(dims: ReadonlySet<string>, info: CatalogTableInfo) {
  const dates = [...dims].filter((c) => info.columnTypes.get(c) === 'DATE')
  if (dates.length > 0) return TIME_PREF.find((c) => dates.includes(c)) ?? dates.sort()[0] ?? null
  const timestamps = [...dims].filter((c) => info.columnTypes.get(c) === 'TIMESTAMP')
  return timestamps.length === 0
    ? null
    : (TIME_PREF.find((c) => timestamps.includes(c)) ?? timestamps.sort()[0] ?? null)
}

function formatRollupGrouping(dims: ReadonlySet<string>, partCol: string, info: CatalogTableInfo) {
  const sorted = [...dims].sort()
  const groupExprs = sorted.map((col) =>
    info.columnTypes.get(col) === 'TIMESTAMP' ? `local_time(${col})::DATE` : col,
  )
  const partTarget = info.columnTypes.get(partCol) === 'TIMESTAMP' ? 'day' : partCol
  return { dimList: sorted.join(', '), groupList: groupExprs.join(', '), partTarget }
}

function isFastEnoughWithoutRollup(
  matchedWidgetKeys: readonly string[],
  widgetDurationsMs: ReadonlyMap<string, number> | undefined,
): boolean {
  if (!widgetDurationsMs || widgetDurationsMs.size === 0) return false
  const measured: number[] = []
  for (const key of matchedWidgetKeys) {
    const ms = widgetDurationsMs.get(key)
    if (ms !== undefined) measured.push(ms)
  }
  if (measured.length === 0) return false
  const maxMs = Math.max(...measured)
  const totalMs = measured.reduce((sum, ms) => sum + ms, 0)
  return maxMs < ROLLUP_MIN_MAX_WIDGET_MS && totalMs < ROLLUP_MIN_TOTAL_WIDGET_MS
}

function lookupAst(asts: AstMap | undefined, keys: readonly string[]) {
  if (!asts) return undefined
  for (const k of keys) {
    const hit = asts.get(k)
    if (hit) return hit
  }
  return undefined
}

function evalReader(
  lineage: Lineage,
  info: CatalogTableInfo,
  ast: readonly SqlAstStatement[] | undefined,
  isMetric: boolean,
  dims: Set<string>,
) {
  if (lineage.partial || !lineage.tables.some((t) => t.toLowerCase() === info.table)) return false
  const found = ast ? evalAstReader(ast) : evalLineageReader(lineage, info, isMetric)
  if (found === null) return false
  for (const col of found) if (info.columnTypes.has(col)) dims.add(col)
  return true
}

function candidateForTable(
  info: CatalogTableInfo,
  input: {
    graph: Graph
    readerAsts?: AstMap
    widgetDurationsMs?: ReadonlyMap<string, number>
    where: string
  },
): SqlLintWarning | null {
  let count = 0
  const dims = new Set<string>()
  const matchedWidgetKeys: string[] = []
  for (const w of input.graph.widgets) {
    const ast = lookupAst(input.readerAsts, [
      `widget:${w.dashboardId}:${w.widgetId}`,
      `widget:${w.widgetId}`,
      w.widgetId,
    ])
    if (evalReader(w.lineage, info, ast, false, dims)) {
      count++
      matchedWidgetKeys.push(`${w.dashboardId}:${w.widgetId}`)
    }
  }
  for (const m of input.graph.metrics) {
    const ast = lookupAst(input.readerAsts, [`metric:${m.id}`, m.id])
    if (evalReader(m.lineage, info, ast, true, dims)) count++
  }
  const partCol = count >= 3 && dims.size >= 1 && dims.size <= 8 ? pickPartCol(dims, info) : null
  if (partCol === null || isFastEnoughWithoutRollup(matchedWidgetKeys, input.widgetDurationsMs)) return null
  const { dimList, groupList, partTarget } = formatRollupGrouping(dims, partCol, info)
  return {
    code: 'rollup-candidate',
    where: input.where,
    message: `${count} readers aggregate ${info.displayName} (${info.rows} rows) over ${dims.size} shared dims (${dimList}).`,
    fix: `Create a daily rollup over ${info.displayName} grouped by (${groupList}) with partitionBy: "${partTarget}".`,
  }
}

export function checkRollupCandidate(input: {
  graph: Graph
  catalog: CatalogIndex
  subjectTable?: string
  readerAsts?: AstMap
  widgetDurationsMs?: ReadonlyMap<string, number>
  where: string
}): SqlLintWarning[] {
  const tables =
    input.subjectTable !== undefined
      ? [lookupCatalogTable(input.catalog, input.subjectTable)].filter(
          (x): x is CatalogTableInfo => x !== null,
        )
      : [...input.catalog.byFullName.values()].sort((a, b) => a.table.localeCompare(b.table))
  const out: SqlLintWarning[] = []
  for (const info of tables) {
    if (info.rows === null || info.rows < 100_000) continue
    const w = candidateForTable(info, input)
    if (w !== null) out.push(w)
  }
  return out
}

function scanSelectBadCols(node: SqlAstQueryNode, table: string, out: Map<string, BadCol>) {
  const list = node.select_list ?? []
  if (!node.group_expressions?.length && aggCallsOf(list).length === 0) return
  for (const expr of list) {
    const col = selectOutputName(expr)
    if (col === null) continue
    const agg = aggCallsOf(expr)
      .map(nonAdditiveLabel)
      .find((x): x is string => x !== null)
    if (agg !== undefined) out.set(col, { table, col, agg })
  }
}

function scanNonAdditive(node: SqlAstQueryNode | null | undefined, table: string, out: Map<string, BadCol>) {
  if (!node) return
  if (node.type === 'SELECT_NODE') {
    scanSelectBadCols(node, table, out)
    return
  }
  for (const b of [node.left, node.right, ...(node.children ?? [])]) scanNonAdditive(b, table, out)
}

function badColsByRel(ctx: SelectNodeContext, graph: Graph, modelAsts: AstMap) {
  const map = new Map<RelationScope, Map<string, BadCol>>()
  for (const rel of ctx.relations) {
    const model = graph.models.get(rel.fullName.toLowerCase())
    const ast = model ? modelAstOf(modelAsts, model) : undefined
    if (!model || !ast) continue
    const cols = new Map<string, BadCol>()
    for (const stmt of ast) scanNonAdditive(stmt.node, model.table, cols)
    if (cols.size > 0) map.set(rel, cols)
  }
  return map
}

function matchBadCol(names: readonly string[], byRel: BadColMap) {
  const col = names.at(-1)?.toLowerCase()
  const qual = names.length >= 2 ? names.at(-2)?.toLowerCase() : undefined
  if (col === undefined) return null
  for (const [rel, cols] of byRel) {
    if (qual !== undefined && rel.alias !== qual && rel.tableName !== qual) continue
    const found = cols.get(col)
    if (found) return found
  }
  return null
}

function findReaggHit(ctx: SelectNodeContext, byRel: BadColMap) {
  for (const agg of aggCallsOf([ctx.node.select_list, ctx.node.having])) {
    const box: { hit: BadCol | null } = { hit: null }
    walkAstExpressions(positionalArgs(agg), (expr) => {
      if (box.hit === null && expr.class === 'COLUMN_REF' && expr.column_names) {
        box.hit = matchBadCol(expr.column_names, byRel)
      }
    })
    if (box.hit !== null) {
      return { outerFn: lowerText(agg.function_name).toUpperCase(), upstream: box.hit }
    }
  }
  return null
}

export function checkNonAdditiveRollupReagg(input: {
  statements: readonly SqlAstStatement[]
  catalog: CatalogIndex
  graph: Graph
  modelAsts: AstMap
  where: string
}): SqlLintWarning[] {
  for (const ctx of collectSelectContexts(input.statements, input.catalog)) {
    const byRel = badColsByRel(ctx, input.graph, input.modelAsts)
    const hit = byRel.size > 0 ? findReaggHit(ctx, byRel) : null
    if (hit === null) continue
    return [
      {
        code: 'non-additive-rollup-reagg',
        where: input.where,
        message: `${hit.outerFn}(${hit.upstream.col}) re-aggregates non-additive ${hit.upstream.agg} column "${hit.upstream.col}" from ${hit.upstream.table}, corrupting results.`,
        fix: `Store SUM and COUNT in ${hit.upstream.table} (e.g. SUM(revenue) / SUM(orders)) or compute ${hit.upstream.agg} on the unaggregated table.`,
      },
    ]
  }
  return []
}

export function checkLowCompressionRollup(input: {
  statements: readonly SqlAstStatement[]
  catalog: CatalogIndex
  builtRows: number
  where: string
}): SqlLintWarning[] {
  if (groupedRoot(input.statements) === null) return []
  const largest = referencedCatalogTables(input.statements, input.catalog)
    .filter((t) => t.rows !== null && t.rows >= 10_000)
    .sort((a, b) => (b.rows ?? 0) - (a.rows ?? 0))[0]
  if (!largest || largest.rows === null || input.builtRows <= largest.rows * 0.5) return []
  const pct = Math.round((input.builtRows / largest.rows) * 100)
  return [
    {
      code: 'low-compression-rollup',
      where: input.where,
      message: `Grouped model produced ${input.builtRows} rows from ${largest.displayName} (${largest.rows} rows, ${pct}% of input).`,
      fix: 'Group by a DATE bucket (e.g. local_time(ts)::DATE) and drop raw TIMESTAMP or high-cardinality IDs from GROUP BY.',
    },
  ]
}
