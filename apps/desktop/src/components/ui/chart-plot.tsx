import * as React from 'react'
import {
  px,
  selectCategoryTicks,
  selectNumericTicks,
  type CategoryScale,
  type LinearScale,
  type PlotRect,
} from '@etlo/charts'
import { ChartTooltipBoundsProvider } from '~/components/ui/chart'
import { textWidth } from '~/features/dashboard/text/text-fit'
import { cn } from '~/lib/cn'

export interface PlotHoverCoord {
  readonly x: number
  readonly y: number
}

export interface PlotContextValue {
  readonly width: number
  readonly height: number
  readonly plot: PlotRect
  readonly xCategory: CategoryScale | null
  readonly xLinear: LinearScale | null
  readonly yLeft: LinearScale | null
  readonly yRight: LinearScale | null
}

const PlotContext = React.createContext<PlotContextValue | null>(null)
const PlotHoverContext = React.createContext<number | null>(null)

export function PlotProvider({
  value,
  hoveredRow,
  children,
}: {
  value: PlotContextValue
  hoveredRow: number | null
  children: React.ReactNode
}) {
  return (
    <PlotContext.Provider value={value}>
      <PlotHoverContext.Provider value={hoveredRow}>{children}</PlotHoverContext.Provider>
    </PlotContext.Provider>
  )
}

export function usePlotContext(): PlotContextValue | null {
  return React.useContext(PlotContext)
}

export function usePlotHoverRow(): number | null {
  return React.useContext(PlotHoverContext)
}

export function stepAxisIndex(current: number | null, count: number, key: string): number | null | undefined {
  if (count <= 0) return undefined
  const valid = current !== null && current >= 0 && current < count ? current : null
  if (key === 'Escape') return null
  if (key === 'ArrowRight' || key === 'ArrowDown') {
    return valid === null ? 0 : Math.min(count - 1, valid + 1)
  }
  if (key === 'ArrowLeft' || key === 'ArrowUp') {
    return valid === null ? count - 1 : Math.max(0, valid - 1)
  }
  return undefined
}

export function stepAxisEvent(
  current: number | null,
  count: number,
  event: { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean },
): number | null | undefined {
  if (event.altKey || event.ctrlKey || event.metaKey) return undefined
  return stepAxisIndex(current, count, event.key)
}

export function isKeyboardFocus(element: Element): boolean {
  try {
    return element.matches(':focus-visible')
  } catch {
    return false
  }
}

export function ChartPlotSurface({
  width,
  height,
  plot,
  className,
  tabIndex,
  ariaLabel,
  onMouseMove,
  onMouseLeave,
  onClick,
  onTouchStart,
  onTouchMove,
  onKeyDown,
  onFocus,
  onBlur,
  tooltip,
  children,
}: {
  width: number
  height: number
  plot?: PlotRect
  className?: string
  tabIndex?: number
  ariaLabel?: string
  onMouseMove?: React.MouseEventHandler<HTMLDivElement>
  onMouseLeave?: React.MouseEventHandler<HTMLDivElement>
  onClick?: React.MouseEventHandler<HTMLDivElement>
  onTouchStart?: React.TouchEventHandler<HTMLDivElement>
  onTouchMove?: React.TouchEventHandler<HTMLDivElement>
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>
  onFocus?: React.FocusEventHandler<HTMLDivElement>
  onBlur?: React.FocusEventHandler<HTMLDivElement>
  tooltip?: React.ReactNode
  children: React.ReactNode
}) {
  const focusable = tabIndex !== undefined || onKeyDown !== undefined
  const bounds = plot ? { top: plot.y, bottom: plot.y + plot.height } : null
  return (
    <div
      data-slot="chart-surface"
      role="application"
      aria-label={ariaLabel ?? 'Chart'}
      tabIndex={focusable ? (tabIndex ?? 0) : undefined}
      className={cn(
        'relative select-none',
        focusable && 'rounded-sm focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:outline-none',
        className,
      )}
      style={{ width, height }}
      onMouseMove={onMouseMove}
      onMouseLeave={onMouseLeave}
      onClick={onClick}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <svg
        data-slot="chart-svg"
        width={width}
        height={height}
        className="block overflow-visible outline-hidden"
      >
        {children}
      </svg>
      {tooltip && (
        <ChartTooltipBoundsProvider bounds={bounds}>
          <div className="pointer-events-none absolute inset-x-0 top-0 z-(--z-sticky)">{tooltip}</div>
        </ChartTooltipBoundsProvider>
      )}
    </div>
  )
}

export function PlotGrid({
  plot,
  yTicks,
  xTicks,
  yScale,
  xScale,
}: {
  plot: PlotRect
  yTicks?: readonly number[]
  xTicks?: readonly number[]
  yScale?: LinearScale | null
  xScale?: LinearScale | null
}) {
  const xEnd = px(plot.x + plot.width)
  const yEnd = px(plot.y + plot.height)
  return (
    <g>
      {yScale &&
        yTicks?.map((tick) => {
          const y = Math.round(yScale.map(tick)) + 0.5
          return (
            <line
              key={`y-${tick}`}
              data-slot="chart-grid"
              x1={px(plot.x)}
              x2={xEnd}
              y1={y}
              y2={y}
              className="stroke-chart-grid"
              strokeWidth={1}
            />
          )
        })}
      {xScale &&
        xTicks?.map((tick) => {
          const x = Math.round(xScale.map(tick)) + 0.5
          return (
            <line
              key={`x-${tick}`}
              data-slot="chart-grid"
              x1={x}
              x2={x}
              y1={px(plot.y)}
              y2={yEnd}
              className="stroke-chart-grid"
              strokeWidth={1}
            />
          )
        })}
    </g>
  )
}

const TICK_FONT_PX = 12
const AXIS_LABEL_SIZE_PX = 11
const X_TICK_OFFSET_PX = 22
const X_TITLE_OFFSET_PX = 42

export function PlotYAxis({
  plot,
  scale,
  side,
  format,
  axisLabel,
  widthPx,
}: {
  plot: PlotRect
  scale: LinearScale
  side: 'left' | 'right'
  format: (value: number) => string
  axisLabel?: string | undefined
  widthPx: number
}) {
  const isLeft = side === 'left'
  const tickX = px(isLeft ? plot.x - 8 : plot.x + plot.width + 8)
  const titleX = px(isLeft ? plot.x - widthPx + 12 : plot.x + plot.width + widthPx - 12)
  const titleY = px(plot.y + plot.height / 2)
  const labels = scale.ticks.map((tick) => format(tick))
  const ticks = selectNumericTicks({
    values: scale.ticks,
    labels,
    coordOf: scale.map,
    plotStartPx: plot.y,
    plotSpanPx: plot.height,
    minGapPx: 4,
    fontSizePx: TICK_FONT_PX,
    axis: 'vertical',
  })
  return (
    <g>
      {ticks.map((tick) => (
        <text
          key={tick.value}
          data-slot="chart-y-axis"
          x={tickX}
          y={px(tick.centerPx)}
          dy="0.355em"
          textAnchor={isLeft ? 'end' : 'start'}
          fontSize={TICK_FONT_PX}
          className="fill-chart-axis tabular-nums"
        >
          {tick.label}
        </text>
      ))}
      {axisLabel && (
        <text
          data-slot="chart-axis-title"
          x={titleX}
          y={titleY}
          textAnchor="middle"
          fontSize={AXIS_LABEL_SIZE_PX}
          transform={`rotate(${isLeft ? -90 : 90}, ${titleX}, ${titleY})`}
          className="fill-chart-axis"
        >
          {axisLabel}
        </text>
      )}
    </g>
  )
}

export function PlotXCategoryAxis({
  plot,
  labels,
  banded,
  axisLabel,
  minGapPx,
  measureWidthPx,
}: {
  plot: PlotRect
  labels: readonly string[]
  banded: boolean
  axisLabel?: string | undefined
  minGapPx?: number
  measureWidthPx?: (text: string, fontSizePx: number) => number
}) {
  const ctx = usePlotContext()
  const gapPx = minGapPx ?? (labels.length <= 8 ? 8 : 24)
  const leftOverflowPx = Math.max(0, plot.x - 4)
  const rightOverflowPx = ctx ? Math.max(0, ctx.width - (plot.x + plot.width)) : 0
  const ticks = selectCategoryTicks({
    labels,
    plotStartPx: plot.x,
    plotSpanPx: plot.width,
    banded,
    minGapPx: gapPx,
    fontSizePx: TICK_FONT_PX,
    leftOverflowPx,
    rightOverflowPx,
    measureWidthPx,
  })
  const tickY = px(plot.y + plot.height + X_TICK_OFFSET_PX)
  const titleY = px(plot.y + plot.height + X_TITLE_OFFSET_PX)
  return (
    <g>
      {ticks.map((tick) => (
        <text
          key={tick.index}
          data-slot="chart-x-axis"
          x={px(tick.centerPx)}
          y={tickY}
          textAnchor="middle"
          fontSize={TICK_FONT_PX}
          className="fill-chart-axis"
        >
          {tick.label}
        </text>
      ))}
      {axisLabel && (
        <text
          data-slot="chart-axis-title"
          x={px(plot.x + plot.width / 2)}
          y={titleY}
          textAnchor="middle"
          fontSize={AXIS_LABEL_SIZE_PX}
          className="fill-chart-axis"
        >
          {axisLabel}
        </text>
      )}
    </g>
  )
}

export function PlotXNumericAxis({
  plot,
  scale,
  format,
  axisLabel,
}: {
  plot: PlotRect
  scale: LinearScale
  format: (value: number) => string
  axisLabel?: string | undefined
}) {
  const ctx = usePlotContext()
  const leftOverflowPx = Math.min(Math.max(0, plot.x - 4), 16)
  const rightOverflowPx = ctx ? Math.max(0, ctx.width - (plot.x + plot.width)) : 0
  const labels = scale.ticks.map((tick) => format(tick))
  const ticks = selectNumericTicks({
    values: scale.ticks,
    labels,
    coordOf: scale.map,
    plotStartPx: plot.x,
    plotSpanPx: plot.width,
    minGapPx: 5,
    fontSizePx: TICK_FONT_PX,
    axis: 'horizontal',
    leftOverflowPx,
    rightOverflowPx,
    measureWidthPx: textWidth,
  })
  const tickY = px(plot.y + plot.height + X_TICK_OFFSET_PX)
  const titleY = px(plot.y + plot.height + X_TITLE_OFFSET_PX)
  return (
    <g>
      {ticks.map((tick) => (
        <text
          key={tick.value}
          data-slot="chart-x-axis"
          x={px(tick.centerPx)}
          y={tickY}
          textAnchor="middle"
          fontSize={TICK_FONT_PX}
          className="fill-chart-axis tabular-nums"
        >
          {tick.label}
        </text>
      ))}
      {axisLabel && (
        <text
          data-slot="chart-axis-title"
          x={px(plot.x + plot.width / 2)}
          y={titleY}
          textAnchor="middle"
          fontSize={AXIS_LABEL_SIZE_PX}
          className="fill-chart-axis"
        >
          {axisLabel}
        </text>
      )}
    </g>
  )
}

export { PlotReferenceLines, type PlotReferenceDef } from '~/components/ui/chart-reference-lines'

export function PlotAnimatedGroup({
  animate,
  durationMs,
  kind,
  origin,
  clipPath,
  children,
}: {
  animate: boolean
  durationMs: number
  kind: 'bar' | 'hbar' | 'line' | 'pop'
  animKey?: string
  origin?: string | undefined
  clipPath?: string | undefined
  children: React.ReactNode
}) {
  const className = animate ? `chart-${kind}-draw-in` : undefined
  const style = animate
    ? ({
        transformOrigin: origin,
        '--chart-draw-duration': `${durationMs}ms`,
      } as React.CSSProperties)
    : undefined
  const inner = (
    <g className={className} style={style}>
      {children}
    </g>
  )
  return clipPath ? <g clipPath={clipPath}>{inner}</g> : inner
}

export function PlotHoverCursor({
  plot,
  mode,
  xPx,
  bandWidthPx,
}: {
  plot: PlotRect
  mode: 'hairline' | 'band'
  xPx: number
  bandWidthPx?: number
}) {
  if (mode === 'band' && bandWidthPx !== undefined && bandWidthPx > 0) {
    return (
      <rect
        x={px(xPx - bandWidthPx / 2)}
        y={px(plot.y)}
        width={px(bandWidthPx)}
        height={px(plot.height)}
        rx={4}
        fill="var(--muted)"
        fillOpacity={0.35}
        pointerEvents="none"
      />
    )
  }
  const x = px(xPx)
  return (
    <line
      x1={x}
      x2={x}
      y1={px(plot.y)}
      y2={px(plot.y + plot.height)}
      stroke="var(--border)"
      strokeWidth={1}
      pointerEvents="none"
    />
  )
}
