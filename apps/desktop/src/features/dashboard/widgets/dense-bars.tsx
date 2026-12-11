import type { CSSProperties, MouseEvent } from 'react'
import type { MorphBarBox } from '@etlo/charts'
import { PlotMorphBarPath, PlotMorphStage } from '~/components/ui/chart-morph'
import { usePlotContext, usePlotHoverRow } from '~/components/ui/chart-plot'
import { cn } from '~/lib/cn'
import { textWidth } from '~/features/dashboard/text/text-fit'
import { INITIAL_ANIMATION_MS } from '~/features/dashboard/widgets/chart-draw-in-reducer'
import { OPACITY_TRANSITION } from '~/features/dashboard/widgets/chart-interaction'
import type { AxisSide, Series } from '~/features/dashboard/widgets/chart-series'
import { seriesOpacity } from '~/features/dashboard/widgets/chart-series-visibility-store'
import { hoveredColumnBand } from '~/features/dashboard/widgets/dense-bars-hover-store'
import {
  drawingX,
  overlapsRect,
  px,
  type PlacedRect,
} from '~/features/dashboard/widgets/dense-chart-geometry'
import { labelStyle } from '~/features/dashboard/widgets/print-style'
import { formatValue } from '~/lib/format'

export const BAR_CATEGORY_GAP = 0.1
export const BAR_GAP = 4
const BAR_RADIUS = 4
const BAR_LABEL_FONT_SIZE = 10.5
const BAR_LABEL_MIN_WIDTH_PX = 8
const BAR_LABEL_MIN_STACKED_HEIGHT_PX = 14
const BAR_LABEL_PAD_X_PX = 2
const BAR_LABEL_ROW_GAP_PX = 12
const BAR_LABEL_ABOVE_OFFSET_PX = 5
const BAR_LABEL_BELOW_OFFSET_PX = 12

export function barEndRadius(corner: number) {
  return Math.min(BAR_RADIUS, corner)
}

export type Stacking = 'none' | 'stacked' | 'percent'

const SIDES: AxisSide[] = ['left', 'right']

export interface Lane {
  offset: number
  width: number
}

export type Span = [from: number, to: number]

export interface BarBox {
  row: number
  x: number
  width: number
  base: number
  end: number
}

export interface EndRadius {
  base: number
  end: number
}

export interface Plot {
  x: number
  y: number
  width: number
  height: number
}

// Recharts: combineAllBarPositions lays out a category's bars by this rule, so dense bars sit where its own would.
export function barLanes(band: number, count: number): Lane[] {
  const margin = band * BAR_CATEGORY_GAP
  const room = band - 2 * margin
  const gap = room - (count - 1) * BAR_GAP > 0 ? BAR_GAP : 0
  const exact = (room - (count - 1) * gap) / count
  const width = exact > 1 ? Math.round(exact) : exact
  return Array.from({ length: count }, (_, lane) => ({ offset: margin + (width + gap) * lane, width }))
}

function numeric(value: unknown) {
  const number = Number(value ?? 0)
  return Number.isFinite(number) ? number : 0
}

function pairEnd(value: unknown) {
  return value === null || value === undefined ? Number.NaN : Number(value)
}

function cellPair(value: unknown): Span | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined
  const from = pairEnd(value[0])
  const to = pairEnd(value[1])
  return Number.isFinite(from) && Number.isFinite(to) ? [from, to] : undefined
}

export function valueSpans(
  rows: Record<string, unknown>[],
  keys: string[],
  stacking: Stacking,
): Map<string, Span[]> {
  const series = keys.map((key) => ({ key, spans: [] as Span[] }))
  for (const row of rows) {
    const sum = keys.reduce((total, key) => total + numeric(row[key]), 0)
    const scale = stacking === 'percent' && sum !== 0 ? 1 / sum : 1
    let from = 0
    for (const { key, spans } of series) {
      const to = from + numeric(row[key]) * scale
      spans.push(cellPair(row[key]) ?? [from, to])
      if (stacking !== 'none') from = to
    }
  }
  return new Map(series.map(({ key, spans }) => [key, spans]))
}

function seriesSpans(
  rows: Record<string, unknown>[],
  series: Series[],
  stacking: Stacking,
): Map<string, Span[]> {
  const spansByKey = new Map<string, Span[]>()
  for (const side of SIDES) {
    const keys = series.filter((s) => s.axis === side).map((s) => s.key)
    for (const [key, spans] of valueSpans(rows, keys, stacking)) spansByKey.set(key, spans)
  }
  return spansByKey
}

function hasLength(span: Span | undefined) {
  return span !== undefined && span[0] !== span[1]
}

export function endRounding(
  rows: Record<string, unknown>[],
  series: Series[],
  stacking: Stacking,
  precomputedSpans?: Map<string, Span[]>,
): (bar: Series, row: number) => boolean {
  if (stacking === 'none') return () => true
  const spansByKey = precomputedSpans ?? seriesSpans(rows, series, stacking)
  const stackEnds = rows.map((_, row) =>
    SIDES.map(
      (side) => series.findLast((s) => s.axis === side && hasLength(spansByKey.get(s.key)?.[row]))?.key,
    ),
  )
  return (bar, row) => stackEnds[row]?.includes(bar.key) ?? false
}

export function barBoxes(
  spans: Span[],
  lane: Lane,
  plot: Plot,
  yOf: (value: number) => number | undefined,
  includeZeroHeight = false,
): BarBox[] {
  const band = plot.width / spans.length
  const inPlot = (y: number) => Math.min(Math.max(y, plot.y), plot.y + plot.height)
  const boxes: BarBox[] = []
  for (const [row, [from, to]] of spans.entries()) {
    const base = yOf(from)
    const end = yOf(to)
    if (base === undefined || end === undefined) continue
    const box = {
      row,
      x: plot.x + row * band + lane.offset,
      width: lane.width,
      base: inPlot(base),
      end: inPlot(end),
    }
    if (box.width > 0 && (includeZeroHeight || box.base !== box.end)) boxes.push(box)
  }
  return boxes
}

// Recharts: Rectangle rounds a corner by no more than half the bar's width and half its length, as this does.
export function barPath(boxes: readonly BarBox[], radiusAt: (row: number) => EndRadius): string {
  return boxes
    .filter(({ width, base, end }) => width > 0 && Math.abs(base - end) > 0.01)
    .map(({ row, x, width, base, end }) => {
      const radius = radiusAt(row)
      const fits = Math.min(width, Math.abs(base - end)) / 2
      const atEnd = px(Math.min(radius.end, fits))
      const atBase = px(Math.min(radius.base, fits))
      const inward = base > end ? 1 : -1
      const arc = (r: number, toX: number, toY: number) =>
        r > 0 ? `A${r},${r},0,0,${inward === 1 ? 1 : 0},${px(toX)},${px(toY)}` : ''
      const right = x + width
      return (
        `M${px(x)},${px(end + inward * atEnd)}` +
        arc(atEnd, x + atEnd, end) +
        `L${px(right - atEnd)},${px(end)}` +
        arc(atEnd, right, end + inward * atEnd) +
        `L${px(right)},${px(base - inward * atBase)}` +
        arc(atBase, right - atBase, base) +
        `L${px(x + atBase)},${px(base)}` +
        arc(atBase, x, base - inward * atBase) +
        'Z'
      )
    })
    .join('')
}

export function rowAt(x: number, plot: Plot, rows: number) {
  const row = Math.floor(((x - plot.x) / plot.width) * rows)
  return Math.min(Math.max(row, 0), rows - 1)
}

export function barBaselineY(plot: Plot, yOf: (value: number) => number | undefined): number {
  const zero = yOf(0)
  if (zero === undefined || !Number.isFinite(zero)) return plot.y + plot.height
  return Math.min(Math.max(zero, plot.y), plot.y + plot.height)
}

export interface BarValueLabel {
  key: string
  row: number
  seriesKey: string
  x: number
  y: number
  text: string
  stacked: boolean
}

function barLabelY(box: BarBox, stacked: boolean): number {
  if (stacked) return (box.base + box.end) / 2
  return box.end < box.base ? box.end - BAR_LABEL_ABOVE_OFFSET_PX : box.end + BAR_LABEL_BELOW_OFFSET_PX
}

function barLabelCandidate(
  series: Series,
  box: BarBox,
  row: Record<string, unknown> | undefined,
  stacked: boolean,
  currency: string | undefined,
): { label: BarValueLabel; widthPx: number } | null {
  const value = row?.[series.key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) return null
  const text = formatValue(value, { ...labelStyle(series.print), currency })
  if (!text) return null
  const widthPx = textWidth(text, BAR_LABEL_FONT_SIZE)
  const x = box.x + box.width / 2
  const y = barLabelY(box, stacked)
  return {
    label: { key: `${series.key}-${box.row}`, row: box.row, seriesKey: series.key, x, y, text, stacked },
    widthPx,
  }
}

export function barValueLabels(
  entries: readonly { series: Series; boxes: readonly BarBox[] }[],
  rows: readonly Record<string, unknown>[],
  stacking: Stacking,
  currency?: string,
): BarValueLabel[] {
  const stacked = stacking !== 'none'
  const labels: BarValueLabel[] = []
  const placed: PlacedRect[] = []
  for (const { series, boxes } of entries) {
    for (const box of boxes) {
      const candidate = barLabelCandidate(series, box, rows[box.row], stacked, currency)
      if (!candidate) continue
      if (stacked) {
        const fits =
          Math.abs(box.base - box.end) >= BAR_LABEL_MIN_STACKED_HEIGHT_PX &&
          candidate.widthPx + BAR_LABEL_PAD_X_PX * 2 <= box.width
        if (fits) labels.push(candidate.label)
        continue
      }
      if (box.width < BAR_LABEL_MIN_WIDTH_PX) continue
      const half = candidate.widthPx / 2 + BAR_LABEL_PAD_X_PX
      const rect: PlacedRect = {
        left: candidate.label.x - half,
        right: candidate.label.x + half,
        y: candidate.label.y,
      }
      if (overlapsRect(placed, rect, BAR_LABEL_ROW_GAP_PX)) continue
      placed.push(rect)
      labels.push(candidate.label)
    }
  }
  return labels
}

export interface DenseBarsProps {
  rows: Record<string, unknown>[]
  series: Series[]
  stacking: Stacking
  endRadius: number
  openRow: number
  hatchId: (series: Series) => string
  hoveredSeries?: string | null
  highlightedRow?: number | null
  showHoverBand?: boolean
  showLabels?: boolean
  currency?: string
  animate?: boolean
  durationMs?: number
  comparisonKey?: string
  seriesIndex?: (series: Series) => number
  onPick?: (row: number, series: Series | undefined, event: MouseEvent) => void
}

function HoverBandLayer({
  highlightedRow = null,
  rowCount,
  plot,
}: {
  highlightedRow?: number | null
  rowCount: number
  plot: Plot
}) {
  const hovered = usePlotHoverRow()
  const band = hoveredColumnBand(hovered ?? highlightedRow, rowCount, plot)
  if (!band) return null
  return (
    <rect
      data-slot="chart-hover-band"
      x={band.x}
      y={band.y}
      width={band.width}
      height={band.height}
      fill="var(--muted)"
      fillOpacity={0.35}
      rx={4}
      pointerEvents="none"
    />
  )
}

function BarLabelsLayer({
  labels,
  hoveredSeries,
  animate,
  durationMs,
}: {
  labels: readonly BarValueLabel[]
  hoveredSeries: string | null
  animate: boolean
  durationMs: number
}) {
  if (labels.length === 0) return null
  const drawStyle = animate ? ({ '--chart-draw-duration': `${durationMs}ms` } as CSSProperties) : undefined
  return (
    <g className={animate ? 'chart-line-draw-in' : undefined} style={drawStyle}>
      {labels.map((label) => (
        <text
          key={label.key}
          data-bar-label=""
          x={label.x}
          y={label.y}
          textAnchor="middle"
          dominantBaseline={label.stacked ? 'central' : 'auto'}
          fontSize={BAR_LABEL_FONT_SIZE}
          opacity={seriesOpacity(label.seriesKey, hoveredSeries)}
          style={OPACITY_TRANSITION}
          className={cn(
            'pointer-events-none font-mono tracking-wide',
            label.stacked ? 'fill-background' : 'fill-foreground',
          )}
        >
          {label.text}
        </text>
      ))}
    </g>
  )
}

interface DrawnBarSeries {
  series: Series
  index: number
  boxes: BarBox[]
  morphBoxes: BarBox[]
  baselineY: number
}

function splitSeriesBoxes(boxes: BarBox[], openRow: number, isComparison: boolean) {
  if (isComparison || openRow < 0) return { closedBoxes: boxes, openBoxes: [] as BarBox[] }
  return {
    closedBoxes: boxes.filter((box) => box.row !== openRow),
    openBoxes: boxes.filter((box) => box.row === openRow),
  }
}

function toVerticalMorphBoxes(boxes: readonly BarBox[]): MorphBarBox[] {
  return boxes.map((box) => ({
    row: box.row,
    crossStart: box.x,
    crossSize: box.width,
    mainBase: box.base,
    mainEnd: box.end,
  }))
}

function fromVerticalMorphBoxes(boxes: readonly MorphBarBox[]): BarBox[] {
  return boxes.map((box) => ({
    row: box.row,
    x: box.crossStart,
    width: box.crossSize,
    base: box.mainBase,
    end: box.mainEnd,
  }))
}

function DenseSeriesLayer({
  drawn,
  radiusOf,
  openRow,
  hatchId,
  hoveredSeries,
  comparisonKey,
  pointer,
  pick,
}: {
  drawn: readonly DrawnBarSeries[]
  radiusOf: (s: Series) => (row: number) => EndRadius
  openRow: number
  hatchId: (series: Series) => string
  hoveredSeries: string | null
  comparisonKey?: string
  pointer: string | undefined
  pick: (s?: Series) => ((event: MouseEvent<SVGElement>) => void) | undefined
}) {
  return drawn.map(({ series: s, index, morphBoxes, baselineY }) => {
    const radius = radiusOf(s)
    const buildPath = (nextBoxes: readonly MorphBarBox[]) =>
      barPath(fromVerticalMorphBoxes(nextBoxes), radius)
    const isComparison = s.key === comparisonKey
    const { closedBoxes, openBoxes } = splitSeriesBoxes(morphBoxes, openRow, isComparison)
    const closedMorphBoxes = toVerticalMorphBoxes(closedBoxes)
    const openMorphBoxes = toVerticalMorphBoxes(openBoxes)
    return (
      <g
        key={`${s.key}:${s.label}`}
        className={pointer}
        opacity={seriesOpacity(s.key, hoveredSeries)}
        style={OPACITY_TRANSITION}
        onClick={pick(s)}
      >
        {closedBoxes.length > 0 && (
          <PlotMorphBarPath
            dataSlot={isComparison ? 'chart-comparison-bar' : 'chart-bar'}
            dataSeries={index}
            path={barPath(closedBoxes, radius)}
            boxes={closedMorphBoxes}
            buildPath={buildPath}
            zeroMain={baselineY}
            fill={isComparison ? s.color : `var(--color-${s.key})`}
            fillOpacity={isComparison ? 0.3 : undefined}
          />
        )}
        {openBoxes.length > 0 && (
          <PlotMorphBarPath
            dataSlot="chart-bar"
            dataSeries={index}
            path={barPath(openBoxes, radius)}
            boxes={openMorphBoxes}
            buildPath={buildPath}
            zeroMain={baselineY}
            fill={`url(#${hatchId(s)})`}
          />
        )}
      </g>
    )
  })
}

function buildDrawnBars(
  rows: Record<string, unknown>[],
  series: Series[],
  stacking: Stacking,
  plot: Plot,
  scales: Record<AxisSide, ((value: number) => number | undefined) | undefined>,
  seriesIndex?: (series: Series) => number,
): { drawn: DrawnBarSeries[]; rounds: (bar: Series, row: number) => boolean } {
  const lanes = barLanes(plot.width / rows.length, stacking === 'none' ? series.length : 1)
  const spansByKey = seriesSpans(rows, series, stacking)
  const rounds = endRounding(rows, series, stacking, spansByKey)
  const drawn: DrawnBarSeries[] = []
  for (const [i, s] of series.entries()) {
    const yOf = scales[s.axis]
    const lane = stacking === 'none' ? lanes[i] : lanes[0]
    const spans = spansByKey.get(s.key)
    if (!yOf || !lane || !spans) continue
    const stacked = stacking !== 'none'
    const allBoxes = barBoxes(spans, lane, plot, yOf, stacked)
    drawn.push({
      series: s,
      index: seriesIndex ? seriesIndex(s) : i,
      boxes: stacked ? allBoxes.filter((b) => b.base !== b.end) : allBoxes,
      morphBoxes: allBoxes,
      baselineY: barBaselineY(plot, yOf),
    })
  }
  return { drawn, rounds }
}

function makeBarPicker(
  onPick: DenseBarsProps['onPick'],
  plot: Plot,
  rowCount: number,
): (s?: Series) => ((event: MouseEvent<SVGElement>) => void) | undefined {
  return (s?: Series) =>
    onPick &&
    ((event: MouseEvent<SVGElement>) => {
      const x = drawingX(event)
      if (x !== undefined) onPick(rowAt(x, plot, rowCount), s, event)
    })
}

function resolveBarOptions(props: DenseBarsProps) {
  return {
    hoveredSeries: props.hoveredSeries ?? null,
    showHoverBand: props.showHoverBand ?? true,
    showLabels: props.showLabels ?? false,
    animate: props.animate ?? false,
    durationMs: props.durationMs ?? INITIAL_ANIMATION_MS,
  }
}

function firstBaselineY(drawn: readonly DrawnBarSeries[]): number | undefined {
  return drawn[0]?.baselineY
}

function barOrigin(drawn: readonly DrawnBarSeries[], plot: Plot): string {
  const baseline = firstBaselineY(drawn) ?? plot.y + plot.height
  return `0px ${baseline}px`
}

function barResetKey(drawn: readonly DrawnBarSeries[], stacking: Stacking, openRow: number): string {
  if (stacking === 'none') return String(openRow)
  return `${drawn.map((entry) => entry.series.label).join('\0')}|${openRow}`
}

export function DenseBars(props: DenseBarsProps) {
  const {
    rows,
    series,
    stacking,
    endRadius,
    openRow,
    hatchId,
    currency,
    comparisonKey,
    seriesIndex,
    onPick,
  } = props
  const options = resolveBarOptions(props)
  const ctx = usePlotContext()
  const plot = ctx?.plot
  if (!plot || rows.length === 0) return null

  const scales = { left: ctx.yLeft?.map, right: ctx.yRight?.map }
  const { drawn, rounds } = buildDrawnBars(rows, series, stacking, plot, scales, seriesIndex)
  const radiusOf =
    (s: Series) =>
    (row: number): EndRadius => ({ base: 0, end: rounds(s, row) ? endRadius : 0 })
  const labelDrawn = comparisonKey ? drawn.filter((entry) => entry.series.key !== comparisonKey) : drawn
  const labels = options.showLabels ? barValueLabels(labelDrawn, rows, stacking, currency) : []
  const pick = makeBarPicker(onPick, plot, rows.length)
  const pointer = onPick ? 'cursor-pointer' : undefined

  return (
    <>
      {options.showHoverBand && (
        <HoverBandLayer highlightedRow={props.highlightedRow} rowCount={rows.length} plot={plot} />
      )}
      <g>
        <rect {...plot} fill="transparent" className={pointer} onClick={pick()} />
        <PlotMorphStage
          animate={options.animate}
          durationMs={options.durationMs}
          kind="bar"
          plot={plot}
          zeroY={firstBaselineY(drawn)}
          resetKey={barResetKey(drawn, stacking, openRow)}
          origin={barOrigin(drawn, plot)}
        >
          <DenseSeriesLayer
            drawn={drawn}
            radiusOf={radiusOf}
            openRow={openRow}
            hatchId={hatchId}
            hoveredSeries={options.hoveredSeries}
            comparisonKey={comparisonKey}
            pointer={pointer}
            pick={pick}
          />
        </PlotMorphStage>
      </g>
      <BarLabelsLayer
        labels={labels}
        hoveredSeries={options.hoveredSeries}
        animate={options.animate}
        durationMs={options.durationMs}
      />
    </>
  )
}
