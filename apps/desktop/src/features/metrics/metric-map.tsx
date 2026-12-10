import { ArrowRightIcon, MaximizeIcon, MinusIcon, PlusIcon } from 'lucide-react'
import { GroupLabel } from '~/components/group-label'
import { DashboardIcon, ModelIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { createGraphViewportStore, VIEW_VARIABLE } from '~/features/data/tables/lineage-viewport-store'
import { QualifiedName } from '~/features/data/tables/table-row'
import {
  buildMetricMap,
  connectedMapNodes,
  MAP_NODE_WIDTH_PX,
  mapEdgePath,
  mapNodeHeightPx,
  nodeAnchorY,
  type ColumnVerticalBand,
  type MetricMapNode,
  type PlacedMapNode,
} from '~/features/metrics/metric-map-layout'
import { categoryColor, formatMetricValue, metricTimeOf } from '~/features/metrics/metrics-model'
import { metricsViewStore } from '~/features/metrics/metrics-store'
import { CARD_BUTTON, CategoryDot, MetricDelta, PulseSkeleton } from '~/features/metrics/metric-visuals'
import { useMetricPulse } from '~/features/metrics/use-metric-pulse'
import { cn } from '~/lib/cn'
import { useLocalStore, useSelector } from '~/lib/effect-store'
import type { MetricCatalog, MetricDef, MetricTimeInfo, Overview } from '~/lib/engine'

const AT_ZOOM = `var(${VIEW_VARIABLE.zoom}, 1)`
const PANNED_X = `var(${VIEW_VARIABLE.x}, 0px)`
const PANNED_Y = `var(${VIEW_VARIABLE.y}, 0px)`
const MIN_CANVAS_HEIGHT_PX = 440
const MAX_CANVAS_HEIGHT_PX = 600
const CANVAS_PAD_Y_PX = 72

function MetricMapNodeContent({
  metric,
  time,
  color,
}: {
  metric: MetricDef
  time: MetricTimeInfo
  color: string
}) {
  const { pulse, pending, showSkeleton } = useMetricPulse(metric, time)
  return (
    <span className="flex w-full flex-col gap-1 px-(--card-spacing)">
      <span className="flex items-center gap-1.5 text-xs">
        <CategoryDot color={color} />
        <span className="truncate">{metric.label}</span>
      </span>
      <span className="flex items-center justify-between gap-1">
        {pending ? (
          <PulseSkeleton show={showSkeleton} className="h-4 w-14" />
        ) : (
          <>
            <span className="text-ui font-medium tabular-nums">
              {formatMetricValue(metric, pulse.value, true)}
            </span>
            <MetricDelta metric={metric} pulse={pulse} />
          </>
        )}
      </span>
    </span>
  )
}

function ResourceNodeContent({ node }: { node: Extract<MetricMapNode, { kind: 'model' | 'dashboard' }> }) {
  const isModel = node.kind === 'model'
  const Icon = isModel ? ModelIcon : DashboardIcon
  return (
    <span className="flex w-full items-center gap-1.5 px-(--card-spacing) text-xs">
      <Icon className={cn('size-3.5 shrink-0', isModel ? 'text-chart-4' : 'text-chart-2')} />
      <span className="min-w-0 flex-1 truncate">
        {isModel ? <QualifiedName name={`models.${node.name}`} /> : node.name}
      </span>
      <ArrowRightIcon className="text-muted-foreground size-3 shrink-0 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />
    </span>
  )
}

function MapNodeCard({
  placed,
  catalog,
  categories,
  lit,
  onOpenMetric,
  onOpenTable,
  onOpenDashboard,
}: {
  placed: PlacedMapNode
  catalog: MetricCatalog
  categories: readonly string[]
  lit: boolean | null
  onOpenMetric: (metricId: string) => void
  onOpenTable: (table: string) => void
  onOpenDashboard: (dashboardId: string) => void
}) {
  const { node } = placed
  const label = node.kind === 'metric' ? node.metric.label : node.name
  function handleClick() {
    if (node.kind === 'metric') onOpenMetric(node.metric.id)
    else if (node.kind === 'model') onOpenTable(`models.${node.name}`)
    else onOpenDashboard(node.dashboardId)
  }
  return (
    <Card
      size="sm"
      render={
        <button
          type="button"
          aria-label={label}
          onPointerEnter={() => metricsViewStore.hoverMapNode(node.id)}
          onPointerLeave={() => metricsViewStore.hoverMapNode(null)}
          onClick={handleClick}
        />
      }
      className={cn(
        CARD_BUTTON,
        'group absolute justify-center transition-opacity',
        lit === false && 'opacity-35 hover:opacity-100',
      )}
      style={{ left: placed.x, top: placed.y, width: MAP_NODE_WIDTH_PX, height: mapNodeHeightPx(node) }}
    >
      {node.kind === 'metric' ? (
        <MetricMapNodeContent
          metric={node.metric}
          time={metricTimeOf(catalog, node.metric.id)}
          color={categoryColor(categories, node.metric.category)}
        />
      ) : (
        <ResourceNodeContent node={node} />
      )}
    </Card>
  )
}

function MapEdgeLine({
  a,
  b,
  columnBands,
  on,
  dimmed,
}: {
  a: PlacedMapNode
  b: PlacedMapNode
  columnBands: readonly ColumnVerticalBand[]
  on: boolean
  dimmed: boolean
}) {
  const strokeClass = on ? 'stroke-primary' : 'stroke-border'
  const fillClass = on ? 'fill-primary' : 'fill-border'
  const y1 = nodeAnchorY(a)
  const y2 = nodeAnchorY(b)
  return (
    <>
      <path
        d={mapEdgePath(a, b, columnBands)}
        fill="none"
        className={cn(strokeClass, 'transition-[stroke,opacity]')}
        strokeWidth={on ? 1.75 : 1.15}
        opacity={dimmed ? 0.35 : on ? 0.95 : 0.7}
      />
      {on && <circle cx={a.x + MAP_NODE_WIDTH_PX} cy={y1} r={2.5} className={fillClass} />}
      <circle
        cx={b.x}
        cy={y2}
        r={on ? 2.75 : 2}
        className={cn(fillClass, 'transition-[fill,opacity]')}
        opacity={dimmed ? 0.35 : on ? 1 : 0.65}
      />
    </>
  )
}

function MapEdges({
  edges,
  positions,
  columnBands,
  focus,
  lit,
}: {
  edges: readonly [string, string][]
  positions: ReadonlyMap<string, PlacedMapNode>
  columnBands: readonly ColumnVerticalBand[]
  focus: string | null
  lit: ReadonlySet<string>
}) {
  const isLit = (from: string, to: string) => focus !== null && lit.has(from) && lit.has(to)
  const ordered = [...edges].sort(
    ([aFrom, aTo], [bFrom, bTo]) => Number(isLit(aFrom, aTo)) - Number(isLit(bFrom, bTo)),
  )
  return (
    <svg className="pointer-events-none absolute inset-0 size-full overflow-visible">
      {ordered.map(([from, to]) => {
        const a = positions.get(from)
        const b = positions.get(to)
        if (!a || !b) return null
        const on = isLit(from, to)
        return (
          <MapEdgeLine
            key={`${from}>${to}`}
            a={a}
            b={b}
            columnBands={columnBands}
            on={on}
            dimmed={focus !== null && !on}
          />
        )
      })}
    </svg>
  )
}

function MapZoomControls({ viewport }: { viewport: ReturnType<typeof createGraphViewportStore> }) {
  const zoom = useSelector(viewport, (state) => state.zoom)
  return (
    <div
      className={cn(
        POPUP_SURFACE,
        'absolute end-3 bottom-3 z-(--z-sticky) flex items-center gap-0.5 rounded-md p-0.5',
      )}
    >
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Zoom out"
        tooltip="Zoom out"
        onClick={viewport.zoomOut}
      >
        <MinusIcon />
      </Button>
      <span className="text-muted-foreground w-9 text-center text-2xs tabular-nums">
        {Math.round(zoom * 100)}%
      </span>
      <Button variant="ghost" size="icon-sm" aria-label="Zoom in" tooltip="Zoom in" onClick={viewport.zoomIn}>
        <PlusIcon />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Fit the graph"
        tooltip="Fit the graph"
        onClick={viewport.fit}
      >
        <MaximizeIcon />
      </Button>
    </div>
  )
}

function MapTopBar({
  categories,
  shownCategories,
}: {
  categories: readonly string[]
  shownCategories: readonly string[]
}) {
  return (
    <PanelHeader className="min-h-11 justify-between gap-x-3">
      <div className="flex items-baseline gap-2">
        <span className="font-heading text-sm font-medium">Metric flow</span>
        <span className="text-muted-foreground hidden text-xs sm:inline">
          Hover to trace, drag to pan, scroll to zoom
        </span>
      </div>
      {shownCategories.length > 0 && (
        <span className="text-muted-foreground flex flex-wrap items-center gap-3 text-xs">
          {shownCategories.map((category) => (
            <span key={category} className="flex items-center gap-1.5">
              <CategoryDot color={categoryColor(categories, category)} />
              {category}
            </span>
          ))}
        </span>
      )}
    </PanelHeader>
  )
}

export function MetricMap({
  metrics,
  catalog,
  dashboards,
  categories,
  onOpenMetric,
  onOpenTable,
  onOpenDashboard,
}: {
  metrics: readonly MetricDef[]
  catalog: MetricCatalog
  dashboards: Overview['dashboards']
  categories: readonly string[]
  onOpenMetric: (metricId: string) => void
  onOpenTable: (table: string) => void
  onOpenDashboard: (dashboardId: string) => void
}) {
  const hoveredId = useSelector(metricsViewStore, (state) => state.mapHoveredId)
  const viewport = useLocalStore(createGraphViewportStore)
  const layout = buildMetricMap(metrics, catalog.readers, dashboards)
  const lit = connectedMapNodes(layout.edges, hoveredId)
  const positions = new Map(layout.placed.map((entry) => [entry.node.id, entry]))
  const shownCategories = [
    ...new Set(metrics.map((metric) => metric.category?.trim() || 'Uncategorized')),
  ].sort((a, b) => categories.indexOf(a) - categories.indexOf(b))
  const frameHeightPx = Math.max(
    MIN_CANVAS_HEIGHT_PX,
    Math.min(MAX_CANVAS_HEIGHT_PX, layout.heightPx + CANVAS_PAD_Y_PX),
  )

  return (
    <Panel>
      <MapTopBar categories={categories} shownCategories={shownCategories} />
      <div className="relative" style={{ height: frameHeightPx }}>
        <div
          ref={viewport.watch}
          className="relative size-full cursor-grab touch-none overflow-hidden [background-image:radial-gradient(var(--color-border)_1px,transparent_1px)] [background-size:18px_18px] select-none active:cursor-grabbing"
          style={{ backgroundPosition: `${PANNED_X} ${PANNED_Y}` }}
        >
          <div
            data-lineage-canvas
            className="absolute top-0 left-0 origin-top-left"
            style={{
              width: layout.widthPx,
              height: layout.heightPx,
              translate: `${PANNED_X} ${PANNED_Y}`,
              scale: AT_ZOOM,
            }}
          >
            {layout.columns.map((column) => (
              <div key={column.kind} className="absolute top-0" style={{ left: column.x }}>
                <GroupLabel>{column.label}</GroupLabel>
              </div>
            ))}
            <MapEdges
              edges={layout.edges}
              positions={positions}
              columnBands={layout.columnBands}
              focus={hoveredId}
              lit={lit}
            />
            {layout.placed.map((entry) => (
              <MapNodeCard
                key={entry.node.id}
                placed={entry}
                catalog={catalog}
                categories={categories}
                lit={hoveredId === null ? null : lit.has(entry.node.id)}
                onOpenMetric={onOpenMetric}
                onOpenTable={onOpenTable}
                onOpenDashboard={onOpenDashboard}
              />
            ))}
          </div>
        </div>
        <MapZoomControls viewport={viewport} />
      </div>
    </Panel>
  )
}
