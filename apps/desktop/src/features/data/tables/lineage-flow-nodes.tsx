import type { ComponentProps } from 'react'
import { ArrowRightIcon, type LucideIcon } from 'lucide-react'
import { DashboardIcon, LiveValueIcon, ModelIcon, TableIcon, WarningIcon } from '~/components/icons'
import { StatusDot } from '~/components/status-dot'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Card } from '~/components/ui/card'
import { FOCUS_RING } from '~/components/ui/focus'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { isFailing, tableHealth } from '~/features/data/database/stream-health'
import {
  GRAPH,
  rowAnchorPx,
  type GraphEdge,
  type GraphFrame,
  type GraphNode,
  type GraphNodeKind,
} from '~/features/data/tables/lineage-flow-graph'
import type { LineageTarget } from '~/features/data/tables/lineage-panel-model'
import { checkHealthBadgeInfo, modelNameOf } from '~/features/data/tables/model-checks-model'
import { QualifiedName } from '~/features/data/tables/table-row'
import type { Overview } from '~/lib/engine'
import { timeAgo } from '~/lib/format'
import { cn } from '~/lib/cn'

const KIND_ICON: Record<GraphNodeKind, LucideIcon> = {
  source: TableIcon,
  model: ModelIcon,
  widget: DashboardIcon,
  'live-value': LiveValueIcon,
}

const KIND_ICON_COLOR: Record<GraphNodeKind, string> = {
  source: 'text-chart-1',
  model: 'text-chart-4',
  widget: 'text-chart-2',
  'live-value': 'text-chart-3',
}

const EDGE_TONE = {
  dim: { stroke: 'stroke-border', fill: 'fill-border' },
  warning: { stroke: 'stroke-warning', fill: 'fill-warning' },
  active: { stroke: 'stroke-muted-foreground', fill: 'fill-muted-foreground' },
} as const

export interface NodeHealth {
  tone: ComponentProps<typeof StatusDot>['tone']
  label: string
}

function modelNodeHealth(nodeId: string, overview: Overview): NodeHealth | null {
  const modelName = modelNameOf(nodeId)
  if (!modelName) return null
  const status = overview.models.find((model) => model.name === modelName)
  if (!status) return null
  const badge = checkHealthBadgeInfo(status.checkStatus)
  if (status.checkStatus === 'blocked' && badge) {
    const label = status.heldLive
      ? `${badge.label} · serving last passing build`
      : `Checks ${badge.label.toLowerCase()} · built ${timeAgo(status.builtAt)}`
    return { tone: badge.tone, label }
  }
  if (status.error) return { tone: 'failed', label: status.error.split('\n')[0] ?? 'Model build failed' }
  if (badge) {
    return {
      tone: badge.tone,
      label: `Checks ${badge.label.toLowerCase()} · built ${timeAgo(status.builtAt)}`,
    }
  }
  return { tone: 'ok', label: `Built ${timeAgo(status.builtAt)} · healthy` }
}

function sourceNodeHealth(nodeId: string, overview: Overview): NodeHealth | null {
  for (const source of overview.sources) {
    const table = source.tables.find((entry) => entry.name === nodeId)
    if (!table) continue
    if (source.syncing) return { tone: 'syncing', label: 'Syncing now' }
    const health = tableHealth(source, table)
    if (health && isFailing(health)) {
      return { tone: 'warning', label: health.error ?? 'Last sync failed' }
    }
    return {
      tone: 'ok',
      label: source.syncedAt ? `Synced ${timeAgo(source.syncedAt)}` : 'Source ready',
    }
  }
  return null
}

export function nodeHealthOf(node: GraphNode, overview: Overview | undefined): NodeHealth | null {
  if (!overview) return null
  if (node.kind === 'model') return modelNodeHealth(node.id, overview)
  if (node.kind === 'source') return sourceNodeHealth(node.id, overview)
  return null
}

function edgePath(edge: GraphEdge, nodes: ReadonlyMap<string, GraphNode>): string | null {
  const from = nodes.get(edge.from)
  const to = nodes.get(edge.to)
  if (!from || !to) return null
  const x1 = from.xPx + GRAPH.nodeWidthPx
  const y1 = rowAnchorPx(from, edge.fromRow)
  const x2 = to.xPx
  const y2 = rowAnchorPx(to, edge.toRow)
  const bend = Math.max(42, (x2 - x1) * 0.48)
  return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`
}

function edgeToneKey(edge: GraphEdge): keyof typeof EDGE_TONE {
  if (!edge.lit) return 'dim'
  return edge.style === 'filter' ? 'warning' : 'active'
}

function EdgeLine({ edge, nodes }: { edge: GraphEdge; nodes: ReadonlyMap<string, GraphNode> }) {
  const path = edgePath(edge, nodes)
  const from = nodes.get(edge.from)
  const to = nodes.get(edge.to)
  if (!path || !from || !to) return null
  const tone = EDGE_TONE[edgeToneKey(edge)]
  const y1 = rowAnchorPx(from, edge.fromRow)
  const y2 = rowAnchorPx(to, edge.toRow)
  return (
    <>
      <path
        d={path}
        fill="none"
        className={cn(tone.stroke, 'transition-[stroke,opacity]')}
        strokeWidth={edge.lit ? 1.5 : 1.15}
        strokeDasharray={edge.style === 'filter' ? '5 4' : undefined}
        opacity={edge.lit ? 0.95 : 0.4}
      />
      {edge.lit && (
        <circle
          cx={from.xPx + GRAPH.nodeWidthPx}
          cy={y1}
          r={2.5}
          className={cn(tone.fill, 'transition-[fill,opacity]')}
        />
      )}
      <circle
        cx={to.xPx}
        cy={y2}
        r={edge.lit ? 2.75 : 2}
        className={cn(tone.fill, 'transition-[fill,opacity]')}
        opacity={edge.lit ? 1 : 0.45}
      />
    </>
  )
}

export function GraphEdges({
  edges,
  nodes,
}: {
  edges: readonly GraphEdge[]
  nodes: ReadonlyMap<string, GraphNode>
}) {
  const ordered = [...edges].sort((a, b) => Number(a.lit) - Number(b.lit))
  const seen = new Map<string, number>()
  return (
    <>
      {ordered.map((edge) => {
        const ends = `${edge.from}:${edge.fromRow ?? ''}:${edge.to}:${edge.toRow ?? ''}:${edge.style}`
        const nth = seen.get(ends) ?? 0
        seen.set(ends, nth + 1)
        return <EdgeLine key={`${ends}:${nth}`} edge={edge} nodes={nodes} />
      })}
    </>
  )
}

export function DashboardFrame({
  frame,
  onNavigate,
}: {
  frame: GraphFrame
  onNavigate: (target: LineageTarget) => void
}) {
  return (
    <div
      className="border-border bg-subtle absolute rounded-xl border border-dashed"
      style={{ left: frame.xPx, top: frame.yPx, width: frame.widthPx, height: frame.heightPx }}
    >
      <Button
        type="button"
        variant="plain"
        size="inline"
        className="absolute top-3 left-4 text-2xs"
        onClick={() => onNavigate({ kind: 'dashboard', id: frame.dashboardId })}
      >
        <DashboardIcon className="text-chart-2" />
        <span>{frame.title}</span>
      </Button>
    </div>
  )
}

function rowDotClass(style: 'projection' | 'filter', active: boolean): string {
  if (style === 'filter') return 'bg-warning'
  return active ? 'bg-primary' : 'bg-faint-foreground'
}

function NodeRows({
  node,
  selected,
  onSelectColumn,
}: {
  node: GraphNode
  selected: string | null
  onSelectColumn: (column: string | null) => void
}) {
  if (node.rows.length === 0) return null
  return (
    <div className={cn('border-divider border-t', !node.focus && 'bg-subtle')}>
      {node.rows.map((row, index) => {
        const active = node.focus && selected?.toLowerCase() === row.name.toLowerCase()
        const content = (
          <>
            <span className={cn('size-1.5 shrink-0 rounded-full', rowDotClass(row.style, active))} />
            <span className="min-w-0 flex-1 truncate text-xs leading-normal">{row.name}</span>
            {row.clauses.length > 0 && (
              <span className="flex shrink-0 items-center gap-1">
                {row.clauses.map((clause) => (
                  <Badge key={clause}>{clause}</Badge>
                ))}
              </span>
            )}
            {row.note && (
              <span className="text-muted-foreground shrink-0 text-2xs leading-normal tabular-nums">
                {row.note}
              </span>
            )}
          </>
        )
        const rowClass = cn(
          'flex w-full items-center gap-2 px-4 text-left',
          index > 0 && 'border-divider border-t',
          active && 'bg-primary/10 text-foreground font-medium',
        )
        return node.focus ? (
          <button
            key={row.name}
            type="button"
            className={cn(rowClass, FOCUS_RING, 'hover:bg-subtle focus-visible:ring-inset')}
            style={{ height: GRAPH.rowPx }}
            onClick={() => onSelectColumn(active ? null : row.name)}
          >
            {content}
          </button>
        ) : (
          <div key={row.name} className={rowClass} style={{ height: GRAPH.rowPx }}>
            {content}
          </div>
        )
      })}
    </div>
  )
}

function NodeHealthDot({ health }: { health: NodeHealth | null }) {
  if (!health) return null
  return (
    <Tooltip>
      <TooltipTrigger
        className={cn('-m-1 flex shrink-0 cursor-default items-center rounded-full p-1', FOCUS_RING)}
        aria-label={health.label}
      >
        <StatusDot tone={health.tone} />
      </TooltipTrigger>
      <TooltipContent>{health.label}</TooltipContent>
    </Tooltip>
  )
}

function NodeHeaderAction({
  node,
  selected,
  onSelectColumn,
}: {
  node: GraphNode
  selected: string | null
  onSelectColumn: (column: string | null) => void
}) {
  if (node.focus && selected) {
    return (
      <Button variant="ghost" size="xs" onClick={() => onSelectColumn(null)}>
        Reset
      </Button>
    )
  }
  if (node.badge) {
    return <Badge variant="outline">{node.badge}</Badge>
  }
  if (!node.focus && node.target) {
    return (
      <ArrowRightIcon className="text-muted-foreground size-3.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
    )
  }
  return null
}

function NodeTitle({ node, onNavigate }: { node: GraphNode; onNavigate: (target: LineageTarget) => void }) {
  const Icon = KIND_ICON[node.kind]
  const target = node.target
  const showDetail = node.detail !== null && node.kind !== 'widget'
  const isTable = node.kind === 'source' || node.kind === 'model'

  return (
    <button
      type="button"
      disabled={node.focus || !target}
      className={cn(
        'flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left disabled:cursor-default',
        FOCUS_RING,
      )}
      onClick={() => target && onNavigate(target)}
    >
      <Icon
        className={cn('size-3.5 shrink-0', node.focus ? 'text-foreground' : KIND_ICON_COLOR[node.kind])}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-xs font-medium">
          {isTable ? <QualifiedName name={node.label} /> : node.label}
        </span>
        {showDetail && <span className="text-muted-foreground truncate text-2xs">{node.detail}</span>}
      </span>
    </button>
  )
}

function isFilterOnlyNode(node: GraphNode): boolean {
  return !node.focus && node.rows.length > 0 && node.rows.every((row) => row.style === 'filter')
}

export function GraphNodeCard({
  node,
  selected,
  health,
  onSelectColumn,
  onNavigate,
}: {
  node: GraphNode
  selected: string | null
  health: NodeHealth | null
  onSelectColumn: (column: string | null) => void
  onNavigate: (target: LineageTarget) => void
}) {
  return (
    <Card
      data-lineage-focus={node.focus || undefined}
      className={cn(
        'group absolute gap-0 py-0 transition-opacity',
        node.focus ? 'ring-primary/45 ring-2' : 'hover:ring-faint-foreground',
        isFilterOnlyNode(node) && 'border border-dashed ring-0',
        !node.lit && 'opacity-50 hover:opacity-100',
      )}
      style={{ left: node.xPx, top: node.yPx, width: GRAPH.nodeWidthPx, height: node.heightPx }}
    >
      <div
        className={cn('flex w-full items-center gap-2 px-3', node.focus && 'bg-subtle')}
        style={{ height: GRAPH.headerPx }}
      >
        <NodeTitle node={node} onNavigate={onNavigate} />
        <NodeHealthDot health={health} />
        <NodeHeaderAction node={node} selected={selected} onSelectColumn={onSelectColumn} />
        {node.partial && (
          <WarningIcon className="text-warning-foreground size-3.5 shrink-0" aria-label="Partial lineage" />
        )}
      </div>
      <NodeRows node={node} selected={selected} onSelectColumn={onSelectColumn} />
    </Card>
  )
}
