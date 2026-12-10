import type { MouseEvent } from 'react'
import { px, scatterPath, type PlotRect } from '@etlo/charts'
import { ChartTooltipFrame } from '~/components/ui/chart'
import { createChartHoverStore } from '~/features/dashboard/widgets/chart-hover-store'
import { OPACITY_TRANSITION } from '~/features/dashboard/widgets/chart-interaction'
import { seriesOpacity } from '~/features/dashboard/widgets/chart-series-visibility-store'
import { TooltipFacts } from '~/features/dashboard/widgets/chart-tooltip-content'
import {
  placePointLabels,
  scatterTooltip,
  type DrawnPoint,
  type ScatterPlot,
  type ScatterPoint,
  type ScatterSeries,
} from '~/features/dashboard/widgets/scatter'
import { textWidth } from '~/features/dashboard/text/text-fit'
import { useStore } from '~/lib/effect-store'
import { cn } from '~/lib/cn'

export const HOVER_RING_PX = 4
const DOT_FILL_OPACITY = 0.78
const POINT_LABEL_FONT_PX = 11
const POINT_LABEL_LINE_PX = 13
const POINT_LABEL_GAP_PX = 4

export interface ProjectedPoint {
  readonly point: ScatterPoint
  readonly series: ScatterSeries
  readonly seriesIndex: number
  readonly cx: number
  readonly cy: number
  readonly radiusPx: number
}

export function ScatterMarksLayer({
  dense,
  bySeries,
  projected,
  hoveredKey,
  pickable,
  onPointClick,
}: {
  dense: boolean
  bySeries: readonly { series: ScatterSeries; index: number; points: ProjectedPoint[] }[]
  projected: readonly ProjectedPoint[]
  hoveredKey: string | null
  pickable: boolean
  onPointClick?: (entry: ProjectedPoint, event: MouseEvent) => void
}) {
  if (dense) {
    return (
      <g>
        {bySeries.map(({ series, index, points }) => {
          const d = scatterPath(points)
          if (!d) return null
          return (
            <g
              key={series.key}
              data-slot="chart-point"
              data-series={index}
              opacity={seriesOpacity(series.key, hoveredKey)}
              style={OPACITY_TRANSITION}
              className={cn(pickable && 'cursor-pointer')}
            >
              <path
                data-slot="chart-point-dot"
                d={d}
                fill={`var(--color-${series.key})`}
                fillOpacity={DOT_FILL_OPACITY}
                stroke="var(--card)"
                strokeWidth={2}
                paintOrder="stroke"
              />
            </g>
          )
        })}
      </g>
    )
  }
  return (
    <g>
      {projected.map((entry) => (
        <g
          key={`${entry.series.key}-${entry.point.row}`}
          data-slot="chart-point"
          data-series={entry.seriesIndex}
          opacity={seriesOpacity(entry.series.key, hoveredKey)}
          style={OPACITY_TRANSITION}
          className={cn(pickable && 'cursor-pointer')}
          onClick={
            pickable && onPointClick
              ? (event) => {
                  event.stopPropagation()
                  onPointClick(entry, event)
                }
              : undefined
          }
        >
          <circle
            data-slot="chart-point-dot"
            cx={px(entry.cx)}
            cy={px(entry.cy)}
            r={px(entry.radiusPx)}
            fill={`var(--color-${entry.series.key})`}
            fillOpacity={DOT_FILL_OPACITY}
            stroke="var(--card)"
            strokeWidth={1}
          />
        </g>
      ))}
    </g>
  )
}

export function ScatterLabelsLayer({
  projected,
  plotRect,
  hoveredKey,
}: {
  projected: readonly ProjectedPoint[]
  plotRect: PlotRect
  hoveredKey: string | null
}) {
  const drawnForLabels: DrawnPoint[] = projected.map((p) => ({ point: p.point, cx: p.cx, cy: p.cy }))
  const labels = placePointLabels(drawnForLabels, {
    bounds: plotRect,
    textWidthPx: (text) => textWidth(text, POINT_LABEL_FONT_PX),
    lineHeightPx: POINT_LABEL_LINE_PX,
    gapPx: POINT_LABEL_GAP_PX,
  })
  if (labels.length === 0) return null
  const seriesOfPoint = new Map(projected.map((p) => [p.point, p.series]))
  return (
    <g className="pointer-events-none">
      {labels.map(({ point, x, y, anchor }) => (
        <text
          key={point.row}
          data-slot="chart-point-label"
          x={px(x)}
          y={px(y)}
          dy="0.355em"
          textAnchor={anchor}
          fontSize={POINT_LABEL_FONT_PX}
          stroke="var(--card)"
          strokeWidth={3}
          strokeLinejoin="round"
          paintOrder="stroke"
          opacity={seriesOpacity(seriesOfPoint.get(point)?.key ?? '', hoveredKey)}
          style={OPACITY_TRANSITION}
          className="fill-foreground"
        >
          {point.label}
        </text>
      ))}
    </g>
  )
}

export function ScatterHoverRing({
  hoverStore,
  projected,
  hoveredKey,
  clipPath,
}: {
  hoverStore: ReturnType<typeof createChartHoverStore<number>>
  projected: readonly ProjectedPoint[]
  hoveredKey: string | null
  clipPath?: string | undefined
}) {
  const hoveredIndex = useStore(hoverStore)
  const point = hoveredIndex !== null ? projected[hoveredIndex] : undefined
  if (!point) return null
  return (
    <g
      pointerEvents="none"
      clipPath={clipPath}
      opacity={seriesOpacity(point.series.key, hoveredKey)}
      style={OPACITY_TRANSITION}
    >
      <circle
        cx={px(point.cx)}
        cy={px(point.cy)}
        r={px(point.radiusPx + HOVER_RING_PX)}
        fill={`var(--color-${point.series.key})`}
        fillOpacity={0.2}
      />
      <circle
        data-slot="chart-point-dot"
        cx={px(point.cx)}
        cy={px(point.cy)}
        r={px(point.radiusPx)}
        fill={`var(--color-${point.series.key})`}
        fillOpacity={DOT_FILL_OPACITY}
        stroke="var(--card)"
        strokeWidth={1}
      />
    </g>
  )
}

export function ScatterHoverTooltip({
  hoverStore,
  projected,
  plot,
  currency,
}: {
  hoverStore: ReturnType<typeof createChartHoverStore<number>>
  projected: readonly ProjectedPoint[]
  plot: ScatterPlot
  currency: string | undefined
}) {
  const hoveredIndex = useStore(hoverStore)
  const point = hoveredIndex !== null ? projected[hoveredIndex] : undefined
  if (!point) return null
  return (
    <ChartTooltipFrame
      coordinate={{ x: point.cx, y: point.cy }}
      markRadiusPx={point.point.radius}
      className="min-w-40"
    >
      <TooltipFacts {...scatterTooltip(plot, point.series, point.point, currency)} />
    </ChartTooltipFrame>
  )
}
