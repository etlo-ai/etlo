import type { SqlAstExpression, SqlAstQueryNode, SqlAstStatement } from '../../db/sql-ast.ts'
import {
  isRecord,
  lookupCatalogTable,
  referencedCatalogTables,
  type CatalogIndex,
  type CatalogTableInfo,
  type ColumnSemanticType,
} from './ast.ts'
import { aggCallsOf, isJsonExtractExpr, modelAstOf, type AstMap } from './etlo-rules.ts'
import type { LintColumnLineage, LintModelNode, LintProjectGraph } from './graph.ts'
import type { SqlLintWarning } from './rules.ts'

function addTimeFilters(
  lineage: LintColumnLineage,
  subject: string,
  timeCols: ReadonlyMap<string, string>,
  counts: Map<string, number>,
) {
  const seen = new Set<string>()
  for (const f of lineage.filters) {
    if (f.table.toLowerCase() !== subject || !f.clauses.some((c) => c === 'where' || c === 'join')) continue
    const col = f.column.toLowerCase()
    if (!timeCols.has(col) || seen.has(col)) continue
    seen.add(col)
    counts.set(col, (counts.get(col) ?? 0) + 1)
  }
}

function dominantFilter(
  counts: ReadonlyMap<string, number>,
  timeCols: ReadonlyMap<string, string>,
  clustered: string,
) {
  let total = 0
  let col: string | null = null
  let count = 0
  for (const [k, n] of counts) {
    total += n
    if (k !== clustered && n > count) {
      col = timeCols.get(k) ?? k
      count = n
    }
  }
  const cur = counts.get(clustered) ?? 0
  return col === null || count < 2 || count <= cur || count / total < 0.7 ? null : { col, count, total, cur }
}

export function checkClusteringFilterMismatch(input: {
  modelName: string
  builtRows: number
  outputColumns: ReadonlyMap<string, ColumnSemanticType>
  clusteredColumn: string | null
  graph: LintProjectGraph
  where: string
}): SqlLintWarning[] {
  if (input.builtRows < 122_880 || !input.clusteredColumn) return []
  const subject = `models.${input.modelName}`.toLowerCase()
  const timeCols = new Map<string, string>()
  for (const [col, kind] of input.outputColumns) if (kind !== 'OTHER') timeCols.set(col.toLowerCase(), col)
  const counts = new Map<string, number>()
  for (const w of input.graph.widgets) addTimeFilters(w.lineage, subject, timeCols, counts)
  for (const m of input.graph.metrics) addTimeFilters(m.lineage, subject, timeCols, counts)
  for (const m of input.graph.models.values()) {
    if (m.table.toLowerCase() !== subject) addTimeFilters(m.lineage, subject, timeCols, counts)
  }
  const hit = dominantFilter(counts, timeCols, input.clusteredColumn.toLowerCase())
  if (hit === null) return []
  return [
    {
      code: 'clustering-filter-mismatch',
      where: input.where,
      message: `models.${input.modelName} (${input.builtRows} rows) is clustered on "${input.clusteredColumn}" (${hit.cur}/${hit.total} filters), while ${hit.count}/${hit.total} filter "${hit.col}".`,
      fix: `Add ORDER BY ${hit.col} to models.${input.modelName} or set partitionBy: "${hit.col}" for row-group pruning.`,
    },
  ]
}

function recordNode(v: Record<string, unknown>, acc: { joins: number; jsons: number; win: boolean }) {
  if (v.type === 'JOIN') acc.joins++
  if (v.class === 'WINDOW') acc.win = true
  if (
    v.type === 'DISTINCT_MODIFIER' &&
    Array.isArray(v.distinct_on_targets) &&
    v.distinct_on_targets.length > 0
  ) {
    acc.win = true
  }
  if (typeof v.class === 'string' && typeof v.type === 'string' && isJsonExtractExpr(v as SqlAstExpression)) {
    acc.jsons++
  }
}

function scanAst(value: unknown, acc: { joins: number; jsons: number; win: boolean }) {
  if (Array.isArray(value)) {
    for (const item of value) scanAst(item, acc)
  } else if (isRecord(value)) {
    recordNode(value, acc)
    for (const child of Object.values(value)) scanAst(child, acc)
  }
}

function transformStats(statements: readonly SqlAstStatement[]) {
  const acc = { joins: 0, jsons: 0, win: false }
  scanAst(statements, acc)
  return {
    cleaning: acc.joins >= 1 || acc.jsons >= 1 || acc.win,
    expensive: acc.win || acc.joins >= 2 || acc.jsons >= 3,
  }
}

function sharedPeers(
  rawTable: string,
  graph: LintProjectGraph,
  modelAsts: AstMap,
  currentExpensive: boolean,
) {
  const cleaning: string[] = []
  const expensive: string[] = []
  for (const model of graph.models.values()) {
    if (!model.lineage.tables.some((t) => t.toLowerCase() === rawTable)) continue
    const ast = modelAstOf(modelAsts, model)
    if (!ast) continue
    const stats = transformStats(ast)
    if (stats.cleaning) cleaning.push(model.table)
    if (stats.expensive) expensive.push(model.table)
  }
  if (cleaning.length >= 4) return cleaning.sort()
  return currentExpensive && expensive.length >= 3 ? expensive.sort() : null
}

export function checkSharedStagingCandidate(input: {
  modelName: string
  graph: LintProjectGraph
  modelAsts: AstMap
  catalog: CatalogIndex
  where: string
}): SqlLintWarning[] {
  const current = input.graph.models.get(`models.${input.modelName}`.toLowerCase())
  const currentAst = current ? modelAstOf(input.modelAsts, current) : undefined
  if (!current || !currentAst) return []
  const stats = transformStats(currentAst)
  if (!stats.cleaning) return []
  const rawTables = current.lineage.tables.filter((t) => !t.toLowerCase().startsWith('models.'))
  for (const raw of rawTables) {
    const info = lookupCatalogTable(input.catalog, raw)
    if (!info || info.rows === null || info.rows < 100_000) continue
    const peers = sharedPeers(info.table, input.graph, input.modelAsts, stats.expensive)
    if (peers === null) continue
    return [
      {
        code: 'shared-staging-candidate',
        where: input.where,
        message: `${peers.length} models (${peers.join(', ')}) repeat joins, JSON, or dedup over ${info.displayName} (${info.rows} rows).`,
        fix: `Extract a shared model over ${info.displayName} under models/ and point these models at it.`,
      },
    ]
  }
  return []
}

const BASE_MODEL_MIN_RAW_ROWS = 10_000
const BASE_MODEL_MIN_ROW_RATIO = 0.2

function hasLimitModifier(node: SqlAstQueryNode): boolean {
  return (node.modifiers ?? []).some((mod) => isRecord(mod) && mod.type === 'LIMIT_MODIFIER')
}

function isGroupedSelectNode(root: SqlAstQueryNode): boolean {
  const grouped = Array.isArray(root.group_expressions) && root.group_expressions.length > 0
  return grouped || root.aggregate_handling === 'FORCE_AGGREGATES'
}

function isNonGroupedBaseAst(ast: readonly SqlAstStatement[] | undefined): boolean {
  if (!ast) return true
  const root = ast[0]?.node
  if (!root || root.type !== 'SELECT_NODE') return false
  if (isGroupedSelectNode(root)) return false
  return aggCallsOf(root.select_list).length === 0 && !hasLimitModifier(root)
}

function hasGroupingLineage(model: LintModelNode): boolean {
  return model.lineage.filters.some((f) => f.clauses.includes('group_by') || f.clauses.includes('having'))
}

function readsOnlyRawTable(model: LintModelNode, rawTable: string): boolean {
  return model.lineage.tables.length === 1 && model.lineage.tables[0]?.toLowerCase() === rawTable
}

function isExcludedModel(model: LintModelNode, rawTable: string, excludeLower: string | undefined): boolean {
  if (model.lineage.partial || model.table.toLowerCase() === rawTable) return true
  return excludeLower !== undefined && model.name.toLowerCase() === excludeLower
}

function baseModelRowCount(model: LintModelNode, rawRows: number, catalog: CatalogIndex): number | null {
  const info = lookupCatalogTable(catalog, model.table)
  if (info === null || info.rows === null) return -1
  return info.rows < rawRows * BASE_MODEL_MIN_ROW_RATIO ? null : info.rows
}

function isBaseModelOverRaw(
  model: LintModelNode,
  raw: CatalogTableInfo,
  catalog: CatalogIndex,
  modelAsts: AstMap,
  excludeLower: string | undefined,
): number | null {
  if (isExcludedModel(model, raw.table, excludeLower)) return null
  if (!readsOnlyRawTable(model, raw.table) || hasGroupingLineage(model)) return null
  if (!isNonGroupedBaseAst(modelAstOf(modelAsts, model))) return null
  return baseModelRowCount(model, raw.rows ?? 0, catalog)
}

function bestBaseModelForRaw(
  raw: CatalogTableInfo,
  graph: LintProjectGraph,
  catalog: CatalogIndex,
  modelAsts: AstMap,
  excludeLower: string | undefined,
): { model: LintModelNode; rows: number } | null {
  let best: { model: LintModelNode; rows: number } | null = null
  for (const model of graph.models.values()) {
    const rows = isBaseModelOverRaw(model, raw, catalog, modelAsts, excludeLower)
    if (rows === null) continue
    if (
      best === null ||
      rows > best.rows ||
      (rows === best.rows && model.name.localeCompare(best.model.name) < 0)
    ) {
      best = { model, rows }
    }
  }
  return best
}

export function checkUseExistingBaseModel(input: {
  statements: readonly SqlAstStatement[]
  catalog: CatalogIndex
  graph: LintProjectGraph
  modelAsts: AstMap
  where: string
  excludeModel?: string
}): SqlLintWarning[] {
  const excludeLower = input.excludeModel?.toLowerCase()
  const rawTables = referencedCatalogTables(input.statements, input.catalog)
    .filter((t) => !t.table.startsWith('models.') && t.rows !== null && t.rows >= BASE_MODEL_MIN_RAW_ROWS)
    .sort((a, b) => (b.rows ?? 0) - (a.rows ?? 0) || a.table.localeCompare(b.table))
  for (const raw of rawTables) {
    const best = bestBaseModelForRaw(raw, input.graph, input.catalog, input.modelAsts, excludeLower)
    if (best === null) continue
    return [
      {
        code: 'use-existing-base-model',
        where: input.where,
        message: `Query reads raw ${raw.displayName} (${raw.rows} rows) directly even though cleaned base model ${best.model.table} already wraps it.`,
        fix: `Read ${best.model.table} instead of re-deriving directly from raw ${raw.displayName}.`,
      },
    ]
  }
  return []
}
