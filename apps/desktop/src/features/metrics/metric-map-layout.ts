import { isDerivedMetricDef } from '~/features/metrics/metrics-model'
import type { MetricDef, Overview, Reader } from '~/lib/engine'

type MapColumnKind = 'models' | 'metrics' | 'derived' | 'dashboards'

export type MetricMapNode =
  | { id: string; column: 'models'; kind: 'model'; name: string }
  | { id: string; column: 'metrics' | 'derived'; kind: 'metric'; metric: MetricDef }
  | { id: string; column: 'dashboards'; kind: 'dashboard'; name: string; dashboardId: string }

export interface PlacedMapNode {
  node: MetricMapNode
  columnIndex: number
  x: number
  y: number
}

export interface ColumnVerticalBand {
  topY: number
  bottomY: number
}

export interface MetricMapLayout {
  columns: { kind: MapColumnKind; label: string; x: number }[]
  columnBands: ColumnVerticalBand[]
  placed: PlacedMapNode[]
  edges: [string, string][]
  widthPx: number
  heightPx: number
}

const COLUMN_PITCH_PX = 300
export const MAP_NODE_WIDTH_PX = 236
const ROW_PITCH_PX = 80
const MAP_TOP_PX = 36
const METRIC_NODE_HEIGHT_PX = 64
const OTHER_NODE_HEIGHT_PX = 42
const METRIC_ANCHOR_Y_PX = METRIC_NODE_HEIGHT_PX / 2
const OTHER_ANCHOR_Y_PX = OTHER_NODE_HEIGHT_PX / 2
const SKIP_LANE_MARGIN_PX = 58

const COLUMN_SPECS: readonly { kind: MapColumnKind; label: string }[] = [
  { kind: 'models', label: 'Models' },
  { kind: 'metrics', label: 'Metrics' },
  { kind: 'derived', label: 'Derived' },
  { kind: 'dashboards', label: 'Dashboards' },
]

function addMetricToGraph(
  metric: MetricDef,
  metricReaders: readonly Reader[],
  nodes: MetricMapNode[],
  edges: [string, string][],
  modelNames: Set<string>,
  dashboardIds: Set<string>,
) {
  if (isDerivedMetricDef(metric)) {
    nodes.push({ id: `metric:${metric.id}`, column: 'derived', kind: 'metric', metric })
    for (const leg of Object.values(metric.metrics)) edges.push([`metric:${leg}`, `metric:${metric.id}`])
  } else {
    nodes.push({ id: `metric:${metric.id}`, column: 'metrics', kind: 'metric', metric })
    modelNames.add(metric.model)
    edges.push([`model:${metric.model}`, `metric:${metric.id}`])
  }
  for (const reader of metricReaders) {
    if (reader.kind !== 'dashboard') continue
    dashboardIds.add(reader.id)
    edges.push([`metric:${metric.id}`, `dash:${reader.id}`])
  }
}

function collectMapGraph(
  metrics: readonly MetricDef[],
  readers: Readonly<Record<string, Reader[]>>,
  dashboards: readonly Pick<Overview['dashboards'][number], 'id' | 'title'>[],
) {
  const nodes: MetricMapNode[] = []
  const edges: [string, string][] = []
  const modelNames = new Set<string>()
  const dashboardIds = new Set<string>()
  for (const metric of metrics) {
    addMetricToGraph(metric, readers[metric.id] ?? [], nodes, edges, modelNames, dashboardIds)
  }
  for (const name of [...modelNames].sort()) {
    nodes.push({ id: `model:${name}`, column: 'models', kind: 'model', name })
  }
  for (const id of [...dashboardIds].sort()) {
    const title = dashboards.find((dashboard) => dashboard.id === id)?.title ?? id
    nodes.push({ id: `dash:${id}`, column: 'dashboards', kind: 'dashboard', name: title, dashboardId: id })
  }
  return { nodes, edges }
}

export function mapNodeHeightPx(node: MetricMapNode): number {
  return node.kind === 'metric' ? METRIC_NODE_HEIGHT_PX : OTHER_NODE_HEIGHT_PX
}

export function nodeAnchorY(placed: PlacedMapNode): number {
  return placed.y + (placed.node.kind === 'metric' ? METRIC_ANCHOR_Y_PX : OTHER_ANCHOR_Y_PX)
}

function computeColumnBands(placed: readonly PlacedMapNode[], count: number): ColumnVerticalBand[] {
  return Array.from({ length: count }, (_, index) => {
    const inCol = placed.filter((entry) => entry.columnIndex === index)
    if (inCol.length === 0) return { topY: 0, bottomY: 0 }
    const topY = Math.min(...inCol.map((entry) => entry.y))
    const bottomY = Math.max(...inCol.map((entry) => entry.y + mapNodeHeightPx(entry.node)))
    return { topY, bottomY }
  })
}

export function buildMetricMap(
  metrics: readonly MetricDef[],
  readers: Readonly<Record<string, Reader[]>>,
  dashboards: readonly Pick<Overview['dashboards'][number], 'id' | 'title'>[],
): MetricMapLayout {
  const { nodes, edges } = collectMapGraph(metrics, readers, dashboards)
  const populated = COLUMN_SPECS.map((spec) => ({
    ...spec,
    nodes: nodes.filter((node) => node.column === spec.kind),
  })).filter((entry) => entry.nodes.length > 0)
  const tallest = Math.max(1, ...populated.map((entry) => entry.nodes.length))
  const columns = populated.map((entry, index) => ({
    kind: entry.kind,
    label: entry.label,
    x: index * COLUMN_PITCH_PX,
  }))
  const placed: PlacedMapNode[] = populated.flatMap((entry, columnIndex) => {
    const offset = ((tallest - entry.nodes.length) * ROW_PITCH_PX) / 2
    return entry.nodes.map((node, row) => ({
      node,
      columnIndex,
      x: columnIndex * COLUMN_PITCH_PX,
      y: MAP_TOP_PX + offset + row * ROW_PITCH_PX,
    }))
  })
  const columnBands = computeColumnBands(placed, populated.length)
  const widthPx =
    populated.length === 0 ? MAP_NODE_WIDTH_PX : (populated.length - 1) * COLUMN_PITCH_PX + MAP_NODE_WIDTH_PX
  return {
    columns,
    columnBands,
    placed,
    edges,
    widthPx,
    heightPx: MAP_TOP_PX + tallest * ROW_PITCH_PX + 12,
  }
}

function skippedColumnObstruction(
  a: PlacedMapNode,
  b: PlacedMapNode,
  columnBands: readonly ColumnVerticalBand[],
): ColumnVerticalBand | null {
  if (b.columnIndex - a.columnIndex <= 1) return null
  const midY = (nodeAnchorY(a) + nodeAnchorY(b)) / 2
  const middle = columnBands.slice(a.columnIndex + 1, b.columnIndex)
  const topY = Math.min(...middle.map((band) => band.topY))
  const bottomY = Math.max(...middle.map((band) => band.bottomY))
  if (midY < topY - 8 || midY > bottomY + 8) return null
  return { topY, bottomY }
}

export function mapEdgePath(
  a: PlacedMapNode,
  b: PlacedMapNode,
  columnBands: readonly ColumnVerticalBand[],
): string {
  const x1 = a.x + MAP_NODE_WIDTH_PX
  const y1 = nodeAnchorY(a)
  const x2 = b.x
  const y2 = nodeAnchorY(b)
  const blocked = skippedColumnObstruction(a, b, columnBands)
  if (!blocked) {
    const mid = (x1 + x2) / 2
    return `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`
  }
  const midBand = (blocked.topY + blocked.bottomY) / 2
  const laneY = y1 <= midBand ? blocked.topY - SKIP_LANE_MARGIN_PX : blocked.bottomY + SKIP_LANE_MARGIN_PX
  const spanX = x2 - x1
  const c1x = x1 + spanX * 0.28
  const c2x = x1 + spanX * 0.72
  return `M ${x1} ${y1} C ${c1x} ${laneY}, ${c2x} ${laneY}, ${x2} ${y2}`
}

export function connectedMapNodes(edges: readonly [string, string][], start: string | null): Set<string> {
  const seen = new Set<string>()
  if (start === null) return seen
  for (const direction of [0, 1] as const) {
    const queue = [start]
    while (queue.length > 0) {
      const current = queue.shift()
      if (current === undefined) continue
      seen.add(current)
      for (const edge of edges) {
        const [from, to] = direction === 0 ? edge : [edge[1], edge[0]]
        if (from === current && !seen.has(to)) queue.push(to)
      }
    }
  }
  return seen
}
