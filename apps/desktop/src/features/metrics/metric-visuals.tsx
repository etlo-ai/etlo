import type { PointerEvent } from 'react'
import { ArrowDownRightIcon, ArrowRightIcon, ArrowUpRightIcon } from 'lucide-react'
import { DerivedIcon } from '~/components/icons'
import { Badge } from '~/components/ui/badge'
import { FOCUS_RING } from '~/components/ui/focus'
import { Skeleton } from '~/components/ui/skeleton'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { kpiChange, kpiTrendLabels } from '~/features/dashboard/widgets/kpi'
import {
  createKpiSparklineStore,
  nearestSparklineIndex,
  sparklinePath,
} from '~/features/dashboard/widgets/kpi-sparkline-store'
import {
  formatMetricValue,
  metricSparklinePoints,
  targetProgress,
  type MetricPulseData,
} from '~/features/metrics/metrics-model'
import { useElementSize } from '~/hooks/use-element-width'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { MetricDef } from '~/lib/engine'

const SPARK_PAD_PX = 3

export const CARD_BUTTON = cn(FOCUS_RING, 'text-left hover:ring-input-hover')

function tooltipShift(x: number, width: number): string {
  const ratio = width > 0 ? x / width : 0.5
  if (ratio < 0.25) return 'translate-x-0'
  if (ratio > 0.75) return '-translate-x-full'
  return '-translate-x-1/2'
}

function SparkTooltip({
  x,
  width,
  label,
  valueText,
}: {
  x: number
  width: number
  label: string | undefined
  valueText: string
}) {
  return (
    <span
      data-metric-spark-tooltip=""
      className={cn(
        POPUP_SURFACE,
        'pointer-events-none absolute -top-7 z-(--z-popup) flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-2xs whitespace-nowrap tabular-nums',
        tooltipShift(x, width),
      )}
      style={{ left: x }}
    >
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium">{valueText}</span>
    </span>
  )
}

function SparkMarker({
  active,
  rest,
  heightPx,
  color,
}: {
  active: { x: number; y: number } | undefined
  rest: { x: number; y: number } | undefined
  heightPx: number
  color: string
}) {
  if (active) {
    return (
      <>
        <line x1={active.x} x2={active.x} y1={0} y2={heightPx} stroke="var(--border)" strokeWidth={1} />
        <circle cx={active.x} cy={active.y} r={3} fill={color} stroke="var(--card)" strokeWidth={1.5} />
      </>
    )
  }
  return rest ? <circle cx={rest.x} cy={rest.y} r={2} fill={color} /> : null
}

function SparkSvg({
  points,
  width,
  heightPx,
  color,
  interactive,
  active,
  onMove,
  onLeave,
}: {
  points: ReturnType<typeof metricSparklinePoints>
  width: number
  heightPx: number
  color: string
  interactive: boolean
  active: { x: number; y: number } | undefined
  onMove: (event: PointerEvent<SVGSVGElement>) => void
  onLeave: () => void
}) {
  const line = sparklinePath(points)
  const rest = points.at(-1)
  return (
    <svg
      width={width}
      height={heightPx}
      viewBox={`0 0 ${width} ${heightPx}`}
      aria-hidden
      data-slot="metric-sparkline"
      className={cn('block overflow-visible', interactive && 'cursor-crosshair')}
      onPointerMove={interactive ? onMove : undefined}
      onPointerLeave={interactive ? onLeave : undefined}
    >
      <path
        d={line}
        fill="none"
        stroke={color}
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <SparkMarker active={active} rest={rest} heightPx={heightPx} color={color} />
    </svg>
  )
}

function SparkPlaceholder({
  hasTime,
  pending,
  showSkeleton,
  heightPx,
  className,
}: {
  hasTime: boolean
  pending: boolean
  showSkeleton: boolean
  heightPx: number
  className?: string
}) {
  if (!hasTime) {
    return (
      <span
        className={cn('text-muted-foreground flex w-full items-center text-xs', className)}
        style={{ height: heightPx }}
      >
        Overall value
      </span>
    )
  }
  if (pending) {
    return showSkeleton ? (
      <Skeleton className={cn('block w-full', className)} style={{ height: heightPx }} />
    ) : (
      <span aria-hidden className={cn('block w-full', className)} style={{ height: heightPx }} />
    )
  }
  return (
    <span className={cn('flex w-full items-center', className)} style={{ height: heightPx }}>
      <span className="bg-divider block h-px w-full" />
    </span>
  )
}

function activeSparkIndex(interactive: boolean, hovered: number | null, length: number): number | null {
  if (!interactive || hovered === null || hovered >= length) return null
  return hovered
}

function SparkPlot({
  metric,
  pulse,
  width,
  heightPx,
  color,
  interactive,
  hovered,
  onHover,
  onClear,
}: {
  metric: MetricDef
  pulse: MetricPulseData
  width: number
  heightPx: number
  color: string
  interactive: boolean
  hovered: number | null
  onHover: (index: number) => void
  onClear: () => void
}) {
  const values = pulse.completeBucketSeries
  const points = metricSparklinePoints(values, width, heightPx, SPARK_PAD_PX)
  const activeIndex = activeSparkIndex(interactive, hovered, points.length)
  const active = activeIndex === null ? undefined : points[activeIndex]
  const labels = kpiTrendLabels(pulse.seriesPeriods.map((label, i) => ({ label, value: values[i] ?? 0 })))

  function handlePointerMove(event: PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    onHover(nearestSparklineIndex(event.clientX - rect.left, width, SPARK_PAD_PX, values.length))
  }

  return (
    <>
      {active && activeIndex !== null && (
        <SparkTooltip
          x={active.x}
          width={width}
          label={labels[activeIndex] ?? undefined}
          valueText={formatMetricValue(metric, values[activeIndex] ?? null)}
        />
      )}
      <SparkSvg
        points={points}
        width={width}
        heightPx={heightPx}
        color={color}
        interactive={interactive}
        active={active}
        onMove={handlePointerMove}
        onLeave={onClear}
      />
    </>
  )
}

export function MetricSpark({
  metric,
  pulse,
  pending,
  showSkeleton,
  hasTime,
  color = 'var(--chart-1)',
  heightPx = 32,
  interactive = true,
  className,
}: {
  metric: MetricDef
  pulse: MetricPulseData
  pending: boolean
  showSkeleton: boolean
  hasTime: boolean
  color?: string
  heightPx?: number
  interactive?: boolean
  className?: string
}) {
  const [ref, size] = useElementSize()
  const scrub = useLocalStore(createKpiSparklineStore)
  const hovered = useStore(scrub)

  if (!hasTime || pending || pulse.completeBucketSeries.length < 2) {
    return (
      <SparkPlaceholder
        hasTime={hasTime}
        pending={pending}
        showSkeleton={showSkeleton}
        heightPx={heightPx}
        className={className}
      />
    )
  }

  return (
    <span ref={ref} className={cn('relative block w-full', className)} style={{ height: heightPx }}>
      {size.width > 0 && (
        <SparkPlot
          metric={metric}
          pulse={pulse}
          width={size.width}
          heightPx={heightPx}
          color={color}
          interactive={interactive}
          hovered={hovered}
          onHover={scrub.hover}
          onClear={scrub.clear}
        />
      )}
    </span>
  )
}

const TONE_CLASS = {
  good: 'text-success-foreground',
  bad: 'text-destructive-foreground',
  flat: 'text-muted-foreground',
} as const

export function metricChange(metric: MetricDef, pulse: MetricPulseData) {
  return kpiChange(pulse.value, pulse.previous, {
    format: metric.format,
    lowerIsBetter: metric.lowerIsBetter,
  })
}

export function MetricDelta({ metric, pulse }: { metric: MetricDef; pulse: MetricPulseData }) {
  const change = metricChange(metric, pulse)
  if (!change) return <span className="text-muted-foreground text-xs">—</span>
  const Icon =
    change.direction > 0 ? ArrowUpRightIcon : change.direction < 0 ? ArrowDownRightIcon : ArrowRightIcon
  return (
    <span
      className={cn(
        'inline-flex items-center gap-0.5 text-xs font-medium tabular-nums',
        TONE_CLASS[change.tone],
      )}
    >
      <Icon className="size-3" />
      {change.text}
    </span>
  )
}

export function TargetNote({
  metric,
  pulse,
  hasTime,
}: {
  metric: MetricDef
  pulse: MetricPulseData
  hasTime: boolean
}) {
  const target = targetProgress(metric, pulse, hasTime)
  if (!target) return null
  return (
    <span
      className={cn(
        'shrink-0 text-xs tabular-nums',
        target.hit ? 'text-success-foreground' : 'text-muted-foreground',
      )}
    >
      {Math.round(target.share * 100)}% of target
    </span>
  )
}

export function DerivedBadge({ compact = false }: { compact?: boolean }) {
  if (!compact) {
    return (
      <Badge>
        <DerivedIcon />
        Derived
      </Badge>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge aria-label="Derived" />}>
        <DerivedIcon />
      </TooltipTrigger>
      <TooltipContent>Derived from other metrics</TooltipContent>
    </Tooltip>
  )
}

export function CategoryDot({ color }: { color: string }) {
  return <span aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ background: color }} />
}

export function PulseSkeleton({ show, className }: { show: boolean; className: string }) {
  return show ? <Skeleton className={className} /> : <span aria-hidden className={cn('block', className)} />
}
