import {
  colKey,
  mergeClauses,
  recordPartialMetric,
  recordPartialModel,
  recordPartialWidget,
  type LiveValueEdge,
  type MetricNode,
  type ModelNode,
  type WidgetNode,
  type WorkspaceGraph,
} from './lineage-upstream.ts'
import type {
  ColumnProjection,
  ColumnRef,
  DownstreamLiveValue,
  DownstreamMetric,
  DownstreamModel,
  DownstreamWidget,
  FilterClause,
  LineageEdgeKind,
  LineageResult,
  PartialLineageNode,
  QueryColumnLineage,
} from './types.ts'

function widgetColKey(dashboardId: string, widgetId: string, column: string): string {
  return `${dashboardId}\0${widgetId}\0${column.toLowerCase()}`
}

function widgetKey(dashboardId: string, widgetId: string): string {
  return `${dashboardId}\0${widgetId}`
}

function matchesAnyTracked(sources: readonly ColumnRef[], tracked: ReadonlySet<string>): boolean {
  return sources.some((source) => tracked.has(colKey(source.table, source.column)))
}

function matchesDirectTable(sources: readonly ColumnRef[], subjectTable: string): boolean {
  const lowerSubject = subjectTable.toLowerCase()
  return sources.some((source) => source.table.toLowerCase() === lowerSubject)
}

function recordProjectionOutput(
  model: ModelNode,
  output: ColumnProjection,
  subjectTable: string,
  downstreamModels: Map<string, DownstreamModel>,
  partialMap: Map<string, PartialLineageNode>,
) {
  const entryKey = `proj:${model.table.toLowerCase()}:${output.column.toLowerCase()}`
  const direct = matchesDirectTable(output.sources, subjectTable)
  const prev = downstreamModels.get(entryKey)
  if (prev && (!direct || prev.direct)) return
  downstreamModels.set(entryKey, {
    table: model.table,
    model: model.name,
    column: output.column,
    via: 'projection',
    clauses: [],
    direct: direct || (prev?.direct ?? false),
    partial: model.lineage.partial,
  })
  recordPartialModel(partialMap, model)
}

function stepProjectionModels(
  graph: WorkspaceGraph,
  subjectTable: string,
  trackedCols: Set<string>,
  trackedTables: Set<string>,
  downstreamModels: Map<string, DownstreamModel>,
  partialMap: Map<string, PartialLineageNode>,
): boolean {
  let changed = false
  for (const model of graph.models.values()) {
    for (const output of model.lineage.outputs) {
      if (!matchesAnyTracked(output.sources, trackedCols)) continue
      recordProjectionOutput(model, output, subjectTable, downstreamModels, partialMap)
      const outColKey = colKey(model.table, output.column)
      if (!trackedCols.has(outColKey)) {
        trackedCols.add(outColKey)
        trackedTables.add(model.table.toLowerCase())
        changed = true
      }
    }
  }
  return changed
}

function recordNonProjectionModels(
  graph: WorkspaceGraph,
  subjectTable: string,
  trackedCols: ReadonlySet<string>,
  trackedTables: ReadonlySet<string>,
  downstreamModels: Map<string, DownstreamModel>,
  partialMap: Map<string, PartialLineageNode>,
) {
  const lowerSubject = subjectTable.toLowerCase()
  for (const model of graph.models.values()) {
    const matchedFilters = model.lineage.filters.filter((filter) =>
      trackedCols.has(colKey(filter.table, filter.column)),
    )
    if (matchedFilters.length > 0) {
      const clauses = matchedFilters.flatMap((filter) => filter.clauses)
      const direct = matchedFilters.some((filter) => filter.table.toLowerCase() === lowerSubject)
      downstreamModels.set(`filter:${model.table.toLowerCase()}`, {
        table: model.table,
        model: model.name,
        column: null,
        via: 'filter',
        clauses: mergeClauses([], clauses),
        direct,
        partial: model.lineage.partial,
      })
      recordPartialModel(partialMap, model)
    }

    if (
      model.lineage.partial &&
      model.table.toLowerCase() !== lowerSubject &&
      model.lineage.tables.some((table) => trackedTables.has(table.toLowerCase()))
    ) {
      const direct = model.lineage.tables.some((table) => table.toLowerCase() === lowerSubject)
      downstreamModels.set(`table:${model.table.toLowerCase()}`, {
        table: model.table,
        model: model.name,
        column: null,
        via: 'table',
        clauses: [],
        direct,
        partial: true,
      })
      recordPartialModel(partialMap, model)
    }
  }
}

function collectDownstreamModelsForColumn(
  graph: WorkspaceGraph,
  subjectTable: string,
  subjectColumn: string,
  partialMap: Map<string, PartialLineageNode>,
) {
  const trackedCols = new Set<string>([colKey(subjectTable, subjectColumn)])
  const trackedTables = new Set<string>([subjectTable.toLowerCase()])
  const downstreamModels = new Map<string, DownstreamModel>()

  while (
    stepProjectionModels(graph, subjectTable, trackedCols, trackedTables, downstreamModels, partialMap)
  ) {
    continue
  }
  recordNonProjectionModels(graph, subjectTable, trackedCols, trackedTables, downstreamModels, partialMap)

  return {
    trackedCols,
    trackedTables,
    models: sortDownstreamModels([...downstreamModels.values()]),
  }
}

function collectWidgetColumnMatches(
  widget: WidgetNode,
  trackedCols: ReadonlySet<string>,
  trackedTables: ReadonlySet<string>,
  lowerSubject: string,
  widgets: DownstreamWidget[],
  projectedWidgetCols: Set<string>,
  partialWidgets: Set<string>,
  partialMap: Map<string, PartialLineageNode>,
) {
  let matchedProjection = false
  for (const output of widget.lineage.outputs) {
    if (!matchesAnyTracked(output.sources, trackedCols)) continue
    matchedProjection = true
    projectedWidgetCols.add(widgetColKey(widget.dashboardId, widget.widgetId, output.column))
    widgets.push({
      dashboardId: widget.dashboardId,
      dashboardTitle: widget.dashboardTitle,
      widgetId: widget.widgetId,
      widgetTitle: widget.widgetTitle,
      column: output.column,
      via: 'projection',
      clauses: [],
      partial: widget.lineage.partial,
    })
    recordPartialWidget(partialMap, widget)
  }

  const matchedFilters = widget.lineage.filters.filter((filter) =>
    trackedCols.has(colKey(filter.table, filter.column)),
  )
  if (matchedFilters.length > 0) {
    widgets.push({
      dashboardId: widget.dashboardId,
      dashboardTitle: widget.dashboardTitle,
      widgetId: widget.widgetId,
      widgetTitle: widget.widgetTitle,
      column: null,
      via: 'filter',
      clauses: mergeClauses(
        [],
        matchedFilters.flatMap((filter) => filter.clauses),
      ),
      partial: widget.lineage.partial,
    })
    recordPartialWidget(partialMap, widget)
  }

  if (
    widget.lineage.partial &&
    !matchedProjection &&
    widget.lineage.tables.some(
      (table) => trackedTables.has(table.toLowerCase()) || table.toLowerCase() === lowerSubject,
    )
  ) {
    partialWidgets.add(widgetKey(widget.dashboardId, widget.widgetId))
    widgets.push({
      dashboardId: widget.dashboardId,
      dashboardTitle: widget.dashboardTitle,
      widgetId: widget.widgetId,
      widgetTitle: widget.widgetTitle,
      column: null,
      via: 'table',
      clauses: [],
      partial: true,
    })
    recordPartialWidget(partialMap, widget)
  }
}

function liveValueOutput(
  edge: LiveValueEdge,
  column: string | null,
  via: LineageEdgeKind,
): DownstreamLiveValue {
  return {
    dashboardId: edge.dashboardId,
    dashboardTitle: edge.dashboardTitle,
    blockId: edge.blockId,
    widgetId: edge.widgetId,
    widgetTitle: edge.widgetTitle,
    column,
    liveValue: edge.liveValue,
    via,
  }
}

function collectLiveValuesForColumn(
  graph: WorkspaceGraph,
  projectedWidgetCols: ReadonlySet<string>,
  partialWidgets: ReadonlySet<string>,
): DownstreamLiveValue[] {
  const results: DownstreamLiveValue[] = []
  for (const edge of graph.liveValues) {
    const matched = matchLiveValueForColumn(edge, projectedWidgetCols, partialWidgets)
    if (matched) results.push(matched)
  }
  return sortLiveValues(results)
}

function matchLiveValueForColumn(
  edge: WorkspaceGraph['liveValues'][number],
  projectedWidgetCols: ReadonlySet<string>,
  partialWidgets: ReadonlySet<string>,
): DownstreamLiveValue | null {
  switch (edge.kind) {
    case 'column':
      if (
        edge.column !== null &&
        projectedWidgetCols.has(widgetColKey(edge.dashboardId, edge.widgetId, edge.column))
      ) {
        return liveValueOutput(edge, edge.column, 'projection')
      }
      break
    case 'change': {
      const matchedCol = ['change', 'value', 'previous'].find((col) =>
        projectedWidgetCols.has(widgetColKey(edge.dashboardId, edge.widgetId, col)),
      )
      if (matchedCol) return liveValueOutput(edge, matchedCol, 'projection')
      break
    }
    case 'comparison': {
      if (projectedWidgetCols.has(widgetColKey(edge.dashboardId, edge.widgetId, 'comparison'))) {
        return liveValueOutput(edge, 'comparison', 'projection')
      }
      break
    }
  }
  if (partialWidgets.has(widgetKey(edge.dashboardId, edge.widgetId))) {
    return liveValueOutput(edge, edge.column, 'table')
  }
  return null
}

function collectMetricColumnMatches(
  metric: MetricNode,
  trackedCols: ReadonlySet<string>,
  trackedTables: ReadonlySet<string>,
  lowerSubject: string,
  metrics: DownstreamMetric[],
  partialMap: Map<string, PartialLineageNode>,
) {
  let matchedProjection = false
  if (metric.lineage.outputs.some((output) => matchesAnyTracked(output.sources, trackedCols))) {
    matchedProjection = true
    metrics.push({
      id: metric.id,
      label: metric.label,
      model: metric.model,
      via: 'projection',
      clauses: [],
      partial: metric.lineage.partial,
    })
    recordPartialMetric(partialMap, metric)
  }

  const matchedFilters = metric.lineage.filters.filter((filter) =>
    trackedCols.has(colKey(filter.table, filter.column)),
  )
  if (matchedFilters.length > 0) {
    metrics.push({
      id: metric.id,
      label: metric.label,
      model: metric.model,
      via: 'filter',
      clauses: mergeClauses(
        [],
        matchedFilters.flatMap((filter) => filter.clauses),
      ),
      partial: metric.lineage.partial,
    })
    recordPartialMetric(partialMap, metric)
  }

  if (
    metric.lineage.partial &&
    !matchedProjection &&
    matchedFilters.length === 0 &&
    metric.lineage.tables.some(
      (table) => trackedTables.has(table.toLowerCase()) || table.toLowerCase() === lowerSubject,
    )
  ) {
    metrics.push({
      id: metric.id,
      label: metric.label,
      model: metric.model,
      via: 'table',
      clauses: [],
      partial: true,
    })
    recordPartialMetric(partialMap, metric)
  }
}

export function queryDownstreamColumn(
  graph: WorkspaceGraph,
  subjectTable: string,
  subjectColumn: string,
  partialMap: Map<string, PartialLineageNode>,
): LineageResult['downstream'] {
  const modelPass = collectDownstreamModelsForColumn(graph, subjectTable, subjectColumn, partialMap)
  const metrics: DownstreamMetric[] = []
  const widgets: DownstreamWidget[] = []
  const projectedWidgetCols = new Set<string>()
  const partialWidgets = new Set<string>()
  const lowerSubject = subjectTable.toLowerCase()

  for (const metric of graph.metrics) {
    collectMetricColumnMatches(
      metric,
      modelPass.trackedCols,
      modelPass.trackedTables,
      lowerSubject,
      metrics,
      partialMap,
    )
  }

  for (const widget of graph.widgets) {
    collectWidgetColumnMatches(
      widget,
      modelPass.trackedCols,
      modelPass.trackedTables,
      lowerSubject,
      widgets,
      projectedWidgetCols,
      partialWidgets,
      partialMap,
    )
  }

  const liveValues = collectLiveValuesForColumn(graph, projectedWidgetCols, partialWidgets)
  return {
    models: modelPass.models,
    metrics: sortDownstreamMetrics(metrics),
    widgets: sortDownstreamWidgets(widgets),
    liveValues,
  }
}

function classifyTableEdge(
  lineage: QueryColumnLineage,
  trackedTables: ReadonlySet<string>,
): { via: LineageEdgeKind; clauses: FilterClause[] } {
  const inProjection = lineage.outputs.some((output) =>
    output.sources.some((source) => trackedTables.has(source.table.toLowerCase())),
  )
  const matchedFilters = lineage.filters.filter((filter) => trackedTables.has(filter.table.toLowerCase()))
  const clauses = mergeClauses(
    [],
    matchedFilters.flatMap((filter) => filter.clauses),
  )
  if (inProjection) return { via: 'projection', clauses: [] }
  if (matchedFilters.length > 0) return { via: 'filter', clauses }
  return { via: 'table', clauses: [] }
}

function stepTableDownstreamModels(
  graph: WorkspaceGraph,
  lowerSubject: string,
  trackedTables: Set<string>,
  downstreamModels: Map<string, DownstreamModel>,
  partialMap: Map<string, PartialLineageNode>,
): boolean {
  let changed = false
  for (const model of graph.models.values()) {
    const lowerModel = model.table.toLowerCase()
    if (lowerModel === lowerSubject || downstreamModels.has(lowerModel)) continue
    if (!model.lineage.tables.some((table) => trackedTables.has(table.toLowerCase()))) continue
    const { via, clauses } = classifyTableEdge(model.lineage, trackedTables)
    downstreamModels.set(lowerModel, {
      table: model.table,
      model: model.name,
      column: null,
      via,
      clauses,
      direct: model.lineage.tables.some((table) => table.toLowerCase() === lowerSubject),
      partial: model.lineage.partial,
    })
    recordPartialModel(partialMap, model)
    trackedTables.add(lowerModel)
    changed = true
  }
  return changed
}

export function queryDownstreamTable(
  graph: WorkspaceGraph,
  subjectTable: string,
  partialMap: Map<string, PartialLineageNode>,
): LineageResult['downstream'] {
  const lowerSubject = subjectTable.toLowerCase()
  const trackedTables = new Set<string>([lowerSubject])
  const downstreamModels = new Map<string, DownstreamModel>()

  while (stepTableDownstreamModels(graph, lowerSubject, trackedTables, downstreamModels, partialMap)) {
    continue
  }

  const metrics: DownstreamMetric[] = []
  for (const metric of graph.metrics) {
    if (!metric.lineage.tables.some((table) => trackedTables.has(table.toLowerCase()))) continue
    const { via, clauses } = classifyTableEdge(metric.lineage, trackedTables)
    metrics.push({
      id: metric.id,
      label: metric.label,
      model: metric.model,
      via,
      clauses,
      partial: metric.lineage.partial,
    })
    recordPartialMetric(partialMap, metric)
  }

  const widgets: DownstreamWidget[] = []
  const widgetVia = new Map<string, LineageEdgeKind>()
  for (const widget of graph.widgets) {
    if (!widget.lineage.tables.some((table) => trackedTables.has(table.toLowerCase()))) continue
    const { via, clauses } = classifyTableEdge(widget.lineage, trackedTables)
    widgetVia.set(widgetKey(widget.dashboardId, widget.widgetId), via)
    widgets.push({
      dashboardId: widget.dashboardId,
      dashboardTitle: widget.dashboardTitle,
      widgetId: widget.widgetId,
      widgetTitle: widget.widgetTitle,
      column: null,
      via,
      clauses,
      partial: widget.lineage.partial,
    })
    recordPartialWidget(partialMap, widget)
  }

  const liveValues: DownstreamLiveValue[] = []
  for (const edge of graph.liveValues) {
    const via = widgetVia.get(widgetKey(edge.dashboardId, edge.widgetId))
    if (via) liveValues.push(liveValueOutput(edge, edge.column, via))
  }

  return {
    models: sortDownstreamModels([...downstreamModels.values()]),
    metrics: sortDownstreamMetrics(metrics),
    widgets: sortDownstreamWidgets(widgets),
    liveValues: sortLiveValues(liveValues),
  }
}

function sortDownstreamMetrics(items: DownstreamMetric[]): DownstreamMetric[] {
  return items.sort((a, b) => (a.id !== b.id ? a.id.localeCompare(b.id) : a.via.localeCompare(b.via)))
}

function sortDownstreamModels(items: DownstreamModel[]): DownstreamModel[] {
  return items.sort((a, b) =>
    a.table !== b.table
      ? a.table.localeCompare(b.table)
      : (a.column ?? '').localeCompare(b.column ?? '') || a.via.localeCompare(b.via),
  )
}

function sortDownstreamWidgets(items: DownstreamWidget[]): DownstreamWidget[] {
  return items.sort((a, b) =>
    a.dashboardId !== b.dashboardId
      ? a.dashboardId.localeCompare(b.dashboardId)
      : a.widgetId !== b.widgetId
        ? a.widgetId.localeCompare(b.widgetId)
        : (a.column ?? '').localeCompare(b.column ?? '') || a.via.localeCompare(b.via),
  )
}

function sortLiveValues(items: DownstreamLiveValue[]): DownstreamLiveValue[] {
  return items.sort((a, b) =>
    a.dashboardId !== b.dashboardId
      ? a.dashboardId.localeCompare(b.dashboardId)
      : a.blockId !== b.blockId
        ? a.blockId.localeCompare(b.blockId)
        : a.liveValue.localeCompare(b.liveValue),
  )
}
