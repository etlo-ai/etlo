import { comparisonLabel, isOpenBucket, type Day, type Grain } from '@etlo/calendar'
import { comparisonBucketLabel } from '~/features/dashboard/widgets/chart-overlay'
import { chartSeries, effectiveSeries, type Result } from '~/features/dashboard/widgets/chart-series'
import { kpiChange, type KpiChange } from '~/features/dashboard/widgets/kpi'
import { labelStyle, type PrintStyle } from '~/features/dashboard/widgets/print-style'
import { rollingWindowLabel } from '~/features/explore/explore-state'
import type { ExploreAlignedPoint, ExploreCalculation, ExploreComparisonData, WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'

interface SeriesComparison {
  change: KpiChange | null
  label: string
}

export interface SeriesFigure {
  key: string
  label: string
  color: string
  value: unknown
  print: PrintStyle
  pick: { column: string; value: unknown } | undefined
  comparison?: SeriesComparison
}

export interface BucketFigures {
  bucket: unknown
  cue: string | null
  paceReadout: string | null
  figures: SeriesFigure[]
}

interface FiguresInput {
  widget: WidgetDef
  result: Result | null
  breakdown: string | null
  grain: Grain | null
  today: Day
  openBucket: unknown
  hoveredRowIndex: number | null
  comparisonData: ExploreComparisonData | null
  calculation: ExploreCalculation | null
  currency?: string
}

const DRAWN_OVER_TIME = new Set<WidgetDef['type']>(['bar', 'line', 'area'])

function findLastIndex<T>(items: readonly T[], predicate: (item: T, index: number) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item !== undefined && predicate(item, index)) return index
  }
  return -1
}

function defaultBucketIndex(
  data: readonly Record<string, unknown>[],
  x: string,
  grain: Grain,
  today: Day,
  openBucket: unknown,
  comparisonData: ExploreComparisonData | null,
): number {
  if (openBucket !== undefined) {
    const matched = data.findIndex((row) => row[x] === openBucket)
    if (matched >= 0) return matched
  }
  const finished = findLastIndex(
    data,
    (row, index) => !comparisonData?.points[index]?.paceTail && !isOpenBucket(row[x], grain, today),
  )
  if (finished >= 0) return finished
  const actual = findLastIndex(data, (_row, index) => !comparisonData?.points[index]?.paceTail)
  return actual >= 0 ? actual : data.length - 1
}

function activeBucketIndex(hoveredRowIndex: number | null, length: number, fallback: number): number {
  if (hoveredRowIndex !== null && hoveredRowIndex >= 0 && hoveredRowIndex < length) {
    return hoveredRowIndex
  }
  return fallback
}

function buildCue(
  calculation: ExploreCalculation | null,
  comparisonData: ExploreComparisonData | null,
  grain: Grain,
): string | null {
  const parts: string[] = []
  if (calculation?.kind === 'cumulative') parts.push('Cumulative')
  else if (calculation?.kind === 'rolling') parts.push(rollingWindowLabel(calculation.window, grain))
  if (comparisonData !== null) {
    parts.push(`vs ${comparisonLabel(comparisonData.kind)}`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

function buildFigureComparison(
  value: unknown,
  point: ExploreAlignedPoint | undefined,
  print: PrintStyle,
  grain: Grain,
  currency: string | undefined,
  lowerIsBetter: boolean | undefined,
): SeriesComparison | undefined {
  if (point === undefined) return undefined
  const change = point.paceTail
    ? null
    : kpiChange(value, point.comparisonValue, { format: print.format, lowerIsBetter })
  const valueText = formatValue(point.comparisonValue, { ...print, currency })
  const dateText = point.comparisonBucket
    ? comparisonBucketLabel(point.comparisonBucket, point.bucket, grain)
    : null
  const label = dateText === null ? `vs ${valueText}` : `vs ${valueText} · ${dateText}`
  return { change, label }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function buildPaceReadout(
  activeValue: unknown,
  fallbackValue: unknown,
  comparisonData: ExploreComparisonData | null,
  calculation: ExploreCalculation | null,
  print: PrintStyle | undefined,
  currency: string | undefined,
): string | null {
  if (
    calculation?.kind !== 'cumulative' ||
    comparisonData === null ||
    comparisonData.paceTarget === null ||
    comparisonData.paceTarget <= 0 ||
    print === undefined
  ) {
    return null
  }
  const current = finiteNumber(activeValue) ?? finiteNumber(fallbackValue)
  if (current === null) return null
  const shareText = formatValue(current / comparisonData.paceTarget, { format: 'percent', decimals: 0 })
  const targetText = formatValue(comparisonData.paceTarget, { ...labelStyle(print), currency })
  const finishLabel = comparisonData.kind === 'year_ago' ? 'last year finish' : 'prior period finish'
  return `${shareText} of ${finishLabel} (${targetText})`
}

function buildSeriesFigure(
  one: ReturnType<typeof chartSeries>['series'][number],
  row: Record<string, unknown>,
  seriesColumn: string | undefined,
  alignedPoint: ExploreAlignedPoint | undefined,
  grain: Grain,
  currency: string | undefined,
  lowerIsBetter: boolean | undefined,
): SeriesFigure {
  const value = row[one.key] ?? null
  const comparison = buildFigureComparison(value, alignedPoint, one.print, grain, currency, lowerIsBetter)
  const pick =
    seriesColumn !== undefined && one.name !== undefined
      ? { column: seriesColumn, value: one.value }
      : undefined
  return {
    key: one.key,
    label: one.label,
    color: one.color,
    value,
    print: one.print,
    pick,
    ...(comparison !== undefined ? { comparison } : {}),
  }
}

function paceReadoutForRow(
  primary: ReturnType<typeof chartSeries>['series'][number] | undefined,
  row: Record<string, unknown>,
  defaultRow: Record<string, unknown> | undefined,
  comparisonData: ExploreComparisonData | null,
  calculation: ExploreCalculation | null,
  currency: string | undefined,
): string | null {
  if (primary === undefined) return null
  const fallbackValue = defaultRow ? defaultRow[primary.key] : null
  return buildPaceReadout(
    row[primary.key],
    fallbackValue,
    comparisonData,
    calculation,
    primary.print,
    currency,
  )
}

function alignedPointAt(
  seriesCount: number,
  comparisonData: ExploreComparisonData | null,
  rowIndex: number,
): ExploreAlignedPoint | undefined {
  return seriesCount === 1 && comparisonData !== null ? comparisonData.points[rowIndex] : undefined
}

export function hasBucketFigures(widget: WidgetDef, result: Result | null, grain: Grain | null): boolean {
  return DRAWN_OVER_TIME.has(widget.type) && grain !== null && result !== null && result.rows.length > 0
}

export function bucketFigures(input: FiguresInput): BucketFigures | null {
  const { widget, result, breakdown, grain, today, openBucket, currency } = input
  if (!hasBucketFigures(widget, result, grain) || grain === null || result === null) {
    return null
  }
  const { x, series, data } = chartSeries(widget, result, breakdown)
  const { comparisonData, calculation } = input
  const defaultIndex = defaultBucketIndex(data, x, grain, today, openBucket, comparisonData)
  const rowIndex = activeBucketIndex(input.hoveredRowIndex, data.length, defaultIndex)
  const row = data[rowIndex]
  if (row === undefined) return null
  const seriesColumn = effectiveSeries(widget, breakdown)
  const alignedPoint = alignedPointAt(series.length, comparisonData, rowIndex)
  return {
    bucket: row[x],
    cue: buildCue(calculation, comparisonData, grain),
    paceReadout: paceReadoutForRow(series[0], row, data[defaultIndex], comparisonData, calculation, currency),
    figures: series.map((one) =>
      buildSeriesFigure(one, row, seriesColumn, alignedPoint, grain, currency, widget.lowerIsBetter),
    ),
  }
}
