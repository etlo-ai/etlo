import type { FocusEvent, KeyboardEvent, MouseEvent, ReactNode, TouchEvent } from 'react'
import { computePlotRect, createCategoryScale, createLinearScale } from '@etlo/charts'
import { useChartSize } from '~/components/ui/chart'
import {
  ChartPlotSurface,
  isKeyboardFocus,
  PlotGrid,
  PlotHoverCursor,
  PlotProvider,
  PlotReferenceLines,
  PlotXCategoryAxis,
  PlotYAxis,
  stepAxisEvent,
  type PlotContextValue,
} from '~/components/ui/chart-plot'
import type { AxisConfig, Series, ValueDomain } from './chart-series'
import { computeAxisExtent, findCategoryX } from './cartesian-extent'
import { createChartHoverStore } from './chart-hover-store'
import { axisLayout, dashedStroke } from './chart-interaction'
import {
  COMPARISON_KEY,
  tooltipOverlayForRow,
  type ChartOverlay,
  type PreparedOverlay,
} from './chart-overlay'
import { ChartHighlightLayer, ExploreOverlayLayer } from './chart-overlay-layers'
import { buildSeriesTooltip } from './chart-tooltip'
import { TooltipBody } from './chart-tooltip-content'
import { DenseAreas } from './dense-areas'
import { DenseBars, type Stacking } from './dense-bars'
import { DenseLines } from './dense-lines'
import { textWidth } from '~/features/dashboard/text/text-fit'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { Grain, WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { tickStyle } from './print-style'
import { cn } from '~/lib/cn'

export interface CartesianCanvasProps {
  widget: WidgetDef
  data: Record<string, unknown>[]
  x: string
  series: Series[]
  visibleSeries: Series[]
  visibleBarSeries: Series[]
  visibleLineSeries: Series[]
  barSeriesWithOverlay: Series[]
  axes: { left: AxisConfig; right: AxisConfig | null }
  prepared: PreparedOverlay
  overlay?: ChartOverlay
  stacking: Stacking
  domain: ValueDomain | undefined
  endRadius: number
  openIndex: number
  hatchId: (s: Series) => string
  hatches: ReactNode
  hoveredSeries: string | null
  highlightedRowIndex?: number
  labelGrain: Grain | null
  xLabel?: (value: unknown) => string
  tooltipLabel?: (value: unknown) => string
  currency?: string
  animate: boolean
  durationMs: number
  connectNulls: boolean
  labelled: boolean
  onHoverRow?: (rowIndex: number | null) => void
  onPick?: (row: number, s: Series | undefined, event: MouseEvent) => void
}

function resolveTooltipHeader(rawX: unknown, tooltipLabel?: (value: unknown) => string): string | null {
  if (rawX === null || rawX === undefined) return null
  return tooltipLabel ? tooltipLabel(rawX) : String(rawX)
}

function hasOverlayTooltipValue(overlay: ReturnType<typeof tooltipOverlayForRow>): boolean {
  if (!overlay) return false
  return overlay.comparisonPoint !== null || overlay.rawPoint?.value != null
}

function rowTooltipEntries(row: Record<string, unknown>, series: readonly Series[]) {
  return series.flatMap((s) => {
    const value = row[s.key]
    return value == null ? [] : [{ key: s.key, value, color: `var(--color-${s.key})` }]
  })
}

function buildCartesianTooltip(
  hoveredRow: number | null,
  props: CartesianCanvasProps,
  xPx: number,
  yPx: number | null,
) {
  const row = hoveredRow === null ? undefined : props.data[hoveredRow]
  if (!row || hoveredRow === null) return undefined
  const tooltipSeries =
    props.widget.type === 'area'
      ? props.visibleSeries.map((s) => ({ ...s, mark: 'area' as const }))
      : props.visibleSeries
  const entries = rowTooltipEntries(row, tooltipSeries)
  const overlay = tooltipOverlayForRow(props.overlay, hoveredRow, props.widget.lowerIsBetter)
  if (entries.length === 0 && !hasOverlayTooltipValue(overlay)) return undefined
  const model = buildSeriesTooltip({
    entries,
    series: tooltipSeries,
    header: resolveTooltipHeader(row[props.x], props.tooltipLabel),
    stacking: props.stacking,
    currency: props.currency,
    timeContext:
      props.labelGrain !== null
        ? { rows: props.data, xKey: props.x, rowIndex: hoveredRow, grain: props.labelGrain }
        : null,
    overlay: overlay ?? undefined,
  })
  return <TooltipBody model={model} coordinate={{ x: xPx, y: yPx ?? undefined }} />
}

function buildCartesianScales(props: CartesianCanvasProps, width: number, height: number) {
  const titles = axisLayout(props.widget)
  const hasRightSeries = Boolean(props.axes.right && props.visibleSeries.some((s) => s.axis === 'right'))
  const plot = computePlotRect(width, height, {
    top: props.labelled ? 20 : 8,
    right: hasRightSeries ? titles.rightWidth : 20,
    bottom: titles.xHeight ?? 30,
    left: titles.leftWidth,
  })
  const banded = props.barSeriesWithOverlay.length > 0
  const xCategory = createCategoryScale({
    count: props.data.length,
    rangeStartPx: plot.x,
    rangeEndPx: plot.x + plot.width,
    banded,
  })
  const leftExtra = props.prepared.active ? props.prepared.overlayAxisKeys : []
  const leftExtent = computeAxisExtent(
    props.data,
    props.visibleSeries,
    'left',
    props.stacking,
    leftExtra,
    true,
  )
  const effectiveLeftDomain =
    props.stacking === 'percent' && leftExtra.length === 0 ? ([0, 1] as const) : props.domain
  const yLeft = createLinearScale({
    dataMin: leftExtent.min,
    dataMax: leftExtent.max,
    rangeStartPx: plot.y + plot.height,
    rangeEndPx: plot.y,
    domain: effectiveLeftDomain,
  })
  const yRight = hasRightSeries
    ? buildRightScale(props.data, props.visibleSeries, props.stacking, plot)
    : null
  return { plot, titles, banded, xCategory, yLeft, yRight }
}

function buildRightScale(
  data: readonly Record<string, unknown>[],
  visibleSeries: readonly Series[],
  stacking: Stacking,
  plot: ReturnType<typeof computePlotRect>,
) {
  const rightExtent = computeAxisExtent(data, visibleSeries, 'right', stacking, [], true)
  return createLinearScale({
    dataMin: rightExtent.min,
    dataMax: rightExtent.max,
    rangeStartPx: plot.y + plot.height,
    rangeEndPx: plot.y,
  })
}

function buildExploreOverlayProps(props: CartesianCanvasProps, banded: boolean) {
  const primary = props.series[0]
  if (!props.prepared.active || !primary) return null
  return {
    prepared: props.prepared,
    rows: props.data,
    primaryKey: primary.key,
    seriesColor: `var(--color-${primary.key})`,
    curve: props.widget.curve ?? 'linear',
    banded,
    clip: props.domain !== undefined,
    drawComparisonLine: props.widget.type !== 'bar',
    lowerIsBetter: props.widget.lowerIsBetter,
  }
}

function CartesianBarLineMarks({
  props,
  banded,
  overlayProps,
  referenceLinesNode,
  hairlineNode,
}: {
  props: CartesianCanvasProps
  banded: boolean
  overlayProps: ReturnType<typeof buildExploreOverlayProps>
  referenceLinesNode: ReactNode
  hairlineNode: ReactNode
}) {
  const lineCurve = props.widget.curve ?? 'linear'
  return (
    <>
      {props.barSeriesWithOverlay.length > 0 && (
        <DenseBars
          rows={props.data}
          series={props.barSeriesWithOverlay}
          stacking={props.stacking}
          endRadius={props.endRadius}
          openRow={props.openIndex}
          hatchId={props.hatchId}
          hoveredSeries={props.hoveredSeries}
          highlightedRow={props.highlightedRowIndex ?? null}
          showHoverBand={props.visibleLineSeries.length === 0}
          showLabels={Boolean(props.widget.labels)}
          currency={props.currency}
          animate={props.animate}
          durationMs={props.durationMs}
          comparisonKey={props.prepared.comparisonSeries ? COMPARISON_KEY : undefined}
          seriesIndex={(s) => props.series.indexOf(s)}
          onPick={props.onPick}
        />
      )}
      {overlayProps && <ExploreOverlayLayer {...overlayProps} layer="lines" />}
      {referenceLinesNode}
      {hairlineNode}
      {overlayProps && <ExploreOverlayLayer {...overlayProps} layer="dots" />}
      {props.visibleLineSeries.length > 0 && (
        <DenseLines
          rows={props.data}
          series={props.visibleLineSeries}
          curve={lineCurve}
          openRow={props.openIndex}
          banded={banded}
          clip={props.domain !== undefined}
          connectNulls={props.connectNulls}
          dashArray={dashedStroke}
          hoveredSeries={props.hoveredSeries}
          showLabels={Boolean(props.widget.labels)}
          currency={props.currency}
          animate={props.animate}
          durationMs={props.durationMs}
          capturePlotClicks={props.visibleBarSeries.length === 0}
          seriesIndex={(s) => props.series.indexOf(s)}
          onPick={props.onPick}
        />
      )}
    </>
  )
}

function CartesianMarks({
  props,
  banded,
  referenceLinesNode,
  hairlineNode,
}: {
  props: CartesianCanvasProps
  banded: boolean
  referenceLinesNode: ReactNode
  hairlineNode: ReactNode
}) {
  const isArea = props.widget.type === 'area'
  const hasVisibleLines = isArea || props.visibleLineSeries.length > 0
  const overlayProps = buildExploreOverlayProps(props, banded)
  return (
    <>
      {overlayProps && <ExploreOverlayLayer {...overlayProps} layer="under" />}
      {isArea ? (
        <DenseAreas
          rows={props.data}
          series={props.visibleSeries}
          stacking={props.stacking}
          curve={props.widget.curve ?? 'linear'}
          openRow={props.openIndex}
          clip={props.domain !== undefined}
          connectNulls={props.connectNulls}
          hoveredSeries={props.hoveredSeries}
          animate={props.animate}
          durationMs={props.durationMs}
          dashArray={dashedStroke}
          seriesIndex={(s) => props.series.indexOf(s)}
          beforeActiveDots={
            <>
              {overlayProps && <ExploreOverlayLayer {...overlayProps} layer="lines" />}
              {referenceLinesNode}
              {hairlineNode}
              {overlayProps && <ExploreOverlayLayer {...overlayProps} layer="dots" />}
            </>
          }
        />
      ) : (
        <CartesianBarLineMarks
          props={props}
          banded={banded}
          overlayProps={overlayProps}
          referenceLinesNode={referenceLinesNode}
          hairlineNode={hairlineNode}
        />
      )}
      {hasVisibleLines && (
        <ChartHighlightLayer
          rowIndex={props.highlightedRowIndex ?? null}
          rows={props.data}
          series={props.visibleSeries}
          stacking={props.stacking}
          banded={banded}
          hasComparison={props.prepared.hasComparison}
        />
      )}
    </>
  )
}

function CartesianAxesLayer({
  props,
  plot,
  titles,
  banded,
  yLeft,
  yRight,
  xLabels,
}: {
  props: CartesianCanvasProps
  plot: ReturnType<typeof computePlotRect>
  titles: ReturnType<typeof axisLayout>
  banded: boolean
  yLeft: ReturnType<typeof createLinearScale>
  yRight: ReturnType<typeof createLinearScale> | null
  xLabels: readonly string[]
}) {
  const compactOn = (axis: AxisConfig) => (value: number) =>
    formatValue(value, { ...tickStyle(axis), currency: props.currency })
  return (
    <>
      <PlotGrid plot={plot} yTicks={yLeft.ticks} yScale={yLeft} />
      <PlotXCategoryAxis
        plot={plot}
        labels={xLabels}
        banded={banded}
        axisLabel={props.widget.xAxis?.label?.trim()}
        measureWidthPx={textWidth}
      />
      <PlotYAxis
        plot={plot}
        scale={yLeft}
        side="left"
        format={compactOn(props.axes.left)}
        axisLabel={props.widget.yAxis?.label?.trim()}
        widthPx={titles.leftWidth}
      />
      {props.axes.right && yRight && (
        <PlotYAxis
          plot={plot}
          scale={yRight}
          side="right"
          format={compactOn(props.axes.right)}
          axisLabel={props.widget.yAxis?.rightLabel?.trim()}
          widthPx={titles.rightWidth}
        />
      )}
    </>
  )
}

function CartesianHoverHairline({
  hoverStore,
  plot,
  xOf,
  rowCount,
  enabled,
}: {
  hoverStore: ReturnType<typeof createChartHoverStore<number>>
  plot: ReturnType<typeof computePlotRect>
  xOf: (index: number) => number
  rowCount: number
  enabled: boolean
}) {
  const hoveredRow = useStore(hoverStore)
  if (!enabled || hoveredRow === null || hoveredRow < 0 || hoveredRow >= rowCount) return null
  return <PlotHoverCursor plot={plot} mode="hairline" xPx={xOf(hoveredRow)} />
}

function CartesianHoverTooltip({
  hoverStore,
  pointerYStore,
  props,
  xOf,
}: {
  hoverStore: ReturnType<typeof createChartHoverStore<number>>
  pointerYStore: ReturnType<typeof createChartHoverStore<number>>
  props: CartesianCanvasProps
  xOf: (index: number) => number
}) {
  const hoveredRow = useStore(hoverStore)
  const pointerY = useStore(pointerYStore)
  if (hoveredRow === null || hoveredRow < 0 || hoveredRow >= props.data.length) return null
  return buildCartesianTooltip(hoveredRow, props, xOf(hoveredRow), pointerY)
}

function CartesianHoverProvider({
  hoverStore,
  plotContext,
  children,
}: {
  hoverStore: ReturnType<typeof createChartHoverStore<number>>
  plotContext: PlotContextValue
  children: ReactNode
}) {
  const hoveredRow = useStore(hoverStore)
  return (
    <PlotProvider value={plotContext} hoveredRow={hoveredRow}>
      {children}
    </PlotProvider>
  )
}

export function CartesianCanvas(props: CartesianCanvasProps) {
  const size = useChartSize()
  const hoverStore = useLocalStore(() => createChartHoverStore<number>())
  const pointerYStore = useLocalStore(() => createChartHoverStore<number>((a, b) => Math.abs(a - b) < 1))
  if (!size) return null

  const { plot, titles, banded, xCategory, yLeft, yRight } = buildCartesianScales(
    props,
    size.width,
    size.height,
  )
  const isArea = props.widget.type === 'area'
  const hasVisibleLines = isArea || props.visibleLineSeries.length > 0
  const xLabels = props.data.map((row) =>
    props.xLabel ? props.xLabel(row[props.x]) : String(row[props.x] ?? ''),
  )
  const rawXKeys = props.data.map((row) => String(row[props.x] ?? ''))

  function updateHover(next: number | null, yPx: number | null) {
    if (hoverStore.set(next)) props.onHoverRow?.(next)
    pointerYStore.set(next === null ? null : yPx)
  }

  function rowAtPointer(clientX: number, clientY: number, rect: DOMRect): { row: number; y: number } | null {
    const x = clientX - rect.left
    const y = clientY - rect.top
    if (y < plot.y || y > plot.y + plot.height) return null
    if (x < plot.x - 6 || x > plot.x + plot.width + 6) return null
    const clampedX = Math.max(plot.x, Math.min(plot.x + plot.width, x))
    const row = xCategory.indexAt(clampedX)
    return row === null ? null : { row, y }
  }

  function handleMove(event: MouseEvent<HTMLDivElement>) {
    const hit = rowAtPointer(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
    updateHover(hit?.row ?? null, hit?.y ?? null)
  }

  function handleTouch(event: TouchEvent<HTMLDivElement>) {
    const touch = event.touches[0]
    if (!touch) return
    const hit = rowAtPointer(touch.clientX, touch.clientY, event.currentTarget.getBoundingClientRect())
    updateHover(hit?.row ?? null, hit?.y ?? null)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = stepAxisEvent(hoverStore.getSnapshot(), props.data.length, event)
    if (next === undefined) return
    event.preventDefault()
    updateHover(next, next === null ? null : plot.y + plot.height / 2)
  }

  function handleFocus(event: FocusEvent<HTMLDivElement>) {
    if (isKeyboardFocus(event.currentTarget) && hoverStore.getSnapshot() === null && props.data.length > 0) {
      updateHover(0, plot.y + plot.height / 2)
    }
  }

  function handleClick(event: MouseEvent<HTMLDivElement>) {
    const hit = rowAtPointer(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
    if (hit) props.onPick?.(hit.row, undefined, event)
  }

  const plotContext: PlotContextValue = {
    width: size.width,
    height: size.height,
    plot,
    xCategory,
    xLinear: null,
    yLeft,
    yRight,
  }
  const areaPickable = isArea && props.onPick !== undefined

  return (
    <CartesianHoverProvider hoverStore={hoverStore} plotContext={plotContext}>
      <ChartPlotSurface
        width={size.width}
        height={size.height}
        plot={plot}
        tabIndex={0}
        ariaLabel={props.widget.title || 'Chart'}
        className={cn(areaPickable && 'cursor-pointer')}
        onMouseMove={handleMove}
        onMouseLeave={() => updateHover(null, null)}
        onTouchStart={handleTouch}
        onTouchMove={handleTouch}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
        onBlur={() => updateHover(null, null)}
        onClick={areaPickable ? handleClick : undefined}
        tooltip={
          <CartesianHoverTooltip
            hoverStore={hoverStore}
            pointerYStore={pointerYStore}
            props={props}
            xOf={xCategory.xOf}
          />
        }
      >
        {props.hatches}
        <CartesianAxesLayer
          props={props}
          plot={plot}
          titles={titles}
          banded={banded}
          yLeft={yLeft}
          yRight={yRight}
          xLabels={xLabels}
        />
        <PlotReferenceLines
          lines={props.widget.referenceLines}
          across="y"
          plot={plot}
          valueScale={yLeft}
          categoryCoord={(value) => findCategoryX(value, rawXKeys, xLabels, xCategory.xOf)}
          filter="bands"
        />
        <CartesianMarks
          props={props}
          banded={banded}
          referenceLinesNode={
            <PlotReferenceLines
              lines={props.widget.referenceLines}
              across="y"
              plot={plot}
              valueScale={yLeft}
              categoryCoord={(value) => findCategoryX(value, rawXKeys, xLabels, xCategory.xOf)}
              filter="lines"
            />
          }
          hairlineNode={
            <CartesianHoverHairline
              hoverStore={hoverStore}
              plot={plot}
              xOf={xCategory.xOf}
              rowCount={props.data.length}
              enabled={hasVisibleLines}
            />
          }
        />
      </ChartPlotSurface>
    </CartesianHoverProvider>
  )
}
