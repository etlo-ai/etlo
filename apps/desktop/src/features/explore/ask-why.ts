import { comparisonLabel, GRAIN_UNIT } from '@etlo/calendar'
import { labelOf } from '~/features/dashboard/drill/drill-actions'
import { grainLabel } from '~/features/dashboard/filters/grain'
import { comparisonBucketLabel } from '~/features/dashboard/widgets/chart-overlay'
import { chartSeries, type Result } from '~/features/dashboard/widgets/chart-series'
import { kpiReading } from '~/features/dashboard/widgets/kpi'
import { printStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import type {
  ExploreAlignedPoint,
  ExploreCalculation,
  ExploreComparison,
  ExploreComparisonData,
  ExploreNarrowing,
  ExplorePoint,
  Grain,
  WidgetDef,
} from '~/lib/engine'
import { formatValue } from '~/lib/format'

type PointValue = ExploreNarrowing['value']

export interface ClickedPoint extends ExplorePoint {
  value?: PointValue
  comparisonValue?: PointValue
  comparisonBucket?: string
}

export interface AskedWidget {
  widget: WidgetDef
  result: Result | null
  breakdown: string | null
  grain: Grain | null
  currency: string | undefined
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
  comparisonData: ExploreComparisonData | null
}

export interface WhyAsked {
  question: string
  point: ClickedPoint
}

interface Reading {
  value: PointValue
  print: PrintStyle
}

interface ResolvedPoint {
  read: Reading | undefined
  paired: Reading | undefined
  aligned: ExploreAlignedPoint | undefined
  isComparison: boolean
}

const sameValue = (a: unknown, b: unknown) => (a ?? null) === (b ?? null)

function reading(value: unknown, print: PrintStyle): Reading | undefined {
  const known = typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
  return known ? { value, print } : undefined
}

function alignedPointFor(
  x: unknown,
  rowIndex: number,
  comparisonData: ExploreComparisonData | null,
): ExploreAlignedPoint | undefined {
  if (comparisonData === null) return undefined
  if (rowIndex >= 0 && rowIndex < comparisonData.points.length) return comparisonData.points[rowIndex]
  const prefix = String(x).slice(0, 10)
  return comparisonData.points.find((candidate) => candidate.bucket === prefix)
}

function kpiResolve(point: ExplorePoint, widget: WidgetDef, result: Result): ResolvedPoint {
  const { value, previous } = kpiReading(result)
  const isComparison = point.comparison === true
  return {
    read: reading(isComparison ? previous : value, printStyle(widget, 'value')),
    paired: undefined,
    aligned: undefined,
    isComparison,
  }
}

function pickChartSeries(point: ExplorePoint, series: ReturnType<typeof chartSeries>['series']) {
  if ('series' in point) return series.find((one) => sameValue(one.value, point.series))
  return series.length === 1 ? series[0] : undefined
}

function buildResolved(
  currentRead: Reading | undefined,
  comparisonRead: Reading | undefined,
  aligned: ExploreAlignedPoint | undefined,
  isComparison: boolean,
): ResolvedPoint {
  const paceTailOnly = aligned?.paceTail === true && currentRead === undefined
  if (isComparison || paceTailOnly) {
    return { read: comparisonRead, paired: undefined, aligned, isComparison: true }
  }
  return { read: currentRead, paired: comparisonRead, aligned, isComparison: false }
}

function chartResolve(point: ExplorePoint, asked: AskedWidget, result: Result): ResolvedPoint {
  const isComparison = point.comparison === true
  if (!('x' in point) || result.columns.length === 0) {
    return { read: undefined, paired: undefined, aligned: undefined, isComparison }
  }
  const chart = chartSeries(asked.widget, result, asked.breakdown)
  const series = pickChartSeries(point, chart.series)
  if (!series) return { read: undefined, paired: undefined, aligned: undefined, isComparison }
  const rowIndex = chart.data.findIndex((candidate) => String(candidate[chart.x]) === String(point.x))
  const row = chart.data[rowIndex]
  const aligned =
    chart.series.length === 1 ? alignedPointFor(point.x, rowIndex, asked.comparisonData) : undefined
  const currentRead = row ? reading(row[series.key], series.print) : undefined
  const comparisonRead = aligned ? reading(aligned.comparisonValue, series.print) : undefined
  return buildResolved(currentRead, comparisonRead, aligned, isComparison)
}

function resolvePoint(point: ExplorePoint, asked: AskedWidget): ResolvedPoint {
  const isComparison = point.comparison === true
  if (!asked.result) return { read: undefined, paired: undefined, aligned: undefined, isComparison }
  if (asked.widget.type === 'kpi') return kpiResolve(point, asked.widget, asked.result)
  return chartResolve(point, asked, asked.result)
}

function clicked(point: ExplorePoint, resolved: ResolvedPoint): ClickedPoint {
  const next: ClickedPoint = { ...point }
  if (resolved.isComparison) next.comparison = true
  if (resolved.read) next.value = resolved.read.value
  if (resolved.isComparison) {
    if (resolved.aligned?.comparisonBucket) next.comparisonBucket = resolved.aligned.comparisonBucket
    return next
  }
  if (resolved.paired) {
    next.comparisonValue = resolved.paired.value
    if (resolved.aligned?.comparisonBucket) next.comparisonBucket = resolved.aligned.comparisonBucket
  }
  return next
}

export const withValue = (point: ExplorePoint, asked: AskedWidget) =>
  clicked(point, resolvePoint(point, asked))

function placedLabel(label: string, grain: Grain) {
  switch (grain) {
    case 'day':
      return ` on ${label}`
    case 'week':
      return ` in the week of ${label}`
    case 'month':
    case 'quarter':
    case 'year':
      return ` in ${label}`
  }
}

function bucketPlace(value: unknown, grain: Grain) {
  return placedLabel(grainLabel(value, grain), grain)
}

function comparisonBucketPlace(aligned: ExploreAlignedPoint | undefined, grain: Grain | null): string {
  if (!aligned?.comparisonBucket || grain === null) return ''
  return placedLabel(comparisonBucketLabel(aligned.comparisonBucket, aligned.bucket, grain), grain)
}

interface Named {
  subject: string
  place: string
}

function calculationPrefix(calculation: ExploreCalculation | null, grain: Grain | null): string {
  if (calculation === null) return ''
  if (calculation.kind === 'cumulative') return 'cumulative '
  const windowLabel =
    grain === null ? `${calculation.window}-bucket` : `${calculation.window}${GRAIN_UNIT[grain]}`
  return `${windowLabel} rolling average `
}

function named(point: ExplorePoint, { widget, grain, calculation }: AskedWidget): Named {
  const labels = widget.columns ?? {}
  const series = 'series' in point ? labelOf(point.series, labels) : undefined
  const prefix = calculationPrefix(calculation, grain)
  if (!('x' in point)) return { subject: `${prefix}${series ?? widget.title}`, place: '' }
  if (grain !== null) {
    return { subject: `${prefix}${series ?? widget.title}`, place: bucketPlace(point.x, grain) }
  }
  const category = labelOf(point.x, labels)
  return series === undefined
    ? { subject: category, place: '' }
    : { subject: series, place: ` for ${category}` }
}

function comparisonKindLabel(asked: AskedWidget): string {
  const kind = asked.comparison ?? asked.comparisonData?.kind ?? 'previous'
  return comparisonLabel(kind).toLowerCase()
}

function formatReading(read: Reading | undefined, currency: string | undefined): string | undefined {
  return read && formatValue(read.value, { ...read.print, currency, compact: false })
}

function comparisonQuestion(
  subject: string,
  amount: string | undefined,
  resolved: ResolvedPoint,
  asked: AskedWidget,
): string {
  if (!resolved.aligned) {
    return `Why was ${subject} ${amount ?? 'what it was'} in the comparison period?`
  }
  const priorPlace = comparisonBucketPlace(resolved.aligned, asked.grain)
  return `Why was ${subject} ${amount ?? 'what it was'}${priorPlace} (${comparisonKindLabel(asked)})?`
}

function pairedClause(resolved: ResolvedPoint, asked: AskedWidget): string {
  if (!resolved.paired) return ''
  const priorAmount = formatReading(resolved.paired, asked.currency)
  if (!priorAmount) return ''
  const priorPlace = comparisonBucketPlace(resolved.aligned, asked.grain)
  return ` vs ${priorAmount}${priorPlace} (${comparisonKindLabel(asked)})`
}

export function askWhy(point: ExplorePoint, asked: AskedWidget): WhyAsked {
  const resolved = resolvePoint(point, asked)
  const amount = formatReading(resolved.read, asked.currency)
  const { subject, place } = named(point, asked)
  const question = resolved.isComparison
    ? comparisonQuestion(subject, amount, resolved, asked)
    : `Why is ${subject} ${amount ?? 'what it is'}${place}${pairedClause(resolved, asked)}?`
  return { question, point: clicked(point, resolved) }
}
