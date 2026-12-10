import { EXTRA_SERIES_CHROMA, extraSeriesHue } from '@etlo/theme'
import { printStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import type { ValueFormat, WidgetData, WidgetDef } from '~/lib/engine'
import { humanize } from '~/lib/format'

export type Result = NonNullable<WidgetData['result']>

export function asArray(y: WidgetDef['y']): string[] {
  if (y === undefined) return []
  return Array.isArray(y) ? y : [y]
}

export function xyColumns(widget: WidgetDef) {
  const [y] = asArray(widget.y)
  if (widget.x === undefined || y === undefined) {
    throw new Error(
      `${widget.type} widget "${widget.id}" needs x and y; save the dashboard again so the engine checks it`,
    )
  }
  return { x: widget.x, y }
}

const CSS_COLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+|(rgb|rgba|hsl|hsla|oklch|oklab)\([0-9\s.,%/-]+\))$/
const EXTRA_CHART_COLOR = /^oklch\(var\(--chart-extra-l\) [0-9.]+ [0-9.]+\)$/

export function resolveColor(color: string | undefined, index: number) {
  if (color && /^chart-[1-5]$/.test(color)) return `var(--${color})`
  if (color && (CSS_COLOR.test(color) || EXTRA_CHART_COLOR.test(color))) return color
  if (index < 5) return `var(--chart-${index + 1})`
  return `oklch(var(--chart-extra-l) ${EXTRA_SERIES_CHROMA} ${extraSeriesHue(index)})`
}

export type SeriesMark = 'bar' | 'line' | 'area'
export type AxisSide = 'left' | 'right'

export interface Series {
  // CSS: a custom property's name can't hold a space, so a series is keyed s0, s1… rather than by its name.
  key: string
  label: string
  color: string
  print: PrintStyle
  mark: SeriesMark
  axis: AxisSide
  dashed?: boolean
  name?: string
  value?: unknown
}

export interface AxisConfig {
  format?: ValueFormat
}

export interface ChartSeries {
  x: string
  series: Series[]
  data: Record<string, unknown>[]
  axes: { left: AxisConfig; right: AxisConfig | null }
}

export function effectiveSeries(widget: WidgetDef, breakdown: string | null): string | undefined {
  if (widget.breakdowns === undefined) return widget.series
  return breakdown === null ? undefined : widget.series
}

export function withSeriesInEffect(widget: WidgetDef, breakdown: string | null): WidgetDef {
  return effectiveSeries(widget, breakdown) === widget.series ? widget : { ...widget, series: undefined }
}

function seriesValueKey(value: unknown): string {
  return value === null || value === undefined ? '\0null' : `v:${String(value)}`
}

function fillMissingZero(
  widget: WidgetDef,
  series: readonly Series[],
  data: Record<string, unknown>[],
): Record<string, unknown>[] {
  if (widget.missing !== 'zero' || (widget.type !== 'line' && widget.type !== 'area')) return data
  const keys = series.map((s) => s.key)
  return data.map((row) => {
    const next = { ...row }
    for (const key of keys) {
      if (next[key] === null || next[key] === undefined) next[key] = 0
    }
    return next
  })
}

function longFormatSeries(
  widget: WidgetDef,
  result: Result,
  x: string,
  y: string,
  seriesColumn: string,
  defaultMark: SeriesMark,
  syncedColors?: ReadonlyMap<string, string>,
): ChartSeries {
  const columns = widget.columns ?? {}
  const entries: { key: string; name: string; value: unknown }[] = []
  const indexByKey = new Map<string, number>()
  const byX = new Map<string, Record<string, unknown>>()
  for (const row of result.rows) {
    const raw = row[seriesColumn] ?? null
    const valueKey = seriesValueKey(raw)
    let index = indexByKey.get(valueKey)
    if (index === undefined) {
      index = entries.length
      indexByKey.set(valueKey, index)
      entries.push({ key: valueKey, name: String(raw ?? '(none)'), value: raw })
    }
    const xKey = String(row[x])
    let entry = byX.get(xKey)
    if (!entry) {
      entry = { [x]: row[x] }
      byX.set(xKey, entry)
    }
    entry[`s${index}`] = row[y]
  }
  const yStyle = printStyle(widget, y)
  const series: Series[] = entries.map((entry, i) => ({
    key: `s${i}`,
    label: columns[entry.name]?.label ?? entry.name,
    color: resolveColor(columns[entry.name]?.color ?? syncedColors?.get(entry.name), i),
    print: { ...yStyle, format: columns[entry.name]?.format ?? yStyle.format },
    mark: defaultMark,
    axis: 'left',
    dashed: columns[entry.name]?.dashed,
    name: entry.name,
    value: entry.value,
  }))
  const data = fillMissingZero(widget, series, [...byX.values()])
  return { x, series, data, axes: axesOf(widget, series) }
}

export function chartSeries(
  widget: WidgetDef,
  result: Result,
  breakdown: string | null,
  syncedColors?: ReadonlyMap<string, string>,
): ChartSeries {
  const x = widget.x ?? result.columns[0]?.name ?? ''
  const named = asArray(widget.y)
  const ys =
    named.length > 0
      ? named
      : result.columns.filter((c) => c.name !== x && c.name !== widget.series).map((c) => c.name)
  const columns = widget.columns ?? {}
  const defaultMark: SeriesMark = widget.type === 'bar' || widget.type === 'area' ? widget.type : 'line'
  const activeSeries = effectiveSeries(widget, breakdown)

  const firstY = ys[0]
  if (activeSeries && firstY !== undefined) {
    return longFormatSeries(widget, result, x, firstY, activeSeries, defaultMark, syncedColors)
  }

  const series: Series[] = ys.map((column, i) => {
    const col = columns[column] ?? {}
    return {
      key: `s${i}`,
      label: col.label ?? humanize(column),
      color: resolveColor(col.color ?? syncedColors?.get(column), i),
      print: printStyle(widget, column),
      mark: col.mark ?? defaultMark,
      axis: col.axis ?? 'left',
      dashed: col.dashed,
    }
  })
  const raw = result.rows.map((row) => ({
    [x]: row[x],
    ...Object.fromEntries(ys.map((column, i) => [`s${i}`, row[column]])),
  }))
  const data = fillMissingZero(widget, series, raw)
  return { x, series, data, axes: axesOf(widget, series) }
}

function axesOf(widget: WidgetDef, series: Series[]): ChartSeries['axes'] {
  const first = (side: AxisSide) => series.find((s) => s.axis === side)
  const left =
    widget.stacked === 'percent' && series.length > 1
      ? 'percent'
      : (first('left')?.print.format ?? widget.format)
  const right = first('right')
  return { left: { format: left }, right: right ? { format: right.print.format } : null }
}

export type ValueDomain = [number | 'auto', number | 'auto']

export function valueDomain(yAxis: WidgetDef['yAxis'], floor: number | 'auto'): ValueDomain | undefined {
  if (yAxis?.min === undefined && yAxis?.max === undefined) return undefined
  return [yAxis.min ?? floor, yAxis.max ?? 'auto']
}

export function leftAxisFloor(
  data: readonly Record<string, unknown>[],
  series: readonly Series[],
  stacked: boolean,
): number {
  const keys = series.filter((s) => s.axis === 'left').map((s) => s.key)
  let floor = 0
  for (const row of data) {
    const values = keys.map((key) => row[key]).filter((value): value is number => typeof value === 'number')
    const low = stacked
      ? values.filter((value) => value < 0).reduce((total, value) => total + value, 0)
      : Math.min(0, ...values)
    floor = Math.min(floor, low)
  }
  return floor
}
