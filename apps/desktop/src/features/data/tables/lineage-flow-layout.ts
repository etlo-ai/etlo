import type { LineageTarget } from '~/features/data/tables/lineage-panel-model'

export type GraphNodeKind = 'source' | 'model' | 'widget' | 'live-value'
export type GraphEdgeStyle = 'projection' | 'filter'

export interface GraphRow {
  name: string
  style: GraphEdgeStyle
  note: string | null
  clauses: readonly string[]
}

export interface GraphNode {
  id: string
  kind: GraphNodeKind
  label: string
  detail: string | null
  badge: string | null
  target: LineageTarget | null
  partial: boolean
  layer: number
  lit: boolean
  focus: boolean
  rows: GraphRow[]
  xPx: number
  yPx: number
  heightPx: number
}

export interface GraphEdge {
  from: string
  fromRow: string | null
  to: string
  toRow: string | null
  style: GraphEdgeStyle
  lit: boolean
}

export interface GraphFrame {
  dashboardId: string
  title: string
  xPx: number
  yPx: number
  widthPx: number
  heightPx: number
}

export interface GraphLayout {
  nodes: GraphNode[]
  edges: GraphEdge[]
  frames: GraphFrame[]
  layers: { title: string; xPx: number; yPx: number }[]
  widthPx: number
  heightPx: number
}

export const GRAPH = {
  nodeWidthPx: 236,
  layerGapPx: 76,
  headerPx: 46,
  rowPx: 28,
  borderPx: 2,
  rowsBorderPx: 1,
  nodeGapPx: 14,
  frameGapPx: 40,
  framePadPx: 14,
  frameHeaderPx: 28,
  topPx: 38,
  titlePx: 22,
}

function nodeHeight(node: GraphNode): number {
  return (
    GRAPH.borderPx +
    GRAPH.headerPx +
    (node.rows.length > 0 ? GRAPH.rowsBorderPx + node.rows.length * GRAPH.rowPx : 0)
  )
}

function baseNodeHeight(node: GraphNode): number {
  return node.focus ? nodeHeight(node) : GRAPH.borderPx + GRAPH.headerPx
}

function orderLayer(layer: GraphNode[], edges: readonly GraphEdge[], placed: ReadonlyMap<string, number>) {
  const weight = (node: GraphNode) => {
    const rows = edges.filter((edge) => edge.to === node.id).map((edge) => placed.get(edge.from) ?? 0)
    return rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + row, 0) / rows.length
  }
  return layer
    .map((node) => ({ node, weight: weight(node) }))
    .sort(
      (a, b) =>
        (a.node.detail ?? '').localeCompare(b.node.detail ?? '') * (a.node.kind === 'widget' ? 1 : 0) ||
        a.weight - b.weight ||
        a.node.label.localeCompare(b.node.label),
    )
    .map((entry) => entry.node)
}

function stackLayer(
  layer: GraphNode[],
  xPx: number,
  frames: GraphFrame[],
  heightOf: (node: GraphNode) => number,
) {
  let yPx = 0
  let dashboard: string | null = null
  for (const node of layer) {
    const group = node.kind === 'widget' && node.target?.kind === 'dashboard' ? node.target.id : null
    if (group !== null && group !== dashboard) {
      yPx += frames.length > 0 && dashboard !== null ? GRAPH.frameGapPx : GRAPH.frameGapPx - GRAPH.nodeGapPx
      frames.push({ dashboardId: group, title: node.detail ?? group, xPx, yPx, widthPx: 0, heightPx: 0 })
      dashboard = group
    }
    node.xPx = xPx
    node.yPx = yPx
    node.heightPx = heightOf(node)
    yPx += node.heightPx + GRAPH.nodeGapPx
  }
  return Math.max(0, yPx - GRAPH.nodeGapPx)
}

export function placeNodes(nodes: GraphNode[], orderEdges: readonly GraphEdge[]) {
  const layerCount = Math.max(0, ...nodes.map((node) => node.layer)) + 1
  const placed = new Map<string, number>()
  const frames: GraphFrame[] = []
  const baseHeights: number[] = []
  const layers: GraphNode[][] = []
  for (let index = 0; index < layerCount; index++) {
    const layer = orderLayer(
      nodes.filter((node) => node.layer === index),
      orderEdges,
      placed,
    )
    layer.forEach((node, row) => placed.set(node.id, row))
    layers.push(layer)
    const xPx = index * (GRAPH.nodeWidthPx + GRAPH.layerGapPx) + GRAPH.framePadPx
    baseHeights.push(stackLayer(layer, xPx, [], baseNodeHeight))
    stackLayer(layer, xPx, frames, nodeHeight)
  }
  const baseTallest = Math.max(0, ...baseHeights)
  let maxBottom = 0
  layers.forEach((layer, index) => {
    const shift = GRAPH.topPx + Math.max(0, (baseTallest - (baseHeights[index] ?? 0)) / 2)
    for (const node of layer) {
      node.yPx += shift
      const bottom = node.yPx + node.heightPx
      if (bottom > maxBottom) maxBottom = bottom
    }
    for (const frame of frames) if (layer[0] && frame.xPx === layer[0].xPx) frame.yPx += shift
  })
  return { frames, maxBottom, layerCount }
}

export function sizeFrames(frames: GraphFrame[], nodes: readonly GraphNode[]) {
  for (const frame of frames) {
    const members = nodes.filter(
      (node) =>
        node.kind === 'widget' && node.target?.kind === 'dashboard' && node.target.id === frame.dashboardId,
    )
    const bottom = Math.max(...members.map((node) => node.yPx + node.heightPx))
    const top = Math.min(...members.map((node) => node.yPx))
    frame.xPx -= GRAPH.framePadPx
    frame.yPx = top - GRAPH.framePadPx - GRAPH.frameHeaderPx
    frame.widthPx = GRAPH.nodeWidthPx + GRAPH.framePadPx * 2
    frame.heightPx = bottom - top + GRAPH.framePadPx * 2 + GRAPH.frameHeaderPx
  }
}

export function rowAnchorPx(node: GraphNode, row: string | null): number {
  const borderTop = GRAPH.borderPx / 2
  const index =
    row === null ? -1 : node.rows.findIndex((entry) => entry.name.toLowerCase() === row.toLowerCase())
  if (index < 0) return node.yPx + borderTop + GRAPH.headerPx / 2
  return node.yPx + borderTop + GRAPH.headerPx + GRAPH.rowsBorderPx + index * GRAPH.rowPx + GRAPH.rowPx / 2
}
