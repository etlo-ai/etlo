import { labelOf, otherRowNote, pickTitle, type ChartPick } from '~/features/dashboard/drill/drill-actions'
import { chartSeries, effectiveSeries, type Result } from '~/features/dashboard/widgets/chart-series'
import { resolveFilterOptions } from '~/features/dashboard/filters/filter-reading'
import { grainLabel } from '~/features/dashboard/filters/grain'
import { grainDrill, type GrainDrill } from '~/features/dashboard/filters/grain-drill'
import { kpiCopyText, kpiReading } from '~/features/dashboard/widgets/kpi'
import { printStyle } from '~/features/dashboard/widgets/print-style'
import type {
  DashboardFilter,
  ExploreCalculation,
  ExploreComparisonData,
  ExploreData,
  ExploreNarrowing,
  ExplorePoint,
  FilterOptions,
  Grain,
  WidgetDef,
} from '~/lib/engine'

type PointValue = ExploreNarrowing['value']
type Narrowable = ExploreData['narrowable']

const GROUPED_LABEL = 'Other'

interface RowsOffered {
  rowsBehind: boolean
  comparisonRows: boolean
}

export interface PointShape extends RowsOffered {
  widget: WidgetDef
  seriesColumn: string | undefined
  series: readonly { value: unknown; label: string }[]
}

export interface PointContext extends PointShape {
  narrowable: Narrowable
  otherGrouped: boolean
  resolvedX: string | undefined
  breakdown: string | null
  filters: DashboardFilter[]
  read: readonly string[]
  options: FilterOptions | undefined
  grain: Grain | null
  grainFilter: string | null
  calculation: ExploreCalculation | null
  comparisonData: ExploreComparisonData | null
}

export interface RowsBehindChoice {
  point: ExplorePoint
  label: string | null
  actionLabel?: string
}

export type OnlyValue =
  | { kind: 'filter'; label: string; filter: DashboardFilter; value: string }
  | { kind: 'narrowing'; label: string; narrowing: ExploreNarrowing }

export interface PointOffer {
  note: string | null
  rowsBehind: RowsBehindChoice[]
  drill: GrainDrill | null
  only: OnlyValue[]
}

const SPLIT_BY_SERIES = new Set<WidgetDef['type']>(['bar', 'line', 'area'])

export function pointShape(
  widget: WidgetDef,
  result: Result | null | undefined,
  breakdown: string | null,
  rows: RowsOffered,
): PointShape {
  const seriesColumn = effectiveSeries(widget, breakdown)
  const split = result && seriesColumn !== undefined && SPLIT_BY_SERIES.has(widget.type)
  const series = split ? chartSeries(widget, result, breakdown).series : []
  return { widget, ...rows, seriesColumn, series: series.map(({ value, label }) => ({ value, label })) }
}

function pointValue(value: unknown): PointValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return String(value)
}

export function pickedPoint(pick: ChartPick): ExplorePoint {
  const point: ExplorePoint = {}
  if (pick.x) point.x = pointValue(pick.x.value)
  if (pick.series) point.series = pointValue(pick.series.value)
  if (pick.comparison) point.comparison = true
  return point
}

function chartPointsWithRows(pick: ChartPick, shape: PointShape): RowsBehindChoice[] {
  if (pick.x === undefined || otherRowNote(shape.widget, pick) !== null) return []
  const x = pointValue(pick.x.value)
  if (shape.seriesColumn === undefined) return [{ point: { x }, label: null }]
  if (pick.series) return [{ point: { x, series: pointValue(pick.series.value) }, label: null }]
  return shape.series.map((one) => ({ point: { x, series: pointValue(one.value) }, label: one.label }))
}

function kpiPointsWithRows(pick: ChartPick, shape: PointShape): RowsBehindChoice[] {
  if (!pick.comparison) return [{ point: {}, label: null }]
  return shape.comparisonRows ? [{ point: { comparison: true }, label: null }] : []
}

const NO_GROUPED_POINTS = new Set<WidgetDef['type']>(['table', 'scatter'])

export function pointsWithRows(pick: ChartPick, shape: PointShape): RowsBehindChoice[] {
  if (!shape.rowsBehind || NO_GROUPED_POINTS.has(shape.widget.type)) return []
  if (shape.widget.type === 'kpi') return kpiPointsWithRows(pick, shape)
  if (pick.comparison) return []
  return chartPointsWithRows(pick, shape)
}

interface PickedPart {
  value: unknown
  columns: (string | null | undefined)[]
  narrowBy: string | null
}

function coveringFilter(part: PickedPart, context: PointContext): DashboardFilter | undefined {
  const text = String(part.value)
  const candidates = context.filters.filter(
    (filter) => filter.type === 'select' && context.read.includes(filter.id),
  )
  const lists = (filter: DashboardFilter) =>
    (resolveFilterOptions(filter, context.options)?.options ?? []).some((option) => option.value === text)
  return candidates.find((filter) => part.columns.includes(filter.id)) ?? candidates.find(lists)
}

function onlyValue(part: PickedPart, context: PointContext): OnlyValue | undefined {
  const label = `Only ${labelOf(part.value, context.widget.columns ?? {})}`
  const empty = part.value === null || part.value === undefined
  const filter = empty ? undefined : coveringFilter(part, context)
  if (filter) return { kind: 'filter', label, filter, value: String(part.value) }
  if (part.narrowBy === null) return undefined
  return { kind: 'narrowing', label, narrowing: { column: part.narrowBy, value: pointValue(part.value) } }
}

function xPart(pick: ChartPick, context: PointContext): PickedPart[] {
  if (!pick.x || context.grain !== null) return []
  if (context.widget.type === 'scatter') {
    return [{ value: pick.x.value, columns: [pick.x.column], narrowBy: null }]
  }
  const { x } = context.narrowable
  return [
    {
      value: pick.x.value,
      columns: [context.resolvedX, x?.column],
      narrowBy: x?.kind === 'column' ? x.column : null,
    },
  ]
}

function groupedAsOther(value: unknown, context: PointContext) {
  return context.otherGrouped && context.narrowable.series?.kind === 'breakdown' && value === GROUPED_LABEL
}

function seriesPart(pick: ChartPick, context: PointContext): PickedPart[] {
  if (!pick.series || groupedAsOther(pick.series.value, context)) return []
  const { series } = context.narrowable
  return [
    {
      value: pick.series.value,
      columns: [context.seriesColumn, context.breakdown, series?.column],
      narrowBy: series?.column ?? null,
    },
  ]
}

const keptParts = (pick: ChartPick, context: PointContext) => [
  ...xPart(pick, context),
  ...seriesPart(pick, context),
]

function isPaceTailPick(pick: ChartPick, comparisonData: ExploreComparisonData | null | undefined): boolean {
  if (!pick.x || !comparisonData) return false
  const dayKey = String(pick.x.value).slice(0, 10)
  return comparisonData.points.some((point) => point.paceTail && point.bucket === dayKey)
}

function isComparisonOnlyPick(pick: ChartPick, context: PointContext): boolean {
  if (pick.comparison && context.widget.type !== 'kpi') return true
  return isPaceTailPick(pick, context.comparisonData)
}

function labelledRowsBehind(pick: ChartPick, context: PointContext): RowsBehindChoice[] {
  const choices = pointsWithRows(pick, context)
  if (choices.length === 0 || !context.calculation || context.grain === null || !pick.x) return choices
  const actionLabel = `Rows in ${grainLabel(pick.x.value, context.grain)}`
  return choices.map((choice) => ({ ...choice, actionLabel }))
}

export function pointOffer(pick: ChartPick, context: PointContext): PointOffer {
  const note = otherRowNote(context.widget, pick)
  if (note !== null) return { note, rowsBehind: [], drill: null, only: [] }
  if (isComparisonOnlyPick(pick, context)) return { note: null, rowsBehind: [], drill: null, only: [] }
  return {
    note,
    rowsBehind: labelledRowsBehind(pick, context),
    drill: pick.x ? grainDrill(pick.x.value, context, context.filters) : null,
    only: keptParts(pick, context).flatMap((part) => onlyValue(part, context) ?? []),
  }
}

export function pointCopyText(
  pick: ChartPick,
  widget: WidgetDef,
  result: Result | null | undefined,
  currency: string | undefined,
): string | null {
  if (pick.x !== undefined || pick.series !== undefined) return pickTitle(pick)
  if (widget.type !== 'kpi' || pick.comparison || !result) return null
  const { value } = kpiReading(result)
  if (value === null || value === undefined) return null
  return kpiCopyText(value, { ...printStyle(widget, 'value'), currency })
}

export function pointTitle(point: ExplorePoint, widget: WidgetDef, grain: Grain | null): string {
  const labels = widget.columns ?? {}
  const parts: string[] = []
  if ('x' in point) parts.push(grain === null ? labelOf(point.x, labels) : grainLabel(point.x, grain))
  if ('series' in point) parts.push(labelOf(point.series, labels))
  if (parts.length > 0) {
    if (point.comparison) parts.push('comparison period')
    return parts.join(' · ')
  }
  return point.comparison ? `${widget.title} · comparison period` : widget.title
}
