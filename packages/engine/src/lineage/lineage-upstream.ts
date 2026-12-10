import type { MaskSecrets } from '../shared/masking.ts'
import type {
  ColumnLineageEntry,
  ColumnRef,
  FilterClause,
  LineageResult,
  LineageTableKind,
  PartialLineageNode,
  QueryColumnLineage,
  UpstreamColumn,
  UpstreamFilterColumn,
  UpstreamTable,
} from './types.ts'

export interface ModelNode {
  name: string
  table: string
  sql: string
  lineage: QueryColumnLineage
}

export interface MetricNode {
  id: string
  label: string
  model: string | null
  lineage: QueryColumnLineage
}

export interface WidgetNode {
  dashboardId: string
  dashboardTitle: string
  widgetId: string
  widgetTitle: string
  lineage: QueryColumnLineage
}

export interface LiveValueEdge {
  dashboardId: string
  dashboardTitle: string
  blockId: string
  widgetId: string
  widgetTitle: string
  kind: 'column' | 'change' | 'comparison'
  column: string | null
  liveValue: string
}

export interface WorkspaceGraph {
  canonicalTables: Map<string, string>
  tableColumns: Map<string, string[]>
  models: Map<string, ModelNode>
  metrics: MetricNode[]
  widgets: WidgetNode[]
  liveValues: LiveValueEdge[]
  analysisThrew: boolean
}

export function tableKindOf(table: string): LineageTableKind {
  return table.toLowerCase().startsWith('models.') ? 'model' : 'source'
}

export function colKey(table: string, column: string): string {
  return `${table.toLowerCase()}\0${column.toLowerCase()}`
}

function canonicalOf(graph: WorkspaceGraph, table: string): string {
  return graph.canonicalTables.get(table.toLowerCase()) ?? table.toLowerCase()
}

export function canonicalColumnOf(graph: WorkspaceGraph, table: string, column: string): string {
  const cols = graph.tableColumns.get(table.toLowerCase()) ?? []
  const needle = column.toLowerCase()
  return cols.find((candidate) => candidate.toLowerCase() === needle) ?? column
}

export function mergeClauses(
  existing: readonly FilterClause[],
  incoming: readonly FilterClause[],
): FilterClause[] {
  return [...new Set([...existing, ...incoming])].sort()
}

export function recordPartialModel(partialMap: Map<string, PartialLineageNode>, model: ModelNode) {
  if (!model.lineage.partial) return
  const key = `model:${model.table.toLowerCase()}`
  if (partialMap.has(key)) return
  partialMap.set(key, {
    kind: 'model',
    id: model.table,
    label: model.table,
    dashboardId: null,
    reason: model.lineage.partialReasons.join('; ') || 'Partial SQL lineage',
  })
}

export function recordPartialMetric(partialMap: Map<string, PartialLineageNode>, metric: MetricNode) {
  if (!metric.lineage.partial) return
  const key = `metric:${metric.id}`
  if (partialMap.has(key)) return
  partialMap.set(key, {
    kind: 'metric',
    id: metric.id,
    label: metric.label,
    dashboardId: null,
    reason: metric.lineage.partialReasons.join('; ') || 'Partial SQL lineage',
  })
}

export function recordPartialWidget(partialMap: Map<string, PartialLineageNode>, widget: WidgetNode) {
  if (!widget.lineage.partial) return
  const key = `widget:${widget.dashboardId}:${widget.widgetId}`
  if (partialMap.has(key)) return
  partialMap.set(key, {
    kind: 'widget',
    id: widget.widgetId,
    label: `${widget.dashboardTitle} / ${widget.widgetTitle}`,
    dashboardId: widget.dashboardId,
    reason: widget.lineage.partialReasons.join('; ') || 'Partial SQL lineage',
  })
}

function enqueueUpstreamSources(
  graph: WorkspaceGraph,
  sources: readonly ColumnRef[],
  direct: boolean,
  results: Map<string, UpstreamColumn>,
  visited: Set<string>,
  queue: { table: string; column: string; direct: boolean }[],
) {
  for (const source of sources) {
    const table = canonicalOf(graph, source.table)
    const column = canonicalColumnOf(graph, table, source.column)
    const key = colKey(table, column)
    const prev = results.get(key)
    results.set(key, {
      table,
      tableKind: tableKindOf(table),
      column,
      direct: direct || (prev?.direct ?? false),
    })
    if (!visited.has(key)) {
      visited.add(key)
      queue.push({ table, column, direct: false })
    }
  }
}

function traceColumnUpstream(
  graph: WorkspaceGraph,
  startTable: string,
  startColumn: string,
  partialMap: Map<string, PartialLineageNode>,
): UpstreamColumn[] {
  const results = new Map<string, UpstreamColumn>()
  const visited = new Set<string>([colKey(startTable, startColumn)])
  const queue = [{ table: startTable, column: startColumn, direct: true }]

  for (let current = queue.shift(); current; current = queue.shift()) {
    const model = graph.models.get(current.table.toLowerCase())
    if (!model) continue
    recordPartialModel(partialMap, model)
    const output = model.lineage.outputs.find(
      (item) => item.column.toLowerCase() === current.column.toLowerCase(),
    )
    if (!output) continue
    enqueueUpstreamSources(graph, output.sources, current.direct, results, visited, queue)
  }

  return [...results.values()].sort((a, b) =>
    a.table === b.table ? a.column.localeCompare(b.column) : a.table.localeCompare(b.table),
  )
}

function recordModelFilters(
  graph: WorkspaceGraph,
  model: ModelNode,
  direct: boolean,
  filters: Map<string, UpstreamFilterColumn>,
) {
  for (const filter of model.lineage.filters) {
    const table = canonicalOf(graph, filter.table)
    const column = canonicalColumnOf(graph, table, filter.column)
    const key = colKey(table, column)
    const prev = filters.get(key)
    filters.set(key, {
      table,
      tableKind: tableKindOf(table),
      column,
      clauses: mergeClauses(prev?.clauses ?? [], filter.clauses),
      direct: direct || (prev?.direct ?? false),
    })
  }
}

function enqueueModelUpstreamTables(
  graph: WorkspaceGraph,
  model: ModelNode,
  direct: boolean,
  upstreamTables: Map<string, UpstreamTable>,
  visitedModels: Set<string>,
  queue: { model: ModelNode; direct: boolean }[],
) {
  for (const rawTable of model.lineage.tables) {
    const lowerTable = rawTable.toLowerCase()
    const table = graph.canonicalTables.get(lowerTable)
    if (!table) continue
    const upstreamModel = graph.models.get(lowerTable)
    const prev = upstreamTables.get(lowerTable)
    upstreamTables.set(lowerTable, {
      table,
      tableKind: tableKindOf(table),
      direct: direct || (prev?.direct ?? false),
      partial: upstreamModel?.lineage.partial ?? false,
    })
    if (upstreamModel && !visitedModels.has(lowerTable)) {
      visitedModels.add(lowerTable)
      queue.push({ model: upstreamModel, direct: false })
    }
  }
}

function collectUpstreamTablesAndFilters(
  graph: WorkspaceGraph,
  subjectTable: string,
  partialMap: Map<string, PartialLineageNode>,
): { tables: UpstreamTable[]; filters: UpstreamFilterColumn[] } {
  const subjectModel = graph.models.get(subjectTable.toLowerCase())
  if (!subjectModel) return { tables: [], filters: [] }

  recordPartialModel(partialMap, subjectModel)
  const upstreamTables = new Map<string, UpstreamTable>()
  const filters = new Map<string, UpstreamFilterColumn>()
  const visitedModels = new Set<string>([subjectModel.table.toLowerCase()])
  const queue = [{ model: subjectModel, direct: true }]

  for (let next = queue.shift(); next; next = queue.shift()) {
    const { model, direct } = next
    recordPartialModel(partialMap, model)
    recordModelFilters(graph, model, direct, filters)
    enqueueModelUpstreamTables(graph, model, direct, upstreamTables, visitedModels, queue)
  }

  return {
    tables: [...upstreamTables.values()].sort((a, b) => a.table.localeCompare(b.table)),
    filters: [...filters.values()].sort((a, b) =>
      a.table === b.table ? a.column.localeCompare(b.column) : a.table.localeCompare(b.table),
    ),
  }
}

export function queryUpstream(
  graph: WorkspaceGraph,
  subjectTable: string,
  subjectColumn: string | null,
  partialMap: Map<string, PartialLineageNode>,
): {
  upstream: LineageResult['upstream']
  columns: ColumnLineageEntry[]
} {
  const { tables, filters } = collectUpstreamTablesAndFilters(graph, subjectTable, partialMap)
  const subjectModel = graph.models.get(subjectTable.toLowerCase())

  if (subjectColumn !== null) {
    const projection = traceColumnUpstream(graph, subjectTable, subjectColumn, partialMap)
    return { upstream: { tables, projection, filters }, columns: [] }
  }

  const outputNames =
    subjectModel && subjectModel.lineage.outputs.length > 0
      ? subjectModel.lineage.outputs.map((output) => output.column)
      : (graph.tableColumns.get(subjectTable.toLowerCase()) ?? [])

  const allProjection = new Map<string, UpstreamColumn>()
  const columns: ColumnLineageEntry[] = outputNames.map((column) => {
    const upstream = subjectModel ? traceColumnUpstream(graph, subjectTable, column, partialMap) : []
    for (const item of upstream) {
      const key = colKey(item.table, item.column)
      const prev = allProjection.get(key)
      allProjection.set(key, { ...item, direct: item.direct || (prev?.direct ?? false) })
    }
    return { column, upstream }
  })

  const projection = [...allProjection.values()].sort((a, b) =>
    a.table === b.table ? a.column.localeCompare(b.column) : a.table.localeCompare(b.table),
  )
  return { upstream: { tables, projection, filters }, columns }
}

export async function maskPartialNodes(
  nodes: PartialLineageNode[],
  mask: MaskSecrets,
): Promise<PartialLineageNode[]> {
  const sorted = nodes.sort((a, b) => a.id.localeCompare(b.id))
  if (sorted.length === 0) return sorted
  const masked = await mask(sorted.flatMap((node) => [node.label, node.reason]))
  return sorted.map((node, index) => ({
    ...node,
    label: masked[index * 2] ?? node.label,
    reason: masked[index * 2 + 1] ?? node.reason,
  }))
}
