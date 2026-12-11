import {
  useId,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type TouchEvent,
} from 'react'
import { computePlotRect, createLinearScale, px } from '@etlo/charts'
import { ChartContainer, useChartSize, type ChartConfig } from '~/components/ui/chart'
import { PlotMorphStage } from '~/components/ui/chart-morph'
import {
  ChartPlotSurface,
  isKeyboardFocus,
  PlotGrid,
  PlotProvider,
  PlotReferenceLines,
  PlotXNumericAxis,
  stepAxisEvent,
} from '~/components/ui/chart-plot'
import { createChartHoverStore } from '~/features/dashboard/widgets/chart-hover-store'
import { chartLegendSlots } from '~/features/dashboard/widgets/chart-interaction'
import type { Series, ValueDomain } from '~/features/dashboard/widgets/chart-series'
import { buildSeriesTooltip } from '~/features/dashboard/widgets/chart-tooltip'
import { TooltipBody } from '~/features/dashboard/widgets/chart-tooltip-content'
import { endRounding, valueSpans, type Stacking } from '~/features/dashboard/widgets/dense-bars'
import { HorizontalBarsLayer } from '~/features/dashboard/widgets/horizontal-bar-layers'
import {
  barFit,
  fitText,
  labelAxisWidth,
  legendHeight,
  TICK_FONT_SIZE,
  TICK_GAP,
} from '~/features/dashboard/text/text-fit'
import { useElementSize } from '~/hooks/use-element-width'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { Grain, LegendPosition, ReferenceLine } from '~/lib/engine'
import { cn } from '~/lib/cn'

const X_TITLE_HEIGHT_PX = 44
const X_PLAIN_HEIGHT_PX = 30
const Y_TITLE_EXTRA_PX = 16

export interface HorizontalBarChartProps {
  drawingKey: string
  config: ChartConfig
  data: Record<string, unknown>[]
  x: string
  series: Series[]
  visibleSeries: Series[]
  stacking: Stacking
  endRadius: number
  openRow: number
  hatchId: (series: Series) => string
  hoveredSeries: string | null
  legend: ReactNode
  legendPosition?: LegendPosition
  xAxisLabel?: string
  yAxisLabel?: string
  lineLabelled: boolean
  hasValueLabels: boolean
  currency?: string
  labelGrain: Grain | null
  xLabel?: (value: unknown) => string
  tooltipLabel?: (value: unknown) => string
  compact: (value: number) => string
  domain: ValueDomain | undefined
  hatches: ReactNode
  referenceLines: readonly ReferenceLine[] | undefined
  animate?: boolean
  durationMs?: number
  onPick?: (rowIndex: number, series: Series | undefined, event: MouseEvent) => void
}

function horizontalLegendRoom(
  legend: ReactNode,
  legendPosition: LegendPosition | undefined,
  width: number,
  seriesLabels: string[],
) {
  if (!legend || legendPosition === 'right' || legendPosition === 'none') return 0
  return legendHeight(width, seriesLabels)
}

function horizontalExtent(
  spansByKey: Map<string, [number, number][]>,
  stacking: Stacking,
): { min: number; max: number } {
  if (stacking === 'percent') return { min: 0, max: 1 }
  let min = 0
  let max = 0
  for (const spans of spansByKey.values()) {
    for (const [from, to] of spans) {
      if (from < min) min = from
      if (to < min) min = to
      if (from > max) max = from
      if (to > max) max = to
    }
  }
  return { min, max }
}

interface HorizontalBarCanvasProps {
  data: Record<string, unknown>[]
  categories: readonly string[]
  x: string
  series: Series[]
  visibleSeries: Series[]
  stacking: Stacking
  endRadius: number
  openRow: number
  hatchId: (series: Series) => string
  hoveredSeries: string | null
  labelWidth: number
  yAxisWidth: number
  categoryTitle: string | undefined
  valueTitle: string | undefined
  lineLabelled: boolean
  hasValueLabels: boolean
  currency?: string
  labelGrain: Grain | null
  tooltipLabel?: (value: unknown) => string
  compact: (value: number) => string
  domain: ValueDomain | undefined
  hatches: ReactNode
  referenceLines: readonly ReferenceLine[] | undefined
  animate: boolean
  durationMs: number
  onPick?: (rowIndex: number, series: Series | undefined, event: MouseEvent) => void
}

interface HorizontalHover {
  readonly row: number
  readonly x: number
  readonly y: number
}

function sameHorizontalHover(a: HorizontalHover, b: HorizontalHover): boolean {
  return a.row === b.row && Math.abs(a.x - b.x) < 1
}

function HorizontalHoverTooltip({
  hoverStore,
  props,
}: {
  hoverStore: ReturnType<typeof createChartHoverStore<HorizontalHover>>
  props: HorizontalBarCanvasProps
}) {
  const hovered = useStore(hoverStore)
  if (!hovered) return null
  const row = props.data[hovered.row]
  if (!row) return null
  const entries = props.visibleSeries.flatMap((s) => {
    const value = row[s.key]
    if (value === null || value === undefined) return []
    return [{ key: s.key, value, color: `var(--color-${s.key})` }]
  })
  if (entries.length === 0) return null
  const rawX = row[props.x]
  const header =
    rawX === null || rawX === undefined ? null : props.tooltipLabel ? props.tooltipLabel(rawX) : String(rawX)
  const model = buildSeriesTooltip({
    entries,
    series: props.visibleSeries,
    header,
    stacking: props.stacking,
    currency: props.currency,
    timeContext:
      props.labelGrain !== null
        ? { rows: props.data, xKey: props.x, rowIndex: hovered.row, grain: props.labelGrain }
        : null,
  })
  return <TooltipBody model={model} coordinate={{ x: hovered.x, y: hovered.y }} />
}

function HorizontalHoverBand({
  rowStore,
  plot,
  rowHeightPx,
}: {
  rowStore: ReturnType<typeof createChartHoverStore<number>>
  plot: { x: number; y: number; width: number }
  rowHeightPx: number
}) {
  const hoveredRow = useStore(rowStore)
  if (hoveredRow === null) return null
  return (
    <rect
      x={px(plot.x)}
      y={px(plot.y + hoveredRow * rowHeightPx)}
      width={px(plot.width)}
      height={px(rowHeightPx)}
      rx={4}
      fill="var(--muted)"
      fillOpacity={0.35}
      pointerEvents="none"
    />
  )
}

function HorizontalCategoryAxis({
  categories,
  labelRoom,
  plot,
  rowHeightPx,
  categoryTitle,
}: {
  categories: readonly string[]
  labelRoom: number
  plot: { x: number; y: number; height: number }
  rowHeightPx: number
  categoryTitle: string | undefined
}) {
  return (
    <g>
      {categories.map((label, row) => {
        const shown = fitText(label, labelRoom, TICK_FONT_SIZE)
        return (
          <text
            key={row}
            data-slot="chart-y-axis"
            x={px(plot.x - TICK_GAP)}
            y={px(plot.y + (row + 0.5) * rowHeightPx)}
            dy="0.355em"
            textAnchor="end"
            fontSize={TICK_FONT_SIZE}
            className="fill-chart-axis"
          >
            {shown !== label && <title>{label}</title>}
            {shown}
          </text>
        )
      })}
      {categoryTitle && (
        <text
          data-slot="chart-axis-title"
          x={20}
          y={px(plot.y + plot.height / 2)}
          textAnchor="middle"
          fontSize={11}
          transform={`rotate(-90, 20, ${px(plot.y + plot.height / 2)})`}
          className="fill-chart-axis"
        >
          {categoryTitle}
        </text>
      )}
    </g>
  )
}

function horizontalBarOrigin(
  plot: ReturnType<typeof computePlotRect>,
  xScale: ReturnType<typeof createLinearScale>,
): string {
  const zero = xScale.map(0)
  const x = Number.isFinite(zero) ? Math.min(plot.x + plot.width, Math.max(plot.x, zero)) : plot.x
  return `${px(x)}px 0px`
}

function HorizontalBarLabelsGroup({
  animate,
  durationMs,
  children,
}: {
  animate: boolean
  durationMs: number
  children: ReactNode
}) {
  const initialDraw = animate && durationMs >= 200
  const style = initialDraw ? ({ '--chart-draw-duration': `${durationMs}ms` } as CSSProperties) : undefined
  return (
    <g className={initialDraw ? 'chart-line-draw-in' : undefined} style={style}>
      {children}
    </g>
  )
}

function HorizontalClipDef({
  clipped,
  clipId,
  plot,
}: {
  clipped: boolean
  clipId: string
  plot: { x: number; y: number; width: number; height: number }
}) {
  if (!clipped) return null
  return (
    <defs>
      <clipPath id={clipId}>
        <rect x={plot.x} y={plot.y} width={plot.width} height={plot.height} />
      </clipPath>
    </defs>
  )
}

function HorizontalBarCanvas(props: HorizontalBarCanvasProps) {
  const size = useChartSize()
  const clipId = `hbar-clip-${useId().replaceAll(':', '')}`
  const hoverStore = useLocalStore(() => createChartHoverStore<HorizontalHover>(sameHorizontalHover))
  const rowStore = useLocalStore(() => createChartHoverStore<number>())
  if (!size) return null

  const plot = computePlotRect(size.width, size.height, {
    top: props.lineLabelled ? 20 : 5,
    right: props.hasValueLabels ? 40 : 8,
    bottom: props.valueTitle ? X_TITLE_HEIGHT_PX : X_PLAIN_HEIGHT_PX,
    left: props.yAxisWidth + 8,
  })
  const keys = props.visibleSeries.map((s) => s.key)
  const spansByKey = valueSpans(props.data, keys, props.stacking)
  const rounds = endRounding(props.data, props.visibleSeries, props.stacking, spansByKey)
  const extent = horizontalExtent(spansByKey, props.stacking)
  const effectiveDomain = props.stacking === 'percent' ? ([0, 1] as const) : props.domain
  const clipped = effectiveDomain !== undefined
  const xScale = createLinearScale({
    dataMin: extent.min,
    dataMax: extent.max,
    rangeStartPx: plot.x,
    rangeEndPx: plot.x + plot.width,
    domain: effectiveDomain,
  })
  const rowCount = Math.max(1, props.data.length)
  const rowHeightPx = plot.height / rowCount
  const labelRoom = props.labelWidth - TICK_GAP
  const rawXKeys = props.data.map((row) => String(row[props.x] ?? ''))
  const refCategoryCoord = (value: string | number) => {
    const key = String(value)
    const rawIdx = rawXKeys.indexOf(key)
    const idx = rawIdx >= 0 ? rawIdx : props.categories.indexOf(key)
    return idx >= 0 ? plot.y + (idx + 0.5) * rowHeightPx : undefined
  }

  function pointAt(clientX: number, clientY: number, rect: DOMRect): HorizontalHover | null {
    const x = clientX - rect.left
    const y = clientY - rect.top
    if (x < plot.x || x > plot.x + plot.width) return null
    const row = Math.floor((y - plot.y) / rowHeightPx)
    if (row < 0 || row >= props.data.length) return null
    return { row, x, y: plot.y + (row + 0.5) * rowHeightPx }
  }

  function handleMove(event: MouseEvent<HTMLDivElement>) {
    const next = pointAt(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
    hoverStore.set(next)
    rowStore.set(next?.row ?? null)
  }

  function handleTouch(event: TouchEvent<HTMLDivElement>) {
    const touch = event.touches[0]
    if (!touch) return
    const next = pointAt(touch.clientX, touch.clientY, event.currentTarget.getBoundingClientRect())
    hoverStore.set(next)
    rowStore.set(next?.row ?? null)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = stepAxisEvent(rowStore.getSnapshot(), props.data.length, event)
    if (next === undefined) return
    event.preventDefault()
    rowStore.set(next)
    hoverStore.set(
      next === null
        ? null
        : { row: next, x: plot.x + plot.width / 2, y: plot.y + (next + 0.5) * rowHeightPx },
    )
  }

  function handleFocus(event: FocusEvent<HTMLDivElement>) {
    if (isKeyboardFocus(event.currentTarget) && rowStore.getSnapshot() === null && props.data.length > 0) {
      rowStore.set(0)
      hoverStore.set({ row: 0, x: plot.x + plot.width / 2, y: plot.y + 0.5 * rowHeightPx })
    }
  }

  function handleLeave() {
    hoverStore.clear()
    rowStore.clear()
  }

  return (
    <PlotProvider
      value={{
        width: size.width,
        height: size.height,
        plot,
        xCategory: null,
        xLinear: xScale,
        yLeft: null,
        yRight: null,
      }}
      hoveredRow={null}
    >
      <ChartPlotSurface
        width={size.width}
        height={size.height}
        plot={plot}
        tabIndex={0}
        ariaLabel="Horizontal bar chart"
        onMouseMove={handleMove}
        onMouseLeave={handleLeave}
        onTouchStart={handleTouch}
        onTouchMove={handleTouch}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
        onBlur={handleLeave}
        tooltip={<HorizontalHoverTooltip hoverStore={hoverStore} props={props} />}
      >
        {props.hatches}
        <PlotGrid plot={plot} xTicks={xScale.ticks} xScale={xScale} />
        <PlotXNumericAxis plot={plot} scale={xScale} format={props.compact} axisLabel={props.valueTitle} />
        <HorizontalHoverBand rowStore={rowStore} plot={plot} rowHeightPx={rowHeightPx} />
        <HorizontalCategoryAxis
          categories={props.categories}
          labelRoom={labelRoom}
          plot={plot}
          rowHeightPx={rowHeightPx}
          categoryTitle={props.categoryTitle}
        />
        <PlotReferenceLines
          lines={props.referenceLines}
          across="x"
          plot={plot}
          valueScale={xScale}
          categoryCoord={refCategoryCoord}
          filter="bands"
        />
        <HorizontalClipDef clipped={clipped} clipId={clipId} plot={plot} />
        <PlotMorphStage
          animate={props.animate}
          durationMs={props.durationMs}
          kind="hbar"
          plot={plot}
          resetKey={
            props.stacking !== 'none'
              ? `${props.visibleSeries.map((s) => s.label).join('\0')}|${props.openRow}`
              : String(props.openRow)
          }
          clipPath={clipped ? `url(#${clipId})` : undefined}
          origin={horizontalBarOrigin(plot, xScale)}
        >
          <HorizontalBarsLayer
            data={props.data}
            series={props.series}
            visibleSeries={props.visibleSeries}
            spansByKey={spansByKey}
            rounds={rounds}
            stacking={props.stacking}
            endRadius={props.endRadius}
            openRow={props.openRow}
            hatchId={props.hatchId}
            hoveredSeries={props.hoveredSeries}
            rowHeightPx={rowHeightPx}
            plot={plot}
            xOf={xScale.map}
            hasValueLabels={props.hasValueLabels}
            currency={props.currency}
            mode="bars"
            onPick={props.onPick}
          />
        </PlotMorphStage>
        <PlotReferenceLines
          lines={props.referenceLines}
          across="x"
          plot={plot}
          valueScale={xScale}
          categoryCoord={refCategoryCoord}
          filter="lines"
        />
        {props.hasValueLabels && (
          <HorizontalBarLabelsGroup animate={props.animate} durationMs={props.durationMs}>
            <HorizontalBarsLayer
              data={props.data}
              series={props.series}
              visibleSeries={props.visibleSeries}
              spansByKey={spansByKey}
              rounds={rounds}
              stacking={props.stacking}
              endRadius={props.endRadius}
              openRow={props.openRow}
              hatchId={props.hatchId}
              hoveredSeries={props.hoveredSeries}
              rowHeightPx={rowHeightPx}
              plot={plot}
              xOf={xScale.map}
              hasValueLabels={props.hasValueLabels}
              currency={props.currency}
              mode="labels"
            />
          </HorizontalBarLabelsGroup>
        )}
      </ChartPlotSurface>
    </PlotProvider>
  )
}

function formatCategoryLabels(
  data: readonly Record<string, unknown>[],
  x: string,
  xLabel?: (value: unknown) => string,
) {
  return data.map((row) => (xLabel ? xLabel(row[x]) : String(row[x] ?? '')))
}

function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

function resolveHorizontalBarFrame(
  props: HorizontalBarChartProps,
  chartSize: { width: number; height: number },
) {
  const categories = formatCategoryLabels(props.data, props.x, props.xLabel)
  const labelWidth = labelAxisWidth(chartSize.width, categories)
  const legendRoom = horizontalLegendRoom(
    props.legend,
    props.legendPosition,
    chartSize.width,
    props.series.map((s) => s.label),
  )
  const fit = barFit({ rows: props.data.length, legendPx: legendRoom, boxPx: chartSize.height })
  const categoryTitle = trimOptional(props.xAxisLabel)
  const valueTitle = trimOptional(props.yAxisLabel)
  const yAxisWidth = labelWidth + (categoryTitle ? Y_TITLE_EXTRA_PX : 0)
  const scrolling = fit.type === 'scroll'
  return {
    categories,
    labelWidth,
    yAxisWidth,
    categoryTitle,
    valueTitle,
    scrolling,
    containerStyle: scrolling ? { height: fit.heightPx } : undefined,
    animate: props.animate ?? false,
    durationMs: props.durationMs ?? 200,
  }
}

export function HorizontalBarChart(props: HorizontalBarChartProps) {
  const [chartRef, chartSize] = useElementSize()
  const frame = resolveHorizontalBarFrame(props, chartSize)

  return (
    <div ref={chartRef} className={cn('h-full', frame.scrolling && 'overflow-y-auto')}>
      <ChartContainer
        key={props.drawingKey}
        config={props.config}
        className={cn('aspect-auto w-full', !frame.scrolling && 'h-full')}
        style={frame.containerStyle}
        {...chartLegendSlots(props.legend, props.legendPosition)}
      >
        <HorizontalBarCanvas
          data={props.data}
          categories={frame.categories}
          x={props.x}
          series={props.series}
          visibleSeries={props.visibleSeries}
          stacking={props.stacking}
          endRadius={props.endRadius}
          openRow={props.openRow}
          hatchId={props.hatchId}
          hoveredSeries={props.hoveredSeries}
          labelWidth={frame.labelWidth}
          yAxisWidth={frame.yAxisWidth}
          categoryTitle={frame.categoryTitle}
          valueTitle={frame.valueTitle}
          lineLabelled={props.lineLabelled}
          hasValueLabels={props.hasValueLabels}
          currency={props.currency}
          labelGrain={props.labelGrain}
          tooltipLabel={props.tooltipLabel}
          compact={props.compact}
          domain={props.domain}
          hatches={props.hatches}
          referenceLines={props.referenceLines}
          animate={frame.animate}
          durationMs={frame.durationMs}
          onPick={props.onPick}
        />
      </ChartContainer>
    </div>
  )
}
