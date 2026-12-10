import { useId, type KeyboardEvent, type MouseEvent } from 'react'
import { computePlotRect, createLinearScale, hitTestScatter, px } from '@etlo/charts'
import { ChartContainer, ChartLegendContent, useChartSize } from '~/components/ui/chart'
import {
  ChartPlotSurface,
  PlotAnimatedGroup,
  PlotGrid,
  PlotProvider,
  PlotReferenceLines,
  PlotXNumericAxis,
  PlotYAxis,
  stepAxisEvent,
} from '~/components/ui/chart-plot'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { useChartAnimates } from '~/features/dashboard/widgets/chart-animation'
import { createChartHoverStore } from '~/features/dashboard/widgets/chart-hover-store'
import {
  chartConfig,
  chartLegendSlots,
  legendLayoutProps,
  legendPayload,
  useSeriesVisibility,
} from '~/features/dashboard/widgets/chart-interaction'
import { valueDomain, type Result, type ValueDomain } from '~/features/dashboard/widgets/chart-series'
import { tickStyle } from '~/features/dashboard/widgets/print-style'
import {
  DOT_R,
  MAX_BUBBLE_R,
  scatterPick,
  scatterPlot,
  seriesPick,
  type ScatterAxis,
  type ScatterPlot,
  type ScatterSeries,
} from '~/features/dashboard/widgets/scatter'
import {
  HOVER_RING_PX,
  ScatterHoverRing,
  ScatterHoverTooltip,
  ScatterLabelsLayer,
  ScatterMarksLayer,
  type ProjectedPoint,
} from '~/features/dashboard/widgets/scatter-layers'
import { useLocalStore } from '~/lib/effect-store'
import type { WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { WidgetEmpty } from '~/features/dashboard/widgets/widget-empty'

const FIT_DATA: ValueDomain = ['auto', 'auto']
const X_AXIS_HEIGHT_PX = 46
const Y_AXIS_WIDTH_PX = 68
const DENSE_POINT_THRESHOLD = 400

const clickPoint = (event: MouseEvent) => ({ x: event.clientX, y: event.clientY })

interface ScatterWidgetProps {
  widget: WidgetDef
  result: Result
  currency?: string
  syncedColors?: ReadonlyMap<string, string>
  onPick?: (pick: ChartPick) => void
  inEditor?: boolean
}

export function ScatterWidget(props: ScatterWidgetProps) {
  const plot = scatterPlot(props.widget, props.result, props.syncedColors)
  if (plot.series.length === 0) return <WidgetEmpty />
  return <ScatterWidgetBody {...props} plot={plot} />
}

function scatterLegend(
  plot: ScatterPlot,
  position: WidgetDef['legend'],
  legendProps: ReturnType<typeof useSeriesVisibility>['legendProps'],
) {
  if (!plot.split || position === 'none') return undefined
  return (
    <ChartLegendContent
      payload={legendPayload(plot.series)}
      {...legendLayoutProps(position)}
      {...legendProps}
    />
  )
}

function axisExtent(values: readonly number[]): [number, number] {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const v of values) {
    if (v < min) min = v
    if (v > max) max = v
  }
  return [Number.isFinite(min) ? min : 0, Number.isFinite(max) ? max : 1]
}

function seriesExtents(seriesList: readonly ScatterSeries[]) {
  const xs: number[] = []
  const ys: number[] = []
  for (const series of seriesList) {
    for (const pt of series.points) {
      xs.push(pt.x)
      ys.push(pt.y)
    }
  }
  const [xMin, xMax] = axisExtent(xs)
  const [yMin, yMax] = axisExtent(ys)
  return { xMin, xMax, yMin, yMax }
}

function projectSeriesPoints(
  visibleSeries: readonly { series: ScatterSeries; index: number }[],
  xScale: ReturnType<typeof createLinearScale>,
  yScale: ReturnType<typeof createLinearScale>,
) {
  const projected: ProjectedPoint[] = []
  const bySeries: { series: ScatterSeries; index: number; points: ProjectedPoint[] }[] = []
  for (const { series, index } of visibleSeries) {
    const items: ProjectedPoint[] = []
    for (const point of series.points) {
      const cx = xScale.map(point.x)
      const cy = yScale.map(point.y)
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue
      const entry: ProjectedPoint = { point, series, seriesIndex: index, cx, cy, radiusPx: point.radius }
      projected.push(entry)
      items.push(entry)
    }
    bySeries.push({ series, index, points: items })
  }
  return { projected, bySeries }
}

interface ScatterCanvasProps {
  widget: WidgetDef
  result: Result
  plot: ScatterPlot
  visibleSeries: readonly { series: ScatterSeries; index: number }[]
  hoveredKey: string | null
  currency?: string
  animate: boolean
  durationMs: number
  onPick?: (pick: ChartPick) => void
}

function buildScatterScales(
  widget: WidgetDef,
  plot: ScatterPlot,
  visibleSeries: readonly { series: ScatterSeries; index: number }[],
  plotRect: ReturnType<typeof computePlotRect>,
) {
  const edgePx = plot.size ? MAX_BUBBLE_R : DOT_R + HOVER_RING_PX
  const extents = seriesExtents(visibleSeries.map((item) => item.series))
  const yDomain = valueDomain(widget.yAxis, 'auto')
  const xScale = createLinearScale({
    dataMin: extents.xMin,
    dataMax: extents.xMax,
    rangeStartPx: plotRect.x,
    rangeEndPx: plotRect.x + plotRect.width,
    domain: FIT_DATA,
    paddingPx: { start: edgePx, end: edgePx },
  })
  const yScale = createLinearScale({
    dataMin: extents.yMin,
    dataMax: extents.yMax,
    rangeStartPx: plotRect.y + plotRect.height,
    rangeEndPx: plotRect.y,
    domain: yDomain ?? FIT_DATA,
    paddingPx: { start: edgePx, end: edgePx },
  })
  return { xScale, yScale, clipped: yDomain !== undefined }
}

function scatterGridRect(
  plotRect: ReturnType<typeof computePlotRect>,
  xScale: ReturnType<typeof createLinearScale>,
  yScale: ReturnType<typeof createLinearScale>,
): ReturnType<typeof computePlotRect> {
  const xFirst = xScale.ticks[0]
  const xLast = xScale.ticks[xScale.ticks.length - 1]
  const yFirst = yScale.ticks[0]
  const yLast = yScale.ticks[yScale.ticks.length - 1]
  const x0 =
    xFirst !== undefined && xLast !== undefined ? Math.min(xScale.map(xFirst), xScale.map(xLast)) : plotRect.x
  const x1 =
    xFirst !== undefined && xLast !== undefined
      ? Math.max(xScale.map(xFirst), xScale.map(xLast))
      : plotRect.x + plotRect.width
  const y0 =
    yFirst !== undefined && yLast !== undefined ? Math.min(yScale.map(yFirst), yScale.map(yLast)) : plotRect.y
  const y1 =
    yFirst !== undefined && yLast !== undefined
      ? Math.max(yScale.map(yFirst), yScale.map(yLast))
      : plotRect.y + plotRect.height
  return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) }
}

function insidePlotY(point: ProjectedPoint, plotRect: ReturnType<typeof computePlotRect>): boolean {
  return point.cy >= plotRect.y && point.cy <= plotRect.y + plotRect.height
}

function scatterRefX(
  value: string | number,
  xScale: ReturnType<typeof createLinearScale>,
): number | undefined {
  if (typeof value === 'string' && value.trim() === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) return undefined
  const [min, max] = xScale.domain
  if (min === max) return n === min ? xScale.map(n) : undefined
  if (n < min || n > max) return undefined
  return xScale.map(n)
}

function hitScatterAt(
  clientX: number,
  clientY: number,
  rect: DOMRect,
  plotRect: ReturnType<typeof computePlotRect>,
  clipped: boolean,
  points: readonly ProjectedPoint[],
): number | null {
  const x = clientX - rect.left
  const y = clientY - rect.top
  if (clipped && (y < plotRect.y || y > plotRect.y + plotRect.height)) return null
  return hitTestScatter(x, y, points)
}

function axisLabelText(override: string | undefined, fallback: string): string {
  return (override ?? fallback).trim()
}

function resolveScatterPointClick(
  fallbackEntry: ProjectedPoint,
  event: MouseEvent,
  plotRect: ReturnType<typeof computePlotRect>,
  clipped: boolean,
  hitProjected: readonly ProjectedPoint[],
): ProjectedPoint | undefined {
  const rect = (event.currentTarget as Element)
    .closest('[data-slot="chart-surface"]')
    ?.getBoundingClientRect()
  const hit = rect ? hitScatterAt(event.clientX, event.clientY, rect, plotRect, clipped, hitProjected) : null
  if (hit !== null) return hitProjected[hit]
  return !clipped || insidePlotY(fallbackEntry, plotRect) ? fallbackEntry : undefined
}

function ScatterClipDef({
  clipped,
  clipId,
  plotRect,
}: {
  clipped: boolean
  clipId: string
  plotRect: ReturnType<typeof computePlotRect>
}) {
  if (!clipped) return null
  return (
    <defs>
      <clipPath id={clipId}>
        <rect x={plotRect.x} y={plotRect.y} width={plotRect.width} height={plotRect.height} />
      </clipPath>
    </defs>
  )
}

function prepareScatterFrame(
  widget: WidgetDef,
  plot: ScatterPlot,
  visibleSeries: readonly { series: ScatterSeries; index: number }[],
  size: { width: number; height: number },
  clipId: string,
  hasOnPick: boolean,
) {
  const plotRect = computePlotRect(size.width, size.height, {
    top: 8,
    right: 8,
    bottom: X_AXIS_HEIGHT_PX,
    left: Y_AXIS_WIDTH_PX,
  })
  const { xScale, yScale, clipped } = buildScatterScales(widget, plot, visibleSeries, plotRect)
  const { projected, bySeries } = projectSeriesPoints(visibleSeries, xScale, yScale)
  const hitProjected = clipped ? projected.filter((p) => insidePlotY(p, plotRect)) : projected
  return {
    plotRect,
    xScale,
    yScale,
    clipped,
    clipAttr: clipped ? `url(#${clipId})` : undefined,
    projected,
    bySeries,
    hitProjected,
    pickable: hasOnPick && (plot.split !== null || plot.labelColumn !== null),
    ariaLabel: widget.title || 'Scatter chart',
  }
}

function ScatterCanvas({
  widget,
  result,
  plot,
  visibleSeries,
  hoveredKey,
  currency,
  animate,
  durationMs,
  onPick,
}: ScatterCanvasProps) {
  const size = useChartSize()
  const clipId = `scatter-clip-${useId().replaceAll(':', '')}`
  const hoverStore = useLocalStore(() => createChartHoverStore<number>())
  if (!size) return null

  const {
    plotRect,
    xScale,
    yScale,
    clipped,
    clipAttr,
    projected,
    bySeries,
    hitProjected,
    pickable,
    ariaLabel,
  } = prepareScatterFrame(widget, plot, visibleSeries, size, clipId, onPick !== undefined)
  const tick = (axis: ScatterAxis) => (value: number) =>
    formatValue(value, { ...tickStyle(axis.print), currency })

  function pickEntry(entry: ProjectedPoint, event: MouseEvent) {
    const picked = scatterPick(plot, result, entry.series, entry.point)
    if (picked) onPick?.({ ...picked, anchor: clickPoint(event) })
  }

  function pointerHit(event: MouseEvent<HTMLDivElement>): number | null {
    return hitScatterAt(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
      plotRect,
      clipped,
      hitProjected,
    )
  }

  function handleMove(event: MouseEvent<HTMLDivElement>) {
    hoverStore.set(pointerHit(event))
  }

  function handleClick(event: MouseEvent<HTMLDivElement>) {
    const hit = pointerHit(event)
    const entry = hit !== null ? hitProjected[hit] : undefined
    if (entry) pickEntry(entry, event)
  }

  function handlePointClick(fallbackEntry: ProjectedPoint, event: MouseEvent) {
    const resolved = resolveScatterPointClick(fallbackEntry, event, plotRect, clipped, hitProjected)
    if (resolved) pickEntry(resolved, event)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = stepAxisEvent(hoverStore.getSnapshot(), hitProjected.length, event)
    if (next === undefined) return
    event.preventDefault()
    hoverStore.set(next)
  }

  const refX = (value: string | number) => scatterRefX(value, xScale)

  return (
    <PlotProvider
      value={{
        width: size.width,
        height: size.height,
        plot: plotRect,
        xCategory: null,
        xLinear: xScale,
        yLeft: yScale,
        yRight: null,
      }}
      hoveredRow={null}
    >
      <ChartPlotSurface
        width={size.width}
        height={size.height}
        plot={plotRect}
        tabIndex={0}
        ariaLabel={ariaLabel}
        onMouseMove={handleMove}
        onMouseLeave={hoverStore.clear}
        onKeyDown={handleKeyDown}
        onBlur={hoverStore.clear}
        onClick={pickable ? handleClick : undefined}
        tooltip={
          <ScatterHoverTooltip
            hoverStore={hoverStore}
            projected={hitProjected}
            plot={plot}
            currency={currency}
          />
        }
      >
        <ScatterClipDef clipped={clipped} clipId={clipId} plotRect={plotRect} />
        <PlotGrid
          plot={scatterGridRect(plotRect, xScale, yScale)}
          yTicks={yScale.ticks}
          xTicks={xScale.ticks}
          yScale={yScale}
          xScale={xScale}
        />
        <PlotXNumericAxis
          plot={plotRect}
          scale={xScale}
          format={tick(plot.x)}
          axisLabel={axisLabelText(widget.xAxis?.label, plot.x.label)}
        />
        <PlotYAxis
          plot={plotRect}
          scale={yScale}
          side="left"
          format={tick(plot.y)}
          axisLabel={axisLabelText(widget.yAxis?.label, plot.y.label)}
          widthPx={Y_AXIS_WIDTH_PX}
        />
        <PlotReferenceLines
          lines={widget.referenceLines}
          across="y"
          plot={plotRect}
          valueScale={yScale}
          categoryCoord={refX}
          filter="bands"
        />
        <PlotAnimatedGroup
          animate={animate}
          durationMs={durationMs}
          kind="pop"
          clipPath={clipAttr}
          origin={`${px(plotRect.x + plotRect.width / 2)}px ${px(plotRect.y + plotRect.height / 2)}px`}
        >
          <ScatterMarksLayer
            dense={projected.length > DENSE_POINT_THRESHOLD}
            bySeries={bySeries}
            projected={projected}
            hoveredKey={hoveredKey}
            pickable={pickable}
            onPointClick={pickable ? handlePointClick : undefined}
          />
        </PlotAnimatedGroup>
        <PlotReferenceLines
          lines={widget.referenceLines}
          across="y"
          plot={plotRect}
          valueScale={yScale}
          categoryCoord={refX}
          filter="lines"
        />
        <ScatterHoverRing
          hoverStore={hoverStore}
          projected={hitProjected}
          hoveredKey={hoveredKey}
          clipPath={clipAttr}
        />
        <ScatterLabelsLayer projected={hitProjected} plotRect={plotRect} hoveredKey={hoveredKey} />
      </ChartPlotSurface>
    </PlotProvider>
  )
}

function ScatterWidgetBody({
  widget,
  result,
  currency,
  onPick,
  inEditor = false,
  plot,
}: ScatterWidgetProps & { plot: ScatterPlot }) {
  const { animate, drawingKey, durationMs } = useChartAnimates(result, { bars: 0, points: 0 })
  function pickLegendItem(item: { dataKey?: unknown }, event: MouseEvent) {
    const series = plot.series.find((candidate) => candidate.key === String(item.dataKey))
    const picked = series && seriesPick(plot, series)
    if (picked) onPick?.({ series: picked, anchor: clickPoint(event) })
  }
  const legendPickable = onPick !== undefined && plot.split !== null
  const visibility = useSeriesVisibility(plot.series, inEditor, legendPickable ? pickLegendItem : undefined)
  const legend = scatterLegend(plot, widget.legend, visibility.legendProps)
  const visibleSeries = plot.series
    .map((series, index) => ({ series, index }))
    .filter(({ series }) => !visibility.hidden.has(series.key))

  return (
    <ChartContainer
      key={drawingKey}
      config={chartConfig(plot.series)}
      className="aspect-auto h-full min-h-24 w-full"
      {...chartLegendSlots(legend, widget.legend)}
    >
      <ScatterCanvas
        widget={widget}
        result={result}
        plot={plot}
        visibleSeries={visibleSeries}
        hoveredKey={visibility.hovered}
        currency={currency}
        animate={animate}
        durationMs={durationMs}
        onPick={onPick}
      />
    </ChartContainer>
  )
}
