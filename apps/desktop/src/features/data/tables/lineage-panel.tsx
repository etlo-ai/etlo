import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { MaximizeIcon, MinusIcon, PlusIcon, XIcon } from 'lucide-react'
import { CopyIcon, WarningIcon } from '~/components/icons'
import { StatusDot } from '~/components/status-dot'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Panel } from '~/components/ui/panel'
import { Skeleton } from '~/components/ui/skeleton'
import { Spinner } from '~/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { GRAPH, lineageGraph } from '~/features/data/tables/lineage-flow-graph'
import {
  DashboardFrame,
  GraphEdges,
  GraphNodeCard,
  nodeHealthOf,
} from '~/features/data/tables/lineage-flow-nodes'
import {
  lineageHasTable,
  selectableLineageColumns,
  type LineageTarget,
} from '~/features/data/tables/lineage-panel-model'
import { bandAroundFocus, graphInView } from '~/features/data/tables/lineage-flow-viewport'
import {
  createGraphViewportStore,
  sameBand,
  VIEW_VARIABLE,
} from '~/features/data/tables/lineage-viewport-store'
import { PartialLineageNotice } from '~/features/data/tables/lineage-sections'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import { useLocalStore, useSelector } from '~/lib/effect-store'
import { client, type LineageResult, type Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { cn } from '~/lib/cn'

const projectLineage = { queryKey: queryKeys.lineage.project, queryFn: client.projectLineage }

export const projectLineageAhead = projectLineage

export interface LineagePanelProps {
  table: string
  column: string | null
  gridColumns?: readonly { name: string }[]
  onSelectColumn: (column: string | null) => void
  onNavigate: (target: LineageTarget) => void
}

function InlineSqlExpression({ expression }: { expression: string }) {
  const lines = useHighlightedCode(expression, 'sql')
  return (
    <Tooltip>
      <TooltipTrigger render={<code className="min-w-0 flex-1 truncate font-mono text-2xs" />}>
        {lines[0] ?? expression}
      </TooltipTrigger>
      <TooltipContent className="max-w-lg font-mono break-words whitespace-pre-wrap">
        {expression}
      </TooltipContent>
    </Tooltip>
  )
}

function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

function downstreamParts(lineage: LineageResult): string[] {
  const { models, widgets, liveValues } = lineage.downstream
  return [
    models.length > 0 ? pluralize(models.length, 'model') : null,
    widgets.length > 0 ? pluralize(widgets.length, 'widget') : null,
    liveValues.length > 0 ? pluralize(liveValues.length, 'live value') : null,
  ].filter((part): part is string => part !== null)
}

function columnTraceSummary(lineage: LineageResult): string {
  const upstream = lineage.upstream.projection.length
  const filters = lineage.upstream.filters.length
  const left = [
    upstream > 0 ? `${upstream} src` : null,
    filters > 0 ? pluralize(filters, 'filter') : null,
  ].filter((part): part is string => part !== null)
  const right = downstreamParts(lineage)
  return `${left.length > 0 ? left.join(' · ') : 'expr'} → ${right.length > 0 ? right.join(' · ') : 'unused'}`
}

function tableTraceSummary(lineage: LineageResult): string {
  const upTables = lineage.upstream.tables.length
  const right = downstreamParts(lineage)
  const left = upTables > 0 ? pluralize(upTables, 'upstream table') : 'Source origin'
  return `${left} → ${right.length > 0 ? right.join(' · ') : 'no downstream readers'}`
}

function LineageTopBar({
  column,
  fetching,
  onClearColumn,
}: {
  column: string | null
  fetching: boolean
  onClearColumn: () => void
}) {
  return (
    // Chromium: backdrop-filter on a child breaks nested border-radius clipping (rounded frame inside SidebarPane), leaving square corners behind the radius.
    <div className="bg-background text-muted-foreground border-divider flex h-11 shrink-0 items-center gap-3 border-b px-4 text-xs">
      <span className="text-foreground shrink-0 font-medium">Pipeline flow</span>

      <div className="hidden items-center gap-1.5 text-2xs sm:flex">
        <Badge variant="outline">
          <span className="flex">
            <svg width="14" height="6" aria-hidden="true">
              <line x1="0" y1="3" x2="14" y2="3" className="stroke-muted-foreground" strokeWidth="1.5" />
            </svg>
          </span>
          Projection
        </Badge>
        <Badge variant="outline">
          <span className="flex">
            <svg width="14" height="6" aria-hidden="true">
              <line
                x1="0"
                y1="3"
                x2="14"
                y2="3"
                className="stroke-warning"
                strokeWidth="1.5"
                strokeDasharray="4 3"
              />
            </svg>
          </span>
          Filter / Join
        </Badge>
        <Badge variant="outline" className="hidden lg:inline-flex">
          <span className="flex items-center gap-1">
            <StatusDot tone="ok" />
            <StatusDot tone="warning" />
            <StatusDot tone="failed" />
          </span>
          Node health
        </Badge>
      </div>

      <div className="ms-auto flex items-center gap-2">
        {fetching && <Spinner className="text-muted-foreground size-3.5" />}
        {column && (
          <Button variant="secondary" size="xs" onClick={onClearColumn}>
            Focused: <span className="font-mono">{column}</span>
            <XIcon data-icon="inline-end" />
          </Button>
        )}
      </div>
    </div>
  )
}

function LineageExpressionBar({
  table,
  column,
  tableLineage,
  columnLineage,
}: {
  table: string
  column: string | null
  tableLineage: LineageResult
  columnLineage: LineageResult | null
}) {
  const expression = columnLineage?.expression ?? null
  return (
    <div
      className={cn(
        'border-divider flex h-10 shrink-0 items-center gap-3 border-b px-4 text-xs',
        column ? 'bg-code' : 'bg-subtle',
      )}
    >
      {column ? (
        <>
          <Badge variant="outline" mono>
            SQL
          </Badge>
          {expression ? (
            <InlineSqlExpression expression={expression} />
          ) : (
            <span className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-2xs">
              {table}.{column}
            </span>
          )}
          {columnLineage && (
            <span className="text-muted-foreground hidden shrink-0 font-mono text-2xs md:inline">
              {columnTraceSummary(columnLineage)}
            </span>
          )}
          {expression && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Copy SQL expression"
              tooltip="Copy SQL expression"
              onClick={() => void navigator.clipboard.writeText(expression)}
            >
              <CopyIcon />
            </Button>
          )}
        </>
      ) : (
        <>
          <span className="text-muted-foreground truncate">
            Click any column in <span className="text-foreground font-mono">{table}</span> to inspect its SQL
            expression &amp; blast radius
          </span>
          <span className="text-muted-foreground ms-auto hidden shrink-0 font-mono text-2xs sm:inline">
            {tableTraceSummary(tableLineage)}
          </span>
        </>
      )}
    </div>
  )
}

const SKELETON_DELAY_MS = 150

function LineageSkeleton() {
  const show = useDelayedFlag(true, SKELETON_DELAY_MS)
  if (!show) return null
  return (
    <div className="flex gap-20 p-6">
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className="flex flex-col gap-3">
          <Skeleton className="h-3 w-20" />
          <Skeleton className="h-12 w-56" />
          <Skeleton className="h-12 w-56" />
        </div>
      ))}
    </div>
  )
}

const AT_ZOOM = `var(${VIEW_VARIABLE.zoom}, 1)`
const PANNED_X = `var(${VIEW_VARIABLE.x}, 0px)`
const PANNED_Y = `var(${VIEW_VARIABLE.y}, 0px)`

function GraphZoomControls({ viewport }: { viewport: ReturnType<typeof createGraphViewportStore> }) {
  const zoom = useSelector(viewport, (state) => state.zoom)
  return (
    <div className="bg-background absolute end-3 bottom-3 z-(--z-sticky) flex items-center gap-0.5 rounded-md border p-0.5">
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

function LineageGraphCanvas({
  graph,
  column,
  overview,
  onSelectColumn,
  onNavigate,
}: {
  graph: ReturnType<typeof lineageGraph>
  column: string | null
  overview: Overview | undefined
  onSelectColumn: (column: string | null) => void
  onNavigate: (target: LineageTarget) => void
}) {
  const viewport = useLocalStore(createGraphViewportStore)
  const { watch } = viewport
  const band = useSelector(viewport, (state) => state.band, sameBand)
  const inView = graphInView(graph, band ?? bandAroundFocus(graph.nodes))
  const byId = new Map(graph.nodes.map((node) => [node.id, node]))
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={watch}
        className="relative min-h-0 flex-1 cursor-grab touch-none overflow-hidden [background-image:radial-gradient(var(--color-border)_1px,transparent_1px)] [background-size:18px_18px] select-none active:cursor-grabbing"
        style={{ backgroundPosition: `${PANNED_X} ${PANNED_Y}` }}
      >
        <div
          data-lineage-canvas
          className="absolute top-0 left-0 origin-top-left"
          style={{
            width: graph.widthPx,
            height: graph.heightPx,
            translate: `${PANNED_X} ${PANNED_Y}`,
            scale: AT_ZOOM,
          }}
        >
          {graph.layers.map((layer) => (
            <div
              key={layer.xPx}
              className="text-muted-foreground absolute flex items-start truncate text-xs font-medium"
              style={{ left: layer.xPx, top: layer.yPx, width: GRAPH.nodeWidthPx, height: GRAPH.titlePx }}
            >
              {layer.title}
            </div>
          ))}
          {inView.frames.map((frame) => (
            <DashboardFrame key={frame.dashboardId} frame={frame} onNavigate={onNavigate} />
          ))}
          <svg
            className="pointer-events-none absolute inset-0 overflow-visible"
            width={graph.widthPx}
            height={graph.heightPx}
          >
            <GraphEdges edges={inView.edges} nodes={byId} />
          </svg>
          {inView.nodes.map((node) => (
            <GraphNodeCard
              key={node.id}
              node={node}
              selected={column}
              health={nodeHealthOf(node, overview)}
              onSelectColumn={onSelectColumn}
              onNavigate={onNavigate}
            />
          ))}
        </div>
      </div>
      <GraphZoomControls viewport={viewport} />
    </div>
  )
}

function LineageProblem({ message }: { message: string }) {
  return (
    <div className="p-6">
      <Alert variant="destructive" role="alert">
        <WarningIcon />
        <AlertDescription>{message}</AlertDescription>
      </Alert>
    </div>
  )
}

function columnLineageOf(table: string, lineage: LineageResult | undefined): LineageResult | null {
  return lineage?.target.table === table && lineage.target.column !== null ? lineage : null
}

function isLineageOfColumn(lineage: LineageResult | null, column: string | null): lineage is LineageResult {
  return column !== null && lineage?.target.column?.toLowerCase() === column.toLowerCase()
}

function useColumnLineage(table: string, column: string | null) {
  const focused = useQuery({
    queryKey: queryKeys.lineage.of(table, column ?? undefined),
    queryFn: () => client.tableLineage(table, column ?? undefined),
    enabled: column !== null,
    placeholderData: keepPreviousData,
  })
  if (column === null) return { error: null, last: null, fetching: false }
  return { error: focused.error, last: columnLineageOf(table, focused.data), fetching: focused.isFetching }
}

export function LineagePanel(props: LineagePanelProps) {
  const project = useQuery({
    ...projectLineage,
    refetchOnMount: (query) => (lineageHasTable(query.state.data, props.table) ? false : 'always'),
  })
  const focused = useColumnLineage(props.table, props.column)
  if (!project.data) {
    return project.error ? <LineageProblem message={project.error.message} /> : <LineageSkeleton />
  }
  if (focused.error) return <LineageProblem message={focused.error.message} />
  return (
    <LineageFlow
      {...props}
      tables={project.data.tables}
      refreshing={project.isFetching}
      lastColumnLineage={focused.last}
      tracing={focused.fetching}
    />
  )
}

function LineageFlow({
  table,
  column,
  gridColumns,
  onSelectColumn,
  onNavigate,
  tables,
  refreshing,
  lastColumnLineage,
  tracing,
}: LineagePanelProps & {
  tables: readonly LineageResult[]
  refreshing: boolean
  lastColumnLineage: LineageResult | null
  tracing: boolean
}) {
  const overview = useQuery({ queryKey: queryKeys.overview, queryFn: () => client.overview() })
  const lineages = new Map(tables.map((each) => [each.target.table, each]))
  const tableLineage = lineages.get(table)
  if (!tableLineage && refreshing) return <LineageSkeleton />
  if (!tableLineage) return <LineageProblem message={`${table} is not a table of this project.`} />

  const columnLineage = isLineageOfColumn(lastColumnLineage, column) ? lastColumnLineage : null
  const shown = columnLineage ?? tableLineage
  const graph = lineageGraph({
    lineages,
    focusTable: table,
    focusColumns: selectableLineageColumns(gridColumns, tableLineage.columns, column),
    columnLineage: lastColumnLineage,
  })

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-6">
      {shown.partial && <PartialLineageNotice nodes={shown.partialNodes} onNavigate={onNavigate} />}

      <Panel className="bg-subtle min-h-0 flex-1">
        <LineageTopBar column={column} fetching={tracing} onClearColumn={() => onSelectColumn(null)} />
        <LineageExpressionBar
          table={table}
          column={column}
          tableLineage={tableLineage}
          columnLineage={columnLineage}
        />
        <LineageGraphCanvas
          key={table}
          graph={graph}
          column={column}
          overview={overview.data}
          onSelectColumn={onSelectColumn}
          onNavigate={onNavigate}
        />
      </Panel>
    </div>
  )
}
