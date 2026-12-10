import type { DownstreamWidget, LineageEdgeKind, LineageResult } from '~/lib/engine'
import {
  GRAPH,
  placeNodes,
  rowAnchorPx,
  sizeFrames,
  type GraphEdge,
  type GraphEdgeStyle,
  type GraphFrame,
  type GraphLayout,
  type GraphNode,
  type GraphNodeKind,
  type GraphRow,
} from '~/features/data/tables/lineage-flow-layout'
import { clauseLabel } from '~/features/data/tables/lineage-panel-model'

export {
  GRAPH,
  rowAnchorPx,
  type GraphEdge,
  type GraphFrame,
  type GraphLayout,
  type GraphNode,
  type GraphNodeKind,
}

export interface GraphInput {
  lineages: ReadonlyMap<string, LineageResult>
  focusTable: string
  focusColumns: readonly string[]
  columnLineage: LineageResult | null
}

const styleOf = (via: LineageEdgeKind): GraphEdgeStyle => (via === 'filter' ? 'filter' : 'projection')
const widgetId = (item: { dashboardId: string; widgetId: string }) => `w:${item.dashboardId}:${item.widgetId}`
const liveValueId = (item: { dashboardId: string; blockId: string; liveValue: string }) =>
  `v:${item.dashboardId}:${item.blockId}:${item.liveValue}`

function blankNode(id: string, kind: GraphNodeKind, layer: number): GraphNode {
  return {
    id,
    kind,
    label: id,
    detail: null,
    badge: null,
    target: null,
    partial: false,
    layer,
    lit: false,
    focus: false,
    rows: [],
    xPx: 0,
    yPx: 0,
    heightPx: 0,
  }
}

function tableLayers(lineages: ReadonlyMap<string, LineageResult>): Map<string, number> {
  const layers = new Map<string, number>()
  const visit = (table: string, seen: ReadonlySet<string>): number => {
    const known = layers.get(table)
    if (known !== undefined) return known
    const parents = (lineages.get(table)?.upstream.tables ?? []).filter(
      (up) => up.direct && !seen.has(up.table),
    )
    const next = new Set(seen).add(table)
    const layer = parents.length === 0 ? 0 : 1 + Math.max(...parents.map((up) => visit(up.table, next)))
    layers.set(table, layer)
    return layer
  }
  for (const table of lineages.keys()) visit(table, new Set())
  return layers
}

function tableNodes(lineages: ReadonlyMap<string, LineageResult>, layers: ReadonlyMap<string, number>) {
  return [...lineages.values()].map((result): GraphNode => ({
    ...blankNode(result.target.table, result.target.tableKind, layers.get(result.target.table) ?? 0),
    label: result.target.table,
    badge: result.target.tableKind === 'model' ? 'Model' : 'Source',
    target: { kind: 'table', table: result.target.table },
    partial: result.upstream.tables.some((up) => up.partial),
  }))
}

function tableEdges(lineages: ReadonlyMap<string, LineageResult>): GraphEdge[] {
  const edges: GraphEdge[] = []
  for (const [table, result] of lineages) {
    for (const up of result.upstream.tables) {
      if (!up.direct) continue
      const reads = lineages.get(up.table)?.downstream.models.filter((model) => model.table === table) ?? []
      const filterOnly = reads.length > 0 && reads.every((model) => model.via === 'filter')
      edges.push({
        from: up.table,
        fromRow: null,
        to: table,
        toRow: null,
        style: filterOnly ? 'filter' : 'projection',
        lit: false,
      })
    }
  }
  return edges
}

function pruneTransitiveParents(
  parents: Map<string, DownstreamWidget[]>,
  lineages: ReadonlyMap<string, LineageResult>,
) {
  const toRemove: string[] = []
  for (const candidate of parents.keys()) {
    const downstreamTables = lineages.get(candidate)?.downstream.models.map((model) => model.table) ?? []
    if (downstreamTables.some((child) => child !== candidate && parents.has(child))) {
      toRemove.push(candidate)
    }
  }
  for (const key of toRemove) parents.delete(key)
}

function directWidgetParents(
  lineages: ReadonlyMap<string, LineageResult>,
): Map<string, Map<string, DownstreamWidget[]>> {
  const byWidget = new Map<string, Map<string, DownstreamWidget[]>>()
  for (const [table, result] of lineages) {
    for (const item of result.downstream.widgets) {
      const id = widgetId(item)
      const parents = byWidget.get(id) ?? new Map<string, DownstreamWidget[]>()
      byWidget.set(id, parents)
      const entries = parents.get(table) ?? []
      entries.push(item)
      parents.set(table, entries)
    }
  }
  for (const parents of byWidget.values()) pruneTransitiveParents(parents, lineages)
  return byWidget
}

function dashboardNodes(
  lineages: ReadonlyMap<string, LineageResult>,
  layers: ReadonlyMap<string, number>,
  extraLineage: LineageResult | null,
) {
  const widgetLayer = Math.max(0, ...layers.values()) + 1
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  const widgetIds = new Set<string>()
  for (const [id, parents] of directWidgetParents(lineages)) {
    const allEntries = [...parents.values()].flat()
    const item = allEntries[0]
    if (!item) continue
    widgetIds.add(id)
    nodes.push({
      ...blankNode(id, 'widget', widgetLayer),
      label: item.widgetTitle,
      detail: item.dashboardTitle,
      target: { kind: 'dashboard', id: item.dashboardId },
      partial: allEntries.some((entry) => entry.partial),
    })
    for (const [parentTable, entries] of parents) {
      const style = entries.some((entry) => entry.via !== 'filter') ? 'projection' : 'filter'
      edges.push({ from: parentTable, fromRow: null, to: id, toRow: null, style, lit: false })
    }
  }
  const seen = new Set<string>()
  const sources: [string, LineageResult][] = [...lineages.entries()]
  if (extraLineage) sources.push([extraLineage.target.table, extraLineage])
  for (const [table, result] of sources) {
    for (const value of result.downstream.liveValues) {
      const id = liveValueId(value)
      if (seen.has(id)) continue
      seen.add(id)
      const wId = widgetId(value)
      nodes.push({
        ...blankNode(id, 'live-value', widgetLayer + 1),
        label: value.liveValue.replace(/^\{\{\s*|\s*\}\}$/g, ''),
        detail: value.dashboardTitle,
        target: { kind: 'dashboard', id: value.dashboardId },
      })
      edges.push({
        from: widgetIds.has(wId) ? wId : table,
        fromRow: null,
        to: id,
        toRow: null,
        style: 'projection',
        lit: false,
      })
    }
  }
  return { nodes, edges }
}

function reachable(start: string, edges: readonly GraphEdge[], forward: boolean): Set<string> {
  const found = new Set<string>([start])
  const queue = [start]
  for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
    for (const edge of edges) {
      const [here, there] = forward ? [edge.from, edge.to] : [edge.to, edge.from]
      if (here === at && !found.has(there)) {
        found.add(there)
        queue.push(there)
      }
    }
  }
  return found
}

function columnLitIds(column: LineageResult): Set<string> {
  const ids = new Set<string>([column.target.table])
  for (const up of column.upstream.projection) ids.add(up.table)
  for (const up of column.upstream.filters) ids.add(up.table)
  for (const down of column.downstream.models) ids.add(down.table)
  for (const widget of column.downstream.widgets) ids.add(widgetId(widget))
  for (const value of column.downstream.liveValues) ids.add(liveValueId(value))
  return ids
}

function addRow(rows: Map<string, GraphRow[]>, table: string, row: GraphRow) {
  const list = rows.get(table) ?? []
  if (!list.some((known) => known.name === row.name)) list.push(row)
  rows.set(table, list)
}

function columnRowsAndEdges(column: LineageResult) {
  const focus = column.target.table
  const selected = column.target.column
  const rows = new Map<string, GraphRow[]>()
  const edges: GraphEdge[] = []
  for (const up of column.upstream.projection) {
    addRow(rows, up.table, {
      name: up.column,
      style: 'projection',
      note: up.direct ? null : 'indirect',
      clauses: [],
    })
    edges.push({
      from: up.table,
      fromRow: up.column,
      to: focus,
      toRow: selected,
      style: 'projection',
      lit: true,
    })
  }
  for (const up of column.upstream.filters) {
    addRow(rows, up.table, {
      name: up.column,
      style: 'filter',
      note: null,
      clauses: up.clauses.map(clauseLabel),
    })
    edges.push({ from: up.table, fromRow: up.column, to: focus, toRow: null, style: 'filter', lit: true })
  }
  for (const down of column.downstream.models) {
    if (down.column) {
      addRow(rows, down.table, {
        name: down.column,
        style: styleOf(down.via),
        note: null,
        clauses: down.via === 'filter' ? down.clauses.map(clauseLabel) : [],
      })
    }
    edges.push({
      from: focus,
      fromRow: selected,
      to: down.table,
      toRow: down.column,
      style: styleOf(down.via),
      lit: true,
    })
  }
  return { rows, edges }
}

function focusOnTable(nodes: GraphNode[], edges: GraphEdge[], focus: string): GraphEdge[] {
  const lit = new Set([...reachable(focus, edges, true), ...reachable(focus, edges, false)])
  for (const node of nodes) node.lit = lit.has(node.id)
  return edges.map((edge) => ({ ...edge, lit: lit.has(edge.from) && lit.has(edge.to) }))
}

function columnWidgetStyle(column: LineageResult, id: string): GraphEdgeStyle {
  const reads = column.downstream.widgets.filter((widget) => widgetId(widget) === id)
  return reads.some((widget) => widget.via !== 'filter') ? 'projection' : 'filter'
}

function focusOnColumn(nodes: GraphNode[], edges: GraphEdge[], column: LineageResult): GraphEdge[] {
  const focus = column.target.table
  const lit = columnLitIds(column)
  const extra = columnRowsAndEdges(column)
  const tables = new Set(
    nodes.filter((node) => node.kind === 'source' || node.kind === 'model').map((node) => node.id),
  )
  for (const node of nodes) {
    node.lit = lit.has(node.id)
    node.rows = extra.rows.get(node.id) ?? []
  }
  const replaced = (edge: GraphEdge) =>
    (edge.from === focus || edge.to === focus) && tables.has(edge.from) && tables.has(edge.to)
  const kept = edges
    .filter((edge) => !replaced(edge))
    .map((edge): GraphEdge => {
      const on = lit.has(edge.from) && lit.has(edge.to)
      if (!on) return { ...edge, lit: false }
      return {
        ...edge,
        lit: true,
        fromRow: edge.from === focus ? column.target.column : edge.fromRow,
        style: edge.to.startsWith('w:') ? columnWidgetStyle(column, edge.to) : edge.style,
      }
    })
  const replacedDim = edges.filter((edge) => replaced(edge) && !(lit.has(edge.from) && lit.has(edge.to)))
  return [...kept, ...replacedDim.map((edge) => ({ ...edge, lit: false })), ...extra.edges]
}

function focusColumnNote(count: number | undefined): string | null {
  if (count === undefined) return null
  return count === 0 ? 'expr' : `${count} src`
}

function applyFocus(nodes: GraphNode[], edges: GraphEdge[], input: GraphInput): GraphEdge[] {
  const focus = input.focusTable
  const column = input.columnLineage?.target.column ? input.columnLineage : null
  const tableLineage = input.lineages.get(focus)
  const modelColumns = tableLineage?.target.tableKind === 'model' ? tableLineage.columns : []
  const srcCountByCol = new Map<string, number>(
    modelColumns.map((entry) => [entry.column.toLowerCase(), entry.upstream.length]),
  )
  const nextEdges = column ? focusOnColumn(nodes, edges, column) : focusOnTable(nodes, edges, focus)
  const focusNode = nodes.find((node) => node.id === focus)
  if (focusNode) {
    focusNode.focus = true
    focusNode.lit = true
    focusNode.rows = input.focusColumns.map((name) => ({
      name,
      style: 'projection',
      note: focusColumnNote(srcCountByCol.get(name.toLowerCase())),
      clauses: [],
    }))
  }
  return nextEdges
}

const LAYER_TITLES: Record<GraphNodeKind, string> = {
  source: 'Sources',
  model: 'Models',
  widget: 'Widgets',
  'live-value': 'Live values',
}

function compactLayers(nodes: GraphNode[]) {
  const used = [...new Set(nodes.map((node) => node.layer))].sort((a, b) => a - b)
  const index = new Map(used.map((layer, position) => [layer, position]))
  for (const node of nodes) node.layer = index.get(node.layer) ?? 0
}

function layerTitle(index: number, nodes: readonly GraphNode[], frames: readonly GraphFrame[]) {
  const inLayer = nodes.filter((node) => node.layer === index)
  const kinds = new Set(inLayer.map((node) => node.kind))
  const title = [...kinds].map((kind) => LAYER_TITLES[kind]).join(' · ')
  const xPx = index * (GRAPH.nodeWidthPx + GRAPH.layerGapPx) + GRAPH.framePadPx
  const tops = [
    ...inLayer.map((node) => node.yPx),
    ...frames.filter((frame) => frame.xPx === xPx - GRAPH.framePadPx).map((frame) => frame.yPx),
  ]
  return {
    title: index > 1 && kinds.has('model') ? `${title} (depth ${index})` : title,
    xPx,
    yPx: Math.min(...tops) - GRAPH.titlePx,
  }
}

export function lineageGraph(input: GraphInput): GraphLayout {
  const layers = tableLayers(input.lineages)
  const dashboards = dashboardNodes(input.lineages, layers, input.columnLineage)
  const allNodes = [...tableNodes(input.lineages, layers), ...dashboards.nodes]
  const allBaseEdges = [...tableEdges(input.lineages), ...dashboards.edges]
  const connected = new Set([
    ...reachable(input.focusTable, allBaseEdges, true),
    ...reachable(input.focusTable, allBaseEdges, false),
  ])
  const nodes = allNodes.filter((node) => connected.has(node.id))
  const baseEdges = allBaseEdges.filter((edge) => connected.has(edge.from) && connected.has(edge.to))
  compactLayers(nodes)

  const edges = applyFocus(nodes, baseEdges, input)
  const placed = placeNodes(nodes, baseEdges)
  sizeFrames(placed.frames, nodes)
  const layerTitles = Array.from({ length: placed.layerCount }, (_, index) =>
    layerTitle(index, nodes, placed.frames),
  )
  return {
    nodes,
    edges,
    frames: placed.frames,
    layers: layerTitles,
    widthPx:
      Math.max(1, placed.layerCount) * (GRAPH.nodeWidthPx + GRAPH.layerGapPx) -
      GRAPH.layerGapPx +
      GRAPH.framePadPx * 2,
    heightPx: placed.maxBottom + GRAPH.framePadPx,
  }
}
