import { liveValuesIn } from '@etlo/live-value'
import { z } from 'zod'
import { compileWidgetForAnalysis } from '../dashboards/compile/index.ts'
import { isText, queryBlocks } from '../dashboards/layout.ts'
import { ident, wrapSqlExpr } from '../db/sql.ts'
import { astTableDependenciesFromParsed, type SqlAstResult } from '../db/sql-ast.ts'
import type { Warehouse, WarehouseTable } from '../db/warehouse.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import {
  isDerivedMetric,
  type DerivedMetricDef,
  type MetricDef,
  type SingleModelMetricDef,
} from '../shared/metrics.ts'
import { isMetricWidget, widgetMetricIds, type DashboardDef, type ModelDef } from '../shared/types.ts'
import { extractColumnExpression } from './column-expression.ts'
import { extractColumnLineage } from '../db/sql-column-lineage.ts'
import { queryDownstreamColumn, queryDownstreamTable } from './lineage-downstream.ts'
import {
  canonicalColumnOf,
  colKey,
  maskPartialNodes,
  mergeClauses,
  queryUpstream,
  tableKindOf,
  type LiveValueEdge,
  type MetricNode,
  type ModelNode,
  type WidgetNode,
  type WorkspaceGraph,
} from './lineage-upstream.ts'
import type {
  ColumnRef,
  DownstreamMetric,
  LineageResult,
  PartialLineageNode,
  QueryColumnLineage,
  QueryFilterRef,
} from './types.ts'

export const lineageInputSchema = z.object({ column: z.string().min(1).optional() })

export interface WorkspaceDefinitions {
  models: readonly ModelDef[]
  dashboards: readonly DashboardDef[]
  metrics?: readonly MetricDef[]
}

interface Analysis {
  db: Warehouse
  tableColumns: Map<string, string[]>
  knownTables: readonly string[]
  parsedSql: ReadonlyMap<string, SqlAstResult>
  threw: boolean
}

async function parseDistinctSqls(db: Warehouse, sqls: readonly string[]): Promise<Map<string, SqlAstResult>> {
  const distinct = [...new Set(sqls)]
  const entries = await Promise.all(distinct.map(async (sql) => [sql, await db.parseSqlAst(sql)] as const))
  return new Map(entries)
}

async function parsedOf(analysis: Analysis, sql: string): Promise<SqlAstResult> {
  return analysis.parsedSql.get(sql) ?? (await analysis.db.parseSqlAst(sql))
}

async function analyzeSql(analysis: Analysis, sql: string): Promise<QueryColumnLineage> {
  const { db, tableColumns, knownTables } = analysis
  const parsed = await parsedOf(analysis, sql)
  if (parsed.kind === 'error') {
    if (parsed.errorType === 'exception') analysis.threw = true
    const tables = await astTableDependenciesFromParsed(db, sql, parsed, knownTables)
    return {
      outputs: [],
      filters: [],
      tables,
      partial: true,
      partialReasons: ['SQL failed to parse'],
    }
  }

  const lineage = extractColumnLineage(parsed.statements, tableColumns)
  if (!lineage.partial) return lineage

  const fallbackTables = await astTableDependenciesFromParsed(db, sql, parsed, knownTables)
  const mergedTables = [...new Set([...lineage.tables, ...fallbackTables])].sort()
  return { ...lineage, tables: mergedTables }
}

function collectDashboardLiveValues(dashboard: DashboardDef): LiveValueEdge[] {
  const widgets = new Map(queryBlocks(dashboard).map((widget) => [widget.id, widget]))
  const edges: LiveValueEdge[] = []
  for (const block of dashboard.blocks.filter(isText)) {
    for (const { source, reference } of liveValuesIn(block.markdown)) {
      if (reference.kind === 'filter' || reference.kind === 'malformed') continue
      const widget = widgets.get(reference.widget)
      if (!widget) continue
      edges.push({
        dashboardId: dashboard.id,
        dashboardTitle: dashboard.title,
        blockId: block.id,
        widgetId: widget.id,
        widgetTitle: widget.title,
        kind: reference.kind,
        column: reference.kind === 'column' ? reference.column : null,
        liveValue: source,
      })
    }
  }
  return edges
}

interface CompiledWidget {
  dashboardId: string
  dashboardTitle: string
  widgetId: string
  widgetTitle: string
  sql: string
  metricIds: string[]
}

function compileDashboardWidgets(dashboards: readonly DashboardDef[]): CompiledWidget[] {
  const widgets: CompiledWidget[] = []
  for (const dashboard of dashboards) {
    for (const widget of queryBlocks(dashboard)) {
      const metricIds = widgetMetricIds(widget)
      widgets.push({
        dashboardId: dashboard.id,
        dashboardTitle: dashboard.title,
        widgetId: widget.id,
        widgetTitle: widget.title,
        sql: isMetricWidget(widget) ? '' : compileWidgetForAnalysis(widget, dashboard.filters),
        metricIds,
      })
    }
  }
  return widgets
}

function metricWidgetLineage(
  metricIds: readonly string[],
  metricsById: ReadonlyMap<string, MetricNode>,
): QueryColumnLineage {
  const legLineages: QueryColumnLineage[] = []
  const extraReasons: string[] = []
  const outputs: QueryColumnLineage['outputs'] = []
  const isSingle = metricIds.length === 1
  for (const metricId of metricIds) {
    const node = metricsById.get(metricId)
    if (!node) {
      extraReasons.push(`Missing metric "${metricId}"`)
      continue
    }
    legLineages.push(node.lineage)
    const sourcesByKey = new Map<string, ColumnRef>()
    for (const output of node.lineage.outputs) {
      for (const source of output.sources) {
        sourcesByKey.set(colKey(source.table, source.column), source)
      }
    }
    outputs.push({ column: isSingle ? 'value' : metricId, sources: [...sourcesByKey.values()] })
  }
  const merged = mergeDerivedMetricLineage(legLineages, extraReasons)
  return { ...merged, outputs }
}

async function orderModelsForAnalysis(
  analysis: Analysis,
  modelDefs: readonly ModelDef[],
): Promise<ModelDef[]> {
  const { db, knownTables } = analysis
  const byName = new Map(modelDefs.map((model) => [model.name, model]))
  const depEntries = await Promise.all(
    modelDefs.map(async (model) => {
      const parsed = await parsedOf(analysis, model.sql)
      return [model.name, await astTableDependenciesFromParsed(db, model.sql, parsed, knownTables)] as const
    }),
  )
  const deps = new Map<string, string[]>(depEntries)
  const ordered: ModelDef[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (name: string) => {
    if (state.has(name)) return
    state.set(name, 'visiting')
    for (const dep of deps.get(name) ?? []) {
      const [schema, depName] = dep.split('.')
      if (schema === 'models' && depName && byName.has(depName)) visit(depName)
    }
    state.set(name, 'done')
    const model = byName.get(name)
    if (model) ordered.push(model)
  }
  for (const model of modelDefs) visit(model.name)
  return ordered
}

async function analyzeModels(
  analysis: Analysis,
  modelDefs: readonly ModelDef[],
): Promise<Map<string, ModelNode>> {
  const { tableColumns } = analysis
  const models = new Map<string, ModelNode>()
  const ordered = await orderModelsForAnalysis(analysis, modelDefs)
  for (const model of ordered) {
    const table = `models.${model.name}`
    const lineage = await analyzeSql(analysis, model.sql)
    if (!tableColumns.has(table.toLowerCase()) && lineage.outputs.length > 0) {
      tableColumns.set(
        table.toLowerCase(),
        lineage.outputs.map((output) => output.column),
      )
    }
    models.set(table.toLowerCase(), { name: model.name, table, sql: model.sql, lineage })
  }
  return models
}

function metricAnalysisSql(metric: SingleModelMetricDef): string {
  const table = `models.${ident(metric.model)}`
  const where = metric.rows !== undefined ? ` WHERE ${wrapSqlExpr(metric.rows)}` : ''
  return `SELECT ${wrapSqlExpr(metric.sql)} AS value FROM ${table}${where}`
}

function mergeDerivedMetricLineage(
  legLineages: readonly QueryColumnLineage[],
  extraPartialReasons: readonly string[],
): QueryColumnLineage {
  const tables = new Set<string>()
  const sourcesByKey = new Map<string, ColumnRef>()
  const filtersByKey = new Map<string, QueryFilterRef>()
  const partialReasons = new Set<string>(extraPartialReasons)
  let partial = extraPartialReasons.length > 0

  for (const leg of legLineages) {
    for (const table of leg.tables) tables.add(table)
    for (const output of leg.outputs) {
      for (const source of output.sources) {
        sourcesByKey.set(colKey(source.table, source.column), source)
      }
    }
    for (const filter of leg.filters) {
      const key = colKey(filter.table, filter.column)
      const prev = filtersByKey.get(key)
      filtersByKey.set(key, {
        table: filter.table,
        column: filter.column,
        clauses: mergeClauses(prev?.clauses ?? [], filter.clauses),
      })
    }
    if (leg.partial) {
      partial = true
      for (const reason of leg.partialReasons) partialReasons.add(reason)
    }
  }

  return {
    outputs: [{ column: 'value', sources: [...sourcesByKey.values()] }],
    filters: [...filtersByKey.values()],
    tables: [...tables].sort(),
    partial,
    partialReasons: [...partialReasons].sort(),
  }
}

function resolveDerivedMetricNodes(
  derivedDefs: readonly DerivedMetricDef[],
  resolvedById: Map<string, MetricNode>,
): MetricNode[] {
  const derivedById = new Map(derivedDefs.map((metric) => [metric.id, metric]))
  const resolveOne = (metric: DerivedMetricDef, visiting: Set<string>): MetricNode => {
    const existing = resolvedById.get(metric.id)
    if (existing) return existing
    visiting.add(metric.id)
    const legLineages: QueryColumnLineage[] = []
    const extraReasons: string[] = []
    for (const legId of Object.values(metric.metrics)) {
      if (visiting.has(legId)) {
        extraReasons.push(`Circular reference through metric "${legId}"`)
        continue
      }
      const known = resolvedById.get(legId)
      if (known) {
        legLineages.push(known.lineage)
        continue
      }
      const nested = derivedById.get(legId)
      if (nested) {
        legLineages.push(resolveOne(nested, visiting).lineage)
      } else {
        extraReasons.push(`Missing input metric "${legId}"`)
      }
    }
    visiting.delete(metric.id)
    const node: MetricNode = {
      id: metric.id,
      label: metric.label,
      model: null,
      lineage: mergeDerivedMetricLineage(legLineages, extraReasons),
    }
    resolvedById.set(metric.id, node)
    return node
  }
  return derivedDefs.map((metric) => resolveOne(metric, new Set()))
}

export async function buildWorkspaceGraph(
  db: Warehouse,
  warehouseTables: readonly WarehouseTable[],
  { models: modelDefs, dashboards, metrics: metricDefs = [] }: WorkspaceDefinitions,
): Promise<WorkspaceGraph> {
  const canonicalTables = new Map<string, string>()
  const tableColumns = new Map<string, string[]>()
  for (const entry of warehouseTables) {
    const full = `${entry.schema}.${entry.table}`
    canonicalTables.set(full.toLowerCase(), full)
    tableColumns.set(
      full.toLowerCase(),
      entry.columns.map((column) => column.name),
    )
  }
  for (const model of modelDefs) {
    const full = `models.${model.name}`
    if (!canonicalTables.has(full.toLowerCase())) {
      canonicalTables.set(full.toLowerCase(), full)
    }
  }

  const compiledWidgets = compileDashboardWidgets(dashboards)
  const singleMetrics = metricDefs.filter(
    (metric): metric is SingleModelMetricDef => !isDerivedMetric(metric),
  )
  const derivedMetrics = metricDefs.filter(isDerivedMetric)
  const compiledMetrics = singleMetrics.map((metric) => ({ metric, sql: metricAnalysisSql(metric) }))
  const liveValues = dashboards.flatMap(collectDashboardLiveValues)
  const parsedSql = await parseDistinctSqls(db, [
    ...modelDefs.map((model) => model.sql),
    ...compiledMetrics.map((entry) => entry.sql),
    ...compiledWidgets.filter((widget) => widget.metricIds.length === 0).map((widget) => widget.sql),
  ])
  const analysis: Analysis = {
    db,
    tableColumns,
    knownTables: [...canonicalTables.values()].sort(),
    parsedSql,
    threw: false,
  }
  const models = await analyzeModels(analysis, modelDefs)
  const singleNodes: MetricNode[] = await Promise.all(
    compiledMetrics.map(async ({ metric, sql }) => ({
      id: metric.id,
      label: metric.label,
      model: metric.model,
      lineage: await analyzeSql(analysis, sql),
    })),
  )
  const metricsById = new Map(singleNodes.map((node) => [node.id, node]))
  const derivedNodes = resolveDerivedMetricNodes(derivedMetrics, metricsById)
  const metrics: MetricNode[] = [...singleNodes, ...derivedNodes]
  const widgets: WidgetNode[] = await Promise.all(
    compiledWidgets.map(async (widget) => ({
      dashboardId: widget.dashboardId,
      dashboardTitle: widget.dashboardTitle,
      widgetId: widget.widgetId,
      widgetTitle: widget.widgetTitle,
      lineage:
        widget.metricIds.length > 0
          ? metricWidgetLineage(widget.metricIds, metricsById)
          : await analyzeSql(analysis, widget.sql),
    })),
  )

  return {
    canonicalTables,
    tableColumns,
    models,
    metrics,
    widgets,
    liveValues,
    analysisThrew: analysis.threw,
  }
}

async function maskedColumnExpression(
  graph: WorkspaceGraph,
  canonicalTable: string,
  subjectColumn: string | null,
  mask: MaskSecrets,
): Promise<string | null> {
  if (subjectColumn === null) return null
  const modelNode = graph.models.get(canonicalTable.toLowerCase())
  if (!modelNode) return null
  const raw = extractColumnExpression(modelNode.sql, subjectColumn)
  if (raw === null) return null
  return (await mask([raw]))[0] ?? raw
}

function rawLineageOf(graph: WorkspaceGraph, canonicalTable: string, subjectColumn: string | null) {
  const partialMap = new Map<string, PartialLineageNode>()
  const { upstream, columns } = queryUpstream(graph, canonicalTable, subjectColumn, partialMap)
  const downstream =
    subjectColumn !== null
      ? queryDownstreamColumn(graph, canonicalTable, subjectColumn, partialMap)
      : queryDownstreamTable(graph, canonicalTable, partialMap)
  const partialNodes = [...partialMap.values()].sort((a, b) => a.id.localeCompare(b.id))
  return {
    target: {
      table: canonicalTable,
      tableKind: tableKindOf(canonicalTable),
      column: subjectColumn,
    },
    upstream,
    downstream,
    columns,
    partialNodes,
  }
}

type RawLineage = ReturnType<typeof rawLineageOf>

function toLineageResult(
  raw: RawLineage,
  partialNodes: PartialLineageNode[],
  expression: string | null = null,
): LineageResult {
  return {
    target: raw.target,
    ...(expression ? { expression } : {}),
    partial: partialNodes.length > 0,
    partialNodes,
    upstream: raw.upstream,
    downstream: raw.downstream,
    columns: raw.columns,
  }
}

export async function lineageIn(
  graph: WorkspaceGraph,
  table: string,
  column: string | undefined,
  mask: MaskSecrets,
): Promise<LineageResult> {
  const canonicalTable = graph.canonicalTables.get(table.trim().toLowerCase())
  if (!canonicalTable) {
    const available = [...graph.canonicalTables.values()].sort().join(', ') || 'none yet'
    throw new Error(`Unknown table "${table}". Available tables: ${available}`)
  }

  const subjectColumn =
    column !== undefined && column.trim() !== ''
      ? canonicalColumnOf(graph, canonicalTable, column.trim())
      : null
  return lineageOf(graph, canonicalTable, subjectColumn, mask)
}

async function maskDownstreamMetrics(
  metrics: DownstreamMetric[],
  mask: MaskSecrets,
): Promise<DownstreamMetric[]> {
  if (metrics.length === 0) return metrics
  const masked = await mask(metrics.map((metric) => metric.label))
  return metrics.map((metric, index) => ({
    ...metric,
    label: masked[index] ?? '',
  }))
}

async function lineageOf(
  graph: WorkspaceGraph,
  canonicalTable: string,
  subjectColumn: string | null,
  mask: MaskSecrets,
): Promise<LineageResult> {
  const raw = rawLineageOf(graph, canonicalTable, subjectColumn)
  const expression = await maskedColumnExpression(graph, canonicalTable, subjectColumn, mask)
  const partialNodes = await maskPartialNodes(raw.partialNodes, mask)
  const metrics = await maskDownstreamMetrics(raw.downstream.metrics, mask)
  return toLineageResult({ ...raw, downstream: { ...raw.downstream, metrics } }, partialNodes, expression)
}

async function maskDistinctTexts(texts: readonly string[], mask: MaskSecrets): Promise<Map<string, string>> {
  const unique = [...new Set(texts)]
  if (unique.length === 0) return new Map()
  const masked = await mask(unique)
  return new Map(unique.map((text, index) => [text, masked[index] ?? '']))
}

export async function allTableLineages(graph: WorkspaceGraph, mask: MaskSecrets): Promise<LineageResult[]> {
  const tables = [...graph.canonicalTables.values()].sort()
  const raw = tables.map((table) => rawLineageOf(graph, table, null))
  const maskedTexts = await maskDistinctTexts(
    raw.flatMap((entry) => [
      ...entry.partialNodes.flatMap((node) => [node.label, node.reason]),
      ...entry.downstream.metrics.map((metric) => metric.label),
    ]),
    mask,
  )
  return raw.map((entry) =>
    toLineageResult(
      {
        ...entry,
        downstream: {
          ...entry.downstream,
          metrics: entry.downstream.metrics.map((metric) => ({
            ...metric,
            label: maskedTexts.get(metric.label) ?? '',
          })),
        },
      },
      entry.partialNodes.map((node) => ({
        ...node,
        label: maskedTexts.get(node.label) ?? '',
        reason: maskedTexts.get(node.reason) ?? '',
      })),
    ),
  )
}
