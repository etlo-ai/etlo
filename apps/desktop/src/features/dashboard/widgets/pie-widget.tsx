import type { KeyboardEvent, MouseEvent } from 'react'
import { hitTestPie, pieSectors, px, type PieSector } from '@etlo/charts'
import { ChartContainer, ChartLegendContent, useChartSize } from '~/components/ui/chart'
import { ChartPlotSurface, PlotAnimatedGroup, stepAxisEvent } from '~/components/ui/chart-plot'
import { useChartAnimates } from './chart-animation'
import { createChartHoverStore } from './chart-hover-store'
import {
  chartConfig,
  chartLegendSlots,
  legendLayoutProps,
  legendPayload,
  OPACITY_TRANSITION,
  useSeriesVisibility,
} from './chart-interaction'
import { asArray, resolveColor, type Result, type Series } from './chart-series'
import { seriesOpacity } from './chart-series-visibility-store'
import { buildPieTooltip } from './chart-tooltip'
import { TooltipBody } from './chart-tooltip-content'
import { labelStyle, printStyle } from './print-style'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { WidgetEmpty } from '~/features/dashboard/widgets/widget-empty'

const clickPoint = (event: MouseEvent) => ({ x: event.clientX, y: event.clientY })

type Labeled = Pick<Series, 'key' | 'label' | 'color' | 'print'>

interface PieSlice {
  readonly key: string
  readonly index: number
  readonly value: number
  readonly rawValue: number | null
  readonly fill: string
}

const RADIAN = Math.PI / 180
const SLICE_LABEL_SIZE = 11
const PIE_INNER_SHARE = 0.55
const PIE_OUTER_SHARE = 0.8
const CENTER_CHAR_WIDTH_PX = 11
const CENTER_LABEL_HEIGHT_PX = 40

const sliceLabelFill = (fill: string) => `oklch(from ${fill} clamp(0.2, (0.65 - l) * 1000, 0.99) 0 0)`

function SliceLabel({
  sector,
  cx,
  cy,
  innerRadius,
  outerRadius,
  fill,
  text,
}: {
  sector: PieSector
  cx: number
  cy: number
  innerRadius: number
  outerRadius: number
  fill: string
  text: string
}) {
  const radius = (innerRadius + outerRadius) / 2
  const angle = -sector.midAngleDeg * RADIAN
  const x = cx + radius * Math.cos(angle)
  const y = cy + radius * Math.sin(angle)
  const width = text.length * SLICE_LABEL_SIZE * 0.62
  const height = SLICE_LABEL_SIZE
  const cos = Math.abs(Math.cos(angle))
  const sin = Math.abs(Math.sin(angle))
  const radialRoom = outerRadius - innerRadius - 4
  const arcRoom = radius * Math.abs(sector.endAngleDeg - sector.startAngleDeg) * RADIAN - 6
  if (width * cos + height * sin > radialRoom || width * sin + height * cos > arcRoom) return null
  return (
    <text
      x={px(x)}
      y={px(y)}
      data-slot="chart-slice-label"
      textAnchor="middle"
      dominantBaseline="central"
      fontSize={SLICE_LABEL_SIZE}
      className="pointer-events-none font-semibold tabular-nums"
      style={{ fill: sliceLabelFill(fill) }}
    >
      {text}
    </text>
  )
}

function PieCenterLabel({ value, width, height }: { value: string; width: number; height: number }) {
  const hole = PIE_INNER_SHARE * Math.max(0, Math.min(width, height) - 10)
  if (value.length * CENTER_CHAR_WIDTH_PX > hole - 8 || hole < CENTER_LABEL_HEIGHT_PX) return null
  const cx = px(width / 2)
  const cy = px(height / 2)
  return (
    <text x={cx} y={cy} textAnchor="middle" dominantBaseline="central" className="pointer-events-none">
      <tspan x={cx} y={px(cy - 8)} className="fill-foreground text-lg font-semibold">
        {value}
      </tspan>
      <tspan x={cx} y={px(cy + 10)} className="fill-muted-foreground text-xs">
        Total
      </tspan>
    </text>
  )
}

interface PieWidgetProps {
  widget: WidgetDef
  result: Result
  currency?: string
  syncedColors?: ReadonlyMap<string, string>
  onPick?: (pick: ChartPick) => void
  inEditor?: boolean
}

export function PieWidget(props: PieWidgetProps) {
  if (props.result.rows.length === 0) return <WidgetEmpty />
  return <PieWidgetBody {...props} />
}

function pieColumns(widget: WidgetDef, result: Result) {
  return {
    x: widget.x ?? result.columns[0]?.name ?? '',
    y: asArray(widget.y)[0] ?? result.columns[1]?.name ?? '',
  }
}

function buildPieLegend(
  series: readonly Labeled[],
  legendValue: (item: { value?: unknown }) => string | null,
  position: WidgetDef['legend'],
  legendProps: ReturnType<typeof useSeriesVisibility>['legendProps'],
) {
  if (position === 'none') return undefined
  return (
    <ChartLegendContent
      payload={legendPayload(series)}
      itemValue={legendValue}
      {...legendLayoutProps(position)}
      {...legendProps}
      className={position === 'right' ? undefined : 'max-h-[4.5rem] flex-wrap overflow-y-auto'}
    />
  )
}

interface PiePlotCanvasProps {
  visibleSeries: readonly Labeled[]
  visibleData: readonly PieSlice[]
  total: number
  isDonut: boolean
  showLabels: boolean
  showCenter: boolean
  hoveredKey: string | null
  currency?: string
  animate: boolean
  durationMs: number
  compact: (value: number) => string
  onPickIndex?: (rowIndex: number, event: MouseEvent) => void
}

function PieSlicesLayer({
  sectors,
  visibleData,
  cx,
  cy,
  innerRadius,
  outerRadius,
  showLabels,
  hoveredKey,
  compact,
  onPickIndex,
}: {
  sectors: readonly PieSector[]
  visibleData: readonly PieSlice[]
  cx: number
  cy: number
  innerRadius: number
  outerRadius: number
  showLabels: boolean
  hoveredKey: string | null
  compact: (value: number) => string
  onPickIndex?: (rowIndex: number, event: MouseEvent) => void
}) {
  return (
    <>
      {sectors.map((sector) => {
        const slice = visibleData[sector.index]
        if (!slice) return null
        return (
          <path
            key={slice.key}
            data-slot="chart-slice"
            data-series={slice.index}
            d={sector.path}
            fill={slice.fill}
            fillRule="evenodd"
            stroke="var(--card)"
            strokeWidth={2}
            strokeLinejoin="round"
            opacity={seriesOpacity(slice.key, hoveredKey)}
            style={OPACITY_TRANSITION}
            className={onPickIndex ? 'cursor-pointer' : undefined}
            onClick={
              onPickIndex
                ? (event) => {
                    event.stopPropagation()
                    onPickIndex(slice.index, event)
                  }
                : undefined
            }
          />
        )
      })}
      {showLabels &&
        sectors.map((sector) => {
          const slice = visibleData[sector.index]
          if (!slice) return null
          return (
            <SliceLabel
              key={`label-${slice.key}`}
              sector={sector}
              cx={cx}
              cy={cy}
              innerRadius={innerRadius}
              outerRadius={outerRadius}
              fill={slice.fill}
              text={compact(slice.value)}
            />
          )
        })}
    </>
  )
}

function PieHoverTooltip({
  hoverStore,
  sectors,
  cx,
  cy,
  innerRadius,
  outerRadius,
  visibleData,
  visibleSeries,
  total,
  currency,
}: {
  hoverStore: ReturnType<typeof createChartHoverStore<number>>
  sectors: readonly PieSector[]
  cx: number
  cy: number
  innerRadius: number
  outerRadius: number
  visibleData: readonly PieSlice[]
  visibleSeries: readonly Labeled[]
  total: number
  currency: string | undefined
}) {
  const sectorIndex = useStore(hoverStore)
  if (sectorIndex === null) return null
  const sector = sectors.find((s) => s.index === sectorIndex)
  const slice = visibleData[sectorIndex]
  const series = visibleSeries[sectorIndex]
  if (!sector || !slice || !series) return null
  const anchor = sectorTooltipPoint(sector, cx, cy, innerRadius, outerRadius)
  const model = buildPieTooltip({
    entry: { key: slice.key, value: slice.value, color: slice.fill },
    series,
    total,
    currency,
  })
  return <TooltipBody model={model} coordinate={{ x: anchor.x, y: anchor.y }} />
}

function sectorTooltipPoint(
  sector: PieSector,
  cx: number,
  cy: number,
  innerRadius: number,
  outerRadius: number,
): { x: number; y: number } {
  const radius = (innerRadius + outerRadius) / 2
  const angle = -sector.midAngleDeg * RADIAN
  return {
    x: cx + radius * Math.cos(angle),
    y: cy + radius * Math.sin(angle),
  }
}

function PiePlotCanvas({
  visibleSeries,
  visibleData,
  total,
  isDonut,
  showLabels,
  showCenter,
  hoveredKey,
  currency,
  animate,
  durationMs,
  compact,
  onPickIndex,
}: PiePlotCanvasProps) {
  const size = useChartSize()
  const hoverStore = useLocalStore(() => createChartHoverStore<number>())
  if (!size) return null

  const { width, height } = size
  const cx = width / 2
  const cy = height / 2
  const halfBox = Math.max(0, Math.min(width, height) - 10) / 2
  const outerRadius = halfBox * PIE_OUTER_SHARE
  const innerRadius = isDonut ? halfBox * PIE_INNER_SHARE : 0
  const sectors = pieSectors({
    values: visibleData.map((d) => d.value),
    cx,
    cy,
    innerRadiusPx: innerRadius,
    outerRadiusPx: outerRadius,
  })

  function handleMove(event: MouseEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    const x = event.clientX - rect.left
    const y = event.clientY - rect.top
    const hit = hitTestPie(x, y, cx, cy, innerRadius, outerRadius, sectors)
    hoverStore.set(hit)
  }

  function handleClick(event: MouseEvent<HTMLDivElement>) {
    if (!onPickIndex) return
    const rect = event.currentTarget.getBoundingClientRect()
    const hit = hitTestPie(
      event.clientX - rect.left,
      event.clientY - rect.top,
      cx,
      cy,
      innerRadius,
      outerRadius,
      sectors,
    )
    const slice = hit !== null ? visibleData[hit] : undefined
    if (slice) onPickIndex(slice.index, event)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const currentIdx = hoverStore.getSnapshot()
    const currentPos = currentIdx === null ? null : sectors.findIndex((s) => s.index === currentIdx)
    const nextPos = stepAxisEvent(currentPos === -1 ? null : currentPos, sectors.length, event)
    if (nextPos === undefined) return
    event.preventDefault()
    if (nextPos === null) {
      hoverStore.clear()
      return
    }
    const sector = sectors[nextPos]
    if (sector) hoverStore.set(sector.index)
  }

  return (
    <ChartPlotSurface
      width={width}
      height={height}
      tabIndex={0}
      ariaLabel="Pie chart"
      onMouseMove={handleMove}
      onMouseLeave={hoverStore.clear}
      onKeyDown={handleKeyDown}
      onBlur={hoverStore.clear}
      onClick={onPickIndex ? handleClick : undefined}
      tooltip={
        <PieHoverTooltip
          hoverStore={hoverStore}
          sectors={sectors}
          cx={cx}
          cy={cy}
          innerRadius={innerRadius}
          outerRadius={outerRadius}
          visibleData={visibleData}
          visibleSeries={visibleSeries}
          total={total}
          currency={currency}
        />
      }
    >
      <PlotAnimatedGroup
        animate={animate}
        durationMs={durationMs}
        kind="pop"
        origin={`${px(cx)}px ${px(cy)}px`}
      >
        <PieSlicesLayer
          sectors={sectors}
          visibleData={visibleData}
          cx={cx}
          cy={cy}
          innerRadius={innerRadius}
          outerRadius={outerRadius}
          showLabels={showLabels}
          hoveredKey={hoveredKey}
          compact={compact}
          onPickIndex={onPickIndex}
        />
        {showCenter && <PieCenterLabel value={compact(total)} width={width} height={height} />}
      </PlotAnimatedGroup>
    </ChartPlotSurface>
  )
}

function PieWidgetBody({ widget, result, currency, syncedColors, onPick, inEditor = false }: PieWidgetProps) {
  const { animate, drawingKey, durationMs } = useChartAnimates(result, { bars: 0, points: 0 })
  const { x, y } = pieColumns(widget, result)
  const columns = widget.columns ?? {}
  const print = printStyle(widget, y)
  const series: Labeled[] = result.rows.map((row, i) => {
    const name = String(row[x] ?? '(none)')
    return {
      key: `s${i}`,
      label: columns[name]?.label ?? name,
      color: resolveColor(columns[name]?.color ?? syncedColors?.get(name), i),
      print,
    }
  })
  const data: PieSlice[] = result.rows.map((row, i) => {
    const raw = row[y]
    const finite = typeof raw === 'number' && Number.isFinite(raw) ? raw : null
    return {
      key: `s${i}`,
      index: i,
      value: finite !== null && finite > 0 ? finite : 0,
      rawValue: finite,
      fill: `var(--color-s${i})`,
    }
  })
  function pickRow(index: number, event: MouseEvent) {
    const row = result.rows[index]
    if (row && onPick) onPick({ x: { column: x, value: row[x] }, anchor: clickPoint(event) })
  }
  const visibility = useSeriesVisibility(
    series,
    inEditor,
    onPick
      ? (item, event) =>
          pickRow(
            data.findIndex((d) => d.key === item.value),
            event,
          )
      : undefined,
  )
  const visibleSeries = series.filter((s) => !visibility.hidden.has(s.key))
  const visibleData = data.filter((d) => !visibility.hidden.has(d.key))
  const total = visibleData.reduce((sum, d) => sum + d.value, 0)
  const compact = (value: number) => formatValue(value, { ...labelStyle(print), currency })
  const rawByKey = new Map(data.map((d) => [d.key, d.rawValue]))
  const legendValue = (item: { value?: unknown }) => {
    const value = rawByKey.get(String(item.value))
    return typeof value === 'number' ? compact(value) : null
  }
  const isDonut = widget.donut !== false
  const legend = buildPieLegend(series, legendValue, widget.legend, visibility.legendProps)
  const showCenter = isDonut && print.format !== 'percent'

  return (
    <ChartContainer
      key={drawingKey}
      config={chartConfig(series)}
      className="mx-auto aspect-auto h-full min-h-24 w-full"
      {...chartLegendSlots(legend, widget.legend)}
    >
      <PiePlotCanvas
        visibleSeries={visibleSeries}
        visibleData={visibleData}
        total={total}
        isDonut={isDonut}
        showLabels={Boolean(widget.labels)}
        showCenter={showCenter}
        hoveredKey={visibility.hovered}
        currency={currency}
        animate={animate}
        durationMs={durationMs}
        compact={compact}
        onPickIndex={onPick ? pickRow : undefined}
      />
    </ChartContainer>
  )
}
