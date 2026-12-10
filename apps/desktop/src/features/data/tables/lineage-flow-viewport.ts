import {
  rowAnchorPx,
  type GraphEdge,
  type GraphFrame,
  type GraphLayout,
  type GraphNode,
} from '~/features/data/tables/lineage-flow-layout'

export interface GraphBand {
  topPx: number
  bottomPx: number
}

const BAND_STEP_PX = 200
const BAND_OVERSCAN_PX = 200
const UNMEASURED_HEIGHT_PX = 1000

export function bandOf(scrollTopPx: number, heightPx: number): GraphBand {
  const topPx = Math.floor((scrollTopPx - BAND_OVERSCAN_PX) / BAND_STEP_PX) * BAND_STEP_PX
  const bottomPx = Math.ceil((scrollTopPx + heightPx + BAND_OVERSCAN_PX) / BAND_STEP_PX) * BAND_STEP_PX
  return { topPx, bottomPx }
}

export function bandAroundFocus(nodes: readonly GraphNode[]): GraphBand {
  const focus = nodes.find((node) => node.focus)
  const centerPx = focus ? focus.yPx + focus.heightPx / 2 : UNMEASURED_HEIGHT_PX / 2
  return bandOf(centerPx - UNMEASURED_HEIGHT_PX / 2, UNMEASURED_HEIGHT_PX)
}

const crosses = (band: GraphBand, topPx: number, bottomPx: number) =>
  bottomPx >= band.topPx && topPx <= band.bottomPx

function edgeCrosses(band: GraphBand, edge: GraphEdge, nodes: ReadonlyMap<string, GraphNode>): boolean {
  const from = nodes.get(edge.from)
  const to = nodes.get(edge.to)
  if (!from || !to) return false
  const fromPx = rowAnchorPx(from, edge.fromRow)
  const toPx = rowAnchorPx(to, edge.toRow)
  return crosses(band, Math.min(fromPx, toPx), Math.max(fromPx, toPx))
}

export interface GraphInView {
  nodes: GraphNode[]
  edges: GraphEdge[]
  frames: GraphFrame[]
}

export function graphInView(graph: GraphLayout, band: GraphBand): GraphInView {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  return {
    nodes: graph.nodes.filter((node) => crosses(band, node.yPx, node.yPx + node.heightPx)),
    edges: graph.edges.filter((edge) => edgeCrosses(band, edge, byId)),
    frames: graph.frames.filter((frame) => crosses(band, frame.yPx, frame.yPx + frame.heightPx)),
  }
}
