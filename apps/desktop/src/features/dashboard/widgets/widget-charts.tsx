import { useId, type MouseEvent } from 'react'
import { isOpenBucket } from '@etlo/calendar'
import { ChartContainer } from '~/components/ui/chart'
import {
  chartSeries,
  effectiveSeries,
  leftAxisFloor,
  valueDomain,
  type Result,
  type Series,
} from './chart-series'
import { useChartAnimates } from './chart-animation'
import { buildSeriesLegend, chartConfig, chartLegendSlots, useSeriesVisibility } from './chart-interaction'
import { COMPARISON_KEY, prepareChartOverlay, type ChartOverlay } from './chart-overlay'
import { CartesianCanvas } from './cartesian-canvas'
import { barEndRadius, type Stacking } from './dense-bars'
import { HorizontalBarChart } from './horizontal-bar-chart'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { grainLabel, inferGrain } from '~/features/dashboard/filters/grain'
import { useProjectToday } from '~/features/dashboard/filters/project-today'
import type { Grain, WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { useCornerRadius } from '~/lib/use-appearance'
import { tickStyle } from './print-style'
import { WidgetEmpty } from '~/features/dashboard/widgets/widget-empty'

export { PieWidget } from './pie-widget'

const clickPoint = (event: MouseEvent) => ({ x: event.clientX, y: event.clientY })

interface ChartWidgetProps {
  widget: WidgetDef
  result: Result
  grain?: Grain | null
  breakdown?: string | null
  currency?: string
  syncedColors?: ReadonlyMap<string, string>
  overlay?: ChartOverlay
  highlightedRowIndex?: number
  onHoverRow?: (rowIndex: number | null) => void
  onPick?: (pick: ChartPick) => void
  inEditor?: boolean
}

export function ChartWidget(props: ChartWidgetProps) {
  if (props.result.rows.length === 0) return <WidgetEmpty />
  return <ChartWidgetBody {...props} />
}

function HatchDefs({
  openIndex,
  barSeries,
  hatchId,
}: {
  openIndex: number
  barSeries: readonly Series[]
  hatchId: (s: Series) => string
}) {
  if (openIndex < 0 || barSeries.length === 0) return null
  return (
    <defs>
      {barSeries.map((s) => (
        <pattern
          key={s.key}
          id={hatchId(s)}
          width="6"
          height="6"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width="6" height="6" fill={`var(--color-${s.key})`} fillOpacity={0.18} />
          <rect width="2.5" height="6" fill={`var(--color-${s.key})`} />
        </pattern>
      ))}
    </defs>
  )
}

function ChartWidgetBody({
  widget,
  result,
  grain = null,
  breakdown = null,
  currency,
  syncedColors,
  overlay,
  highlightedRowIndex,
  onHoverRow,
  onPick,
  inEditor = false,
}: ChartWidgetProps) {
  const endRadius = barEndRadius(useCornerRadius())
  const { x, series, data: rawData, axes } = chartSeries(widget, result, breakdown, syncedColors)
  const prepared = prepareChartOverlay(rawData, series, overlay)
  const data = prepared.rows
  const labelGrain = grain ?? inferGrain(data.map((row) => row[x]))
  const today = useProjectToday()
  const openIndex =
    labelGrain === null ? -1 : data.findLastIndex((row) => isOpenBucket(row[x], labelGrain, today))
  const openX = openIndex >= 0 ? data[openIndex]?.[x] : undefined
  const xLabel = labelGrain === null ? undefined : (value: unknown) => grainLabel(value, labelGrain)
  const tooltipLabel =
    xLabel && openX !== undefined
      ? (value: unknown) => (value === openX ? `${xLabel(value)} · so far` : xLabel(value))
      : xLabel
  const patternPrefix = useId().replaceAll(':', '')
  const hatchId = (s: Series) => `${patternPrefix}-hatch-${s.key}`
  const effectiveStacked = series.length > 1 && !prepared.hasComparison ? widget.stacked : undefined
  const seriesColumn = effectiveSeries(widget, breakdown)
  const seriesPick = (s: Series) =>
    seriesColumn !== undefined && s.name !== undefined ? { column: seriesColumn, value: s.value } : undefined
  function densePick(row: number, s: Series | undefined, event: MouseEvent) {
    const isComparison = s?.key === COMPARISON_KEY
    onPick?.({
      x: { column: x, value: data[row]?.[x] },
      series: isComparison ? undefined : s && seriesPick(s),
      comparison: isComparison ? true : undefined,
      anchor: clickPoint(event),
    })
  }
  function pickLegendItem(item: { dataKey?: unknown }, event: MouseEvent) {
    const s = series.find((candidate) => candidate.key === String(item.dataKey))
    const picked = s && seriesPick(s)
    if (picked) onPick?.({ series: picked, anchor: clickPoint(event) })
  }
  const legendPickable = onPick !== undefined && seriesColumn !== undefined
  const visibility = useSeriesVisibility(series, inEditor, legendPickable ? pickLegendItem : undefined)
  const visibleSeries = series.filter((s) => !visibility.hidden.has(s.key))
  const config = chartConfig(series)
  const compact = (value: number) => formatValue(value, { ...tickStyle(axes.left), currency })
  const domain = valueDomain(widget.yAxis, leftAxisFloor(data, visibleSeries, Boolean(effectiveStacked)))
  const barSeries = series.filter((s) => s.mark === 'bar')
  const visibleBarSeries = visibleSeries.filter((s) => s.mark === 'bar')
  const visibleLineSeries = widget.type === 'area' ? [] : visibleSeries.filter((s) => s.mark === 'line')
  const longLabels = xLabel === undefined && data.some((row) => String(row[x] ?? '').length > 10)
  const allBarsLeft = barSeries.length === series.length && axes.right === null
  const horizontal =
    widget.type === 'bar' &&
    allBarsLeft &&
    !prepared.active &&
    (widget.orientation === 'horizontal' || (!widget.orientation && longLabels))
  const { animate, drawingKey, durationMs } = useChartAnimates(result, { bars: 0, points: 0 })
  const hatches = <HatchDefs openIndex={openIndex} barSeries={barSeries} hatchId={hatchId} />
  const stacking: Stacking =
    effectiveStacked === 'percent' ? 'percent' : effectiveStacked ? 'stacked' : 'none'
  const legend = buildSeriesLegend(series, widget.legend, visibility.legendProps)

  if (horizontal) {
    return (
      <HorizontalBarChart
        drawingKey={drawingKey}
        config={config}
        data={data}
        x={x}
        series={barSeries}
        visibleSeries={visibleBarSeries}
        stacking={stacking}
        endRadius={endRadius}
        openRow={openIndex}
        hatchId={hatchId}
        hoveredSeries={visibility.hovered}
        legend={legend}
        legendPosition={widget.legend}
        xAxisLabel={widget.xAxis?.label}
        yAxisLabel={widget.yAxis?.label}
        lineLabelled={(widget.referenceLines ?? []).some((line) => line.label)}
        hasValueLabels={Boolean(widget.labels)}
        currency={currency}
        labelGrain={labelGrain}
        xLabel={xLabel}
        tooltipLabel={tooltipLabel}
        compact={compact}
        domain={domain}
        hatches={hatches}
        referenceLines={widget.referenceLines}
        animate={animate}
        durationMs={durationMs}
        onPick={onPick ? densePick : undefined}
      />
    )
  }

  const barSeriesWithOverlay =
    widget.type === 'bar' && prepared.comparisonSeries !== null
      ? [prepared.comparisonSeries, ...visibleBarSeries]
      : visibleBarSeries

  return (
    <ChartContainer
      key={drawingKey}
      config={config}
      className="aspect-auto h-full min-h-24 w-full"
      {...chartLegendSlots(legend, widget.legend)}
    >
      <CartesianCanvas
        widget={widget}
        data={data}
        x={x}
        series={series}
        visibleSeries={visibleSeries}
        visibleBarSeries={visibleBarSeries}
        visibleLineSeries={visibleLineSeries}
        barSeriesWithOverlay={barSeriesWithOverlay}
        axes={axes}
        prepared={prepared}
        overlay={overlay}
        stacking={stacking}
        domain={domain}
        endRadius={endRadius}
        openIndex={openIndex}
        hatchId={hatchId}
        hatches={hatches}
        hoveredSeries={visibility.hovered}
        highlightedRowIndex={highlightedRowIndex}
        labelGrain={labelGrain}
        xLabel={xLabel}
        tooltipLabel={tooltipLabel}
        currency={currency}
        animate={animate}
        durationMs={durationMs}
        connectNulls={widget.missing === 'connect'}
        labelled={Boolean(widget.labels) && !effectiveStacked}
        onHoverRow={onHoverRow}
        onPick={onPick ? densePick : undefined}
      />
    </ChartContainer>
  )
}
