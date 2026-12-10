import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { asArray, resolveColor, xyColumns, type Result } from '~/features/dashboard/widgets/chart-series'
import { printStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import type { WidgetDef } from '~/lib/engine'
import { formatValue, humanize } from '~/lib/format'

export const MIN_DOT_R = 3
export const DOT_R = 5
export const MAX_BUBBLE_R = 18
export const MAX_POINT_LABELS = 40

const NO_SERIES_VALUE = '(none)'

export interface ScatterPoint {
  row: number
  x: number
  y: number
  size: number | null
  radius: number
  label: string | null
  labelled: boolean
}

export interface ScatterSeries {
  // CSS: a custom property's name can't hold a space, so a series is keyed s0, s1… rather than by its name.
  key: string
  label: string
  color: string
  name: string | undefined
  value: unknown
  points: ScatterPoint[]
}

export interface ScatterAxis {
  column: string
  label: string
  print: PrintStyle
}

export interface ScatterPlot {
  x: ScatterAxis
  y: ScatterAxis
  size: ScatterAxis | null
  split: { column: string; label: string } | null
  labelColumn: string | null
  series: ScatterSeries[]
}

type Columns = NonNullable<WidgetDef['columns']>

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

function axis(widget: WidgetDef, column: string, inherit: boolean): ScatterAxis {
  return {
    column,
    label: widget.columns?.[column]?.label ?? humanize(column),
    print: printStyle(widget, column, { inherit }),
  }
}

function plottedRows(widget: WidgetDef, result: Result, x: string, y: string): ScatterPoint[] {
  const points: ScatterPoint[] = []
  result.rows.forEach((row, index) => {
    const xValue = row[x]
    const yValue = row[y]
    if (!finite(xValue) || !finite(yValue)) return
    const size = widget.size === undefined ? null : row[widget.size]
    const label = widget.label === undefined ? null : row[widget.label]
    points.push({
      row: index,
      x: xValue,
      y: yValue,
      size: finite(size) ? size : null,
      radius: DOT_R,
      label: label === null || label === undefined ? null : String(label),
      labelled: false,
    })
  })
  return points
}

function bubbleRadius(size: number | null, largest: number): number {
  if (size === null) return DOT_R
  if (size <= 0) return MIN_DOT_R
  return Math.max(MIN_DOT_R, MAX_BUBBLE_R * Math.sqrt(size / largest))
}

function sizeBubbles(points: ScatterPoint[]) {
  const sizes = points.flatMap((point) => (point.size === null ? [] : [point.size]))
  const largest = Math.max(...sizes)
  if (sizes.length === 0 || largest <= 0 || largest === Math.min(...sizes)) return
  for (const point of points) point.radius = bubbleRadius(point.size, largest)
}

function markLabelled(points: ScatterPoint[], sized: boolean) {
  const named = points.filter((point) => point.label !== null)
  const ranked = sized ? named.toSorted((a, b) => b.radius - a.radius) : named
  for (const point of ranked.slice(0, MAX_POINT_LABELS)) point.labelled = true
}

function loneSeries(
  points: ScatterPoint[],
  y: ScatterAxis,
  columns: Columns,
  syncedColors?: ReadonlyMap<string, string>,
): ScatterSeries[] {
  if (points.length === 0) return []
  const color = resolveColor(columns[y.column]?.color ?? syncedColors?.get(y.column), 0)
  return [{ key: 's0', label: y.label, color, name: undefined, value: undefined, points }]
}

function namedSeries(
  name: string,
  value: unknown,
  index: number,
  columns: Columns,
  syncedColors?: ReadonlyMap<string, string>,
): ScatterSeries {
  return {
    key: `s${index}`,
    label: columns[name]?.label ?? name,
    color: resolveColor(columns[name]?.color ?? syncedColors?.get(name), index),
    name,
    value,
    points: [],
  }
}

function splitSeries(
  split: string,
  result: Result,
  points: ScatterPoint[],
  columns: Columns,
  syncedColors?: ReadonlyMap<string, string>,
) {
  const byName = new Map<string, ScatterSeries>()
  for (const point of points) {
    const value = result.rows[point.row]?.[split] ?? null
    const name = String(value ?? NO_SERIES_VALUE)
    const series = byName.get(name) ?? namedSeries(name, value, byName.size, columns, syncedColors)
    byName.set(name, series)
    series.points.push(point)
  }
  return [...byName.values()]
}

function drawnPoints(widget: WidgetDef, result: Result, x: string, y: string): ScatterPoint[] {
  const points = plottedRows(widget, result, x, y)
  const sized = widget.size !== undefined
  if (sized) sizeBubbles(points)
  if (widget.labels && widget.label !== undefined) markLabelled(points, sized)
  return points
}

export function scatterMeasures(widget: WidgetDef): string[] {
  return [widget.x, ...asArray(widget.y), widget.size].filter((name) => name !== undefined)
}

function largestFirst(series: ScatterSeries[]) {
  for (const each of series) each.points.sort((a, b) => b.radius - a.radius)
}

function splitOf(widget: WidgetDef, columns: Columns): ScatterPlot['split'] {
  if (widget.series === undefined) return null
  return { column: widget.series, label: columns[widget.series]?.label ?? humanize(widget.series) }
}

export function scatterPlot(
  widget: WidgetDef,
  result: Result,
  syncedColors?: ReadonlyMap<string, string>,
): ScatterPlot {
  const columns = widget.columns ?? {}
  const named = xyColumns(widget)
  const x = axis(widget, named.x, false)
  const y = axis(widget, named.y, true)
  const size = widget.size === undefined ? null : axis(widget, widget.size, false)
  const points = drawnPoints(widget, result, x.column, y.column)
  const series =
    widget.series === undefined
      ? loneSeries(points, y, columns, syncedColors)
      : splitSeries(widget.series, result, points, columns, syncedColors)
  if (size) largestFirst(series)
  return { x, y, size, split: splitOf(widget, columns), labelColumn: widget.label ?? null, series }
}

interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface DrawnPoint {
  point: ScatterPoint
  cx: number
  cy: number
}

export interface LabelRoom {
  bounds: Box
  textWidthPx: (text: string) => number
  lineHeightPx: number
  gapPx: number
}

export interface PlacedLabel {
  point: ScatterPoint
  x: number
  y: number
  anchor: 'start' | 'end' | 'middle'
}

interface LabelSpot extends PlacedLabel {
  box: Box
}

function labelSpots({ point, cx, cy }: DrawnPoint, room: LabelRoom): LabelSpot[] {
  const width = room.textWidthPx(point.label ?? '')
  const height = room.lineHeightPx
  const reach = point.radius + room.gapPx
  const beside = { y: cy - height / 2, width, height }
  const over = { x: cx - width / 2, width, height }
  return [
    { point, x: cx + reach, y: cy, anchor: 'start', box: { ...beside, x: cx + reach } },
    { point, x: cx - reach, y: cy, anchor: 'end', box: { ...beside, x: cx - reach - width } },
    {
      point,
      x: cx,
      y: cy - reach - height / 2,
      anchor: 'middle',
      box: { ...over, y: cy - reach - height },
    },
    { point, x: cx, y: cy + reach + height / 2, anchor: 'middle', box: { ...over, y: cy + reach } },
  ]
}

const inside = (box: Box, bounds: Box) =>
  box.x >= bounds.x &&
  box.y >= bounds.y &&
  box.x + box.width <= bounds.x + bounds.width &&
  box.y + box.height <= bounds.y + bounds.height

const boxesOverlap = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

function coversPoint(box: Box, { cx, cy, point }: DrawnPoint) {
  const nearestX = Math.max(box.x, Math.min(cx, box.x + box.width))
  const nearestY = Math.max(box.y, Math.min(cy, box.y + box.height))
  return Math.hypot(cx - nearestX, cy - nearestY) < point.radius
}

export function placePointLabels(drawn: readonly DrawnPoint[], room: LabelRoom): PlacedLabel[] {
  const taken: Box[] = []
  const placed: PlacedLabel[] = []
  const labelled = drawn.filter((each) => each.point.labelled && each.point.label !== null)
  for (const own of labelled.toSorted((a, b) => b.point.radius - a.point.radius)) {
    const others = drawn.filter((other) => other !== own)
    const clear = labelSpots(own, room).find(
      ({ box }) =>
        inside(box, room.bounds) &&
        !taken.some((label) => boxesOverlap(box, label)) &&
        !others.some((other) => coversPoint(box, other)),
    )
    if (!clear) continue
    const { box, ...label } = clear
    taken.push(box)
    placed.push(label)
  }
  return placed
}

export interface ScatterTooltip {
  header: string | null
  color: string
  rows: { label: string; valueText: string }[]
}

export function scatterTooltip(
  plot: ScatterPlot,
  series: ScatterSeries,
  point: ScatterPoint,
  currency?: string,
): ScatterTooltip {
  const print = (value: number, style: PrintStyle) => formatValue(value, { ...style, currency })
  const rows = [
    { label: plot.x.label, valueText: print(point.x, plot.x.print) },
    { label: plot.y.label, valueText: print(point.y, plot.y.print) },
  ]
  if (plot.size && point.size !== null) {
    rows.push({ label: plot.size.label, valueText: print(point.size, plot.size.print) })
  }
  if (point.label !== null && plot.split) rows.push({ label: plot.split.label, valueText: series.label })
  return {
    header: point.label ?? (plot.split ? series.label : null),
    color: series.color,
    rows,
  }
}

export type ScatterPick = Pick<ChartPick, 'x' | 'series'>

export function seriesPick(plot: ScatterPlot, series: ScatterSeries): ChartPick['series'] {
  if (!plot.split || series.name === undefined) return undefined
  return { column: plot.split.column, value: series.value }
}

export function scatterPick(
  plot: ScatterPlot,
  result: Result,
  series: ScatterSeries,
  point: ScatterPoint,
): ScatterPick | null {
  const picked = seriesPick(plot, series)
  const x =
    plot.labelColumn === null
      ? undefined
      : { column: plot.labelColumn, value: result.rows[point.row]?.[plot.labelColumn] }
  if (x === undefined && picked === undefined) return null
  return { x, series: picked }
}
