import type { PointerEvent } from 'react'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { resolveColor } from '~/features/dashboard/widgets/chart-series'
import { kpiTrendLabels, SPARKLINE_MIN_WIDTH, type KpiTrendPoint } from '~/features/dashboard/widgets/kpi'
import {
  createKpiSparklineStore,
  nearestSparklineIndex,
  sparklineBox,
  sparklinePath,
  sparklinePoints,
  type SparklineBox,
  type SparklinePoint,
} from '~/features/dashboard/widgets/kpi-sparkline-store'
import { useElementSize } from '~/hooks/use-element-width'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { WidgetDef } from '~/lib/engine'
import { cn } from '~/lib/cn'

interface KpiSparklineProps {
  widget: WidgetDef
  trend: readonly KpiTrendPoint[]
  widthPx: number
  formatValueText: (value: number) => string
  inEditor?: boolean
}

function tooltipPlacement(x: number, width: number): string {
  if (width <= 0) return '-translate-x-1/2'
  const ratio = x / width
  if (ratio < 0.25) return 'translate-x-0'
  if (ratio > 0.75) return '-translate-x-full'
  return '-translate-x-1/2'
}

function SparklineTooltip({
  x,
  width,
  label,
  valueText,
}: {
  x: number
  width: number
  label: string | null
  valueText: string
}) {
  return (
    <div
      data-kpi-sparkline-tooltip=""
      className={cn(
        POPUP_SURFACE,
        'pointer-events-none absolute -top-7 z-(--z-sticky) flex items-center gap-1.5 rounded-md px-2 py-1 text-xs whitespace-nowrap tabular-nums',
        tooltipPlacement(x, width),
      )}
      style={{ left: x }}
    >
      {label && <span className="text-muted-foreground">{label}</span>}
      <span className="font-medium">{valueText}</span>
    </div>
  )
}

function SparklineDot({
  activePoint,
  restingPoint,
  color,
}: {
  activePoint: SparklinePoint | undefined
  restingPoint: SparklinePoint | undefined
  color: string
}) {
  if (activePoint) {
    return (
      <circle
        data-kpi-sparkline-dot=""
        cx={activePoint.x}
        cy={activePoint.y}
        r={3}
        fill={color}
        stroke="var(--card)"
        strokeWidth={1.5}
      />
    )
  }
  if (!restingPoint) return null
  return <circle cx={restingPoint.x} cy={restingPoint.y} r={2.5} fill={color} />
}

function activeSparklineDetail(
  trend: readonly KpiTrendPoint[],
  points: readonly SparklinePoint[],
  activeIndex: number | null,
) {
  if (activeIndex === null) return null
  const point = points[activeIndex]
  const item = trend[activeIndex]
  if (!point || !item) return null
  const label = kpiTrendLabels(trend)[activeIndex] ?? null
  return { point, item, label }
}

function SparklineCanvas({
  width,
  box,
  color,
  trend,
  formatValueText,
  inEditor,
}: {
  width: number
  box: SparklineBox
  color: string
  trend: readonly KpiTrendPoint[]
  formatValueText: (value: number) => string
  inEditor: boolean
}) {
  const scrubStore = useLocalStore(createKpiSparklineStore)
  const hovered = useStore(scrubStore)
  const activeIndex = !inEditor && hovered !== null && hovered < trend.length ? hovered : null
  const points = sparklinePoints(
    trend.map((point) => point.value),
    width,
    box.heightPx,
    box.paddingPx,
  )
  const active = activeSparklineDetail(trend, points, activeIndex)

  function handlePointerMove(event: PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    scrubStore.hover(nearestSparklineIndex(event.clientX - rect.left, width, box.paddingPx, trend.length))
  }

  return (
    <>
      {active && (
        <SparklineTooltip
          x={active.point.x}
          width={width}
          label={active.label}
          valueText={formatValueText(active.item.value)}
        />
      )}
      <svg
        data-slot="kpi-sparkline"
        width={width}
        height={box.heightPx}
        viewBox={`0 0 ${width} ${box.heightPx}`}
        className={cn('block overflow-visible', !inEditor && 'pointer-events-auto cursor-crosshair')}
        onPointerMove={inEditor ? undefined : handlePointerMove}
        onPointerLeave={inEditor ? undefined : scrubStore.clear}
      >
        {active && (
          <line
            x1={active.point.x}
            x2={active.point.x}
            y1={box.paddingPx}
            y2={box.heightPx - box.paddingPx}
            stroke="var(--border)"
            strokeWidth={1}
          />
        )}
        <path
          d={sparklinePath(points)}
          fill="none"
          stroke={color}
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <SparklineDot activePoint={active?.point} restingPoint={points.at(-1)} color={color} />
      </svg>
    </>
  )
}

export function KpiSparkline({
  widget,
  trend,
  widthPx,
  formatValueText,
  inEditor = false,
}: KpiSparklineProps) {
  const [ref, room] = useElementSize()
  const readable = widthPx >= SPARKLINE_MIN_WIDTH
  const box = readable ? sparklineBox(room.height) : null
  const color = resolveColor(widget.columns?.value?.color, 0)

  return (
    <div ref={ref} className={cn('relative min-h-0 w-full shrink', readable ? '-mb-2 basis-10' : 'basis-0')}>
      {box && (
        <SparklineCanvas
          width={widthPx}
          box={box}
          color={color}
          trend={trend}
          formatValueText={formatValueText}
          inEditor={inEditor}
        />
      )}
    </div>
  )
}
