import {
  MONDAY,
  bucketCount,
  bucketDay,
  bucketSpan,
  bucketStarts,
  comparisonPeriod,
  fullComparisonPeriod,
  fullPeriodSpan,
  stepBucket,
  type Day,
  type Grain,
  type Span,
  type Weekday,
} from '@etlo/calendar'
import type { QueryResult, WidgetDef } from '../shared/types.ts'
import type { ExploreCalculation, ExploreComparison, ExplorePeriodInfo } from './explore-availability.ts'
import { MAX_WIDGET_ROWS } from './widgets.ts'

export interface ResolvedExploreColumns {
  xCol: string
  yCols: string[]
  seriesCol: string | null
  multipleNumeric: boolean
}

export type ExplorePrimaryGridSpan =
  | { kind: 'bounded'; span: Span; clippedToToday: boolean }
  | { kind: 'from_rows' }

interface ExploreComparisonGridPlan {
  kind: ExploreComparison
  toDate: Span
  full: Span | null
}

export interface ExploreGridPlan {
  paceTail: boolean
  primary: ExplorePrimaryGridSpan
  comparison: ExploreComparisonGridPlan | null
}

export interface PlanExploreGridOptions {
  period: ExplorePeriodInfo
  grain: Grain | null
  today: Day
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
  weekStart?: Weekday
}

export function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function normalizedBucket(value: unknown, grain: Grain, weekStart: Weekday = MONDAY): Day | null {
  const day = bucketDay(value)
  return day === null ? null : bucketSpan(day, grain, weekStart).first
}

export function detectBucketSuffix(rows: readonly Record<string, unknown>[], xCol: string): string {
  for (const row of rows) {
    const raw = row[xCol]
    if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(10)
  }
  return ''
}

function pickXColumn(widget: WidgetDef, names: readonly string[], grainColumn: string | null): string {
  if (widget.x && names.includes(widget.x)) return widget.x
  if (grainColumn && names.includes(grainColumn)) return grainColumn
  return names[0] ?? ''
}

function pickSeriesColumn(
  widget: WidgetDef,
  names: readonly string[],
  breakdown: string | null,
): string | null {
  if (widget.series === undefined || !names.includes(widget.series)) return null
  if (breakdown !== null || widget.breakdowns === undefined) return widget.series
  return null
}

function pickYColumns(
  widget: WidgetDef,
  result: QueryResult,
  xCol: string,
  seriesCol: string | null,
): string[] {
  const names = result.columns.map((column) => column.name)
  if (widget.y !== undefined) {
    const declared = Array.isArray(widget.y) ? widget.y : [widget.y]
    return declared.filter((col) => names.includes(col))
  }
  return result.columns
    .filter((col) => col.kind === 'number' && col.name !== xCol && col.name !== seriesCol)
    .map((col) => col.name)
}

export function resolveColumns(
  widget: WidgetDef,
  result: QueryResult,
  grainColumn: string | null,
  breakdown: string | null,
): ResolvedExploreColumns {
  const names = result.columns.map((column) => column.name)
  const xCol = pickXColumn(widget, names, grainColumn)
  const seriesCol = pickSeriesColumn(widget, names, breakdown)
  const yCols = pickYColumns(widget, result, xCol, seriesCol)
  return { xCol, yCols, seriesCol, multipleNumeric: widget.y === undefined && yCols.length > 1 }
}

function spanOf(first: Day, last: Day): Span {
  return { kind: 'span', first, last }
}

type PaceTailPlan = { kind: 'pace_tail'; fullPeriod: Span } | { kind: 'none' }

function resolvePaceTail(options: PlanExploreGridOptions): PaceTailPlan {
  const { period, grain, today, comparison, calculation } = options
  if (
    comparison === null ||
    calculation?.kind !== 'cumulative' ||
    !period.runningPreset ||
    period.periodValue === null ||
    grain === null
  ) {
    return { kind: 'none' }
  }
  const weekStart = options.weekStart ?? MONDAY
  const full = fullPeriodSpan(period.periodValue, today, weekStart)
  if (full.kind !== 'span') return { kind: 'none' }
  const todayBucket = bucketSpan(today, grain, weekStart).first
  const fullLastBucket = bucketSpan(full.last, grain, weekStart).first
  return fullLastBucket > todayBucket ? { kind: 'pace_tail', fullPeriod: full } : { kind: 'none' }
}

function resolvePrimaryGridSpan(
  period: ExplorePeriodInfo,
  today: Day,
  pace: PaceTailPlan,
): ExplorePrimaryGridSpan {
  if (period.periodSpan === null) return { kind: 'from_rows' }
  if (pace.kind === 'pace_tail') {
    return { kind: 'bounded', span: pace.fullPeriod, clippedToToday: period.clippedToToday }
  }
  const last = period.clippedToToday && period.periodSpan.last > today ? today : period.periodSpan.last
  return {
    kind: 'bounded',
    span: spanOf(period.periodSpan.first, last),
    clippedToToday: period.clippedToToday,
  }
}

function resolveComparisonGridPlan(
  period: ExplorePeriodInfo,
  today: Day,
  comparison: ExploreComparison | null,
  paceTail: boolean,
  weekStart: Weekday,
): ExploreComparisonGridPlan | null {
  if (comparison === null || period.periodValue === null) return null
  const toDate = comparisonPeriod(comparison, period.periodValue, today, weekStart)
  if (toDate.kind !== 'span') return null
  const fullResult = paceTail ? fullComparisonPeriod(comparison, period.periodValue, today, weekStart) : null
  return { kind: comparison, toDate, full: fullResult?.kind === 'span' ? fullResult : null }
}

export function planExploreGrid(options: PlanExploreGridOptions): ExploreGridPlan {
  const { period, today, comparison, weekStart = MONDAY } = options
  const pace = resolvePaceTail(options)
  const paceTail = pace.kind === 'pace_tail'
  return {
    paceTail,
    primary: resolvePrimaryGridSpan(period, today, pace),
    comparison: resolveComparisonGridPlan(period, today, comparison, paceTail, weekStart),
  }
}

function gridFromRows(
  rows: readonly Record<string, unknown>[],
  xCol: string,
  grain: Grain,
  weekStart: Weekday,
): Day[] {
  const distinct = new Set<Day>()
  for (const row of rows) {
    const day = normalizedBucket(row[xCol], grain, weekStart)
    if (day !== null) distinct.add(day)
  }
  const sorted = [...distinct].sort()
  const first = sorted[0]
  const last = sorted.at(-1)
  if (!first || !last) return []
  const span = spanOf(first, last)
  return bucketCount(span, grain, weekStart) <= MAX_WIDGET_ROWS
    ? bucketStarts(span, grain, weekStart, MAX_WIDGET_ROWS)
    : sorted
}

export function materializePrimaryGrid(
  primary: ExplorePrimaryGridSpan,
  rows: readonly Record<string, unknown>[],
  xCol: string,
  grain: Grain,
  weekStart: Weekday = MONDAY,
): Day[] {
  if (primary.kind === 'from_rows') return gridFromRows(rows, xCol, grain, weekStart)
  return bucketStarts(primary.span, grain, weekStart)
}

export function extendPaceGrid(
  requestedGrid: readonly Day[],
  comparisonLength: number,
  grain: Grain,
  isPaceTail: boolean,
): Day[] {
  if (!isPaceTail || comparisonLength <= requestedGrid.length) {
    return [...requestedGrid]
  }
  const last = requestedGrid.at(-1)
  if (last === undefined) return [...requestedGrid]
  const extra = comparisonLength - requestedGrid.length
  const tail: Day[] = []
  for (let step = 1; step <= extra; step++) tail.push(stepBucket(last, grain, step))
  return [...requestedGrid, ...tail]
}

function rollingWindowMean(
  days: readonly Day[],
  values: readonly (number | null)[],
  endIndex: number,
  grain: Grain,
  window: number,
): number | null {
  const endDay = days[endIndex]
  if (endDay === undefined) return null
  const windowStart = stepBucket(endDay, grain, -(window - 1))
  const startIndex = Math.max(0, endIndex - window + 1)
  let sum = 0
  let count = 0
  for (let index = endIndex; index >= startIndex; index--) {
    const candidate = days[index]
    if (candidate === undefined || candidate < windowStart) break
    const val = values[index]
    if (val !== null && val !== undefined) {
      sum += val
      count++
    }
  }
  return count > 0 ? sum / count : null
}

export function computeRollingValues(
  requestedGrid: readonly Day[],
  byDay: ReadonlyMap<Day, number | null>,
  grain: Grain,
  window: number,
  bounded: boolean,
  weekStart: Weekday = MONDAY,
): { smoothed: (number | null)[]; raw: (number | null)[] } {
  const first = requestedGrid[0]
  const last = requestedGrid.at(-1)
  if (!first || !last) return { smoothed: [], raw: [] }
  const widenedGrid = bounded
    ? bucketStarts(
        spanOf(stepBucket(first, grain, -(window - 1)), last),
        grain,
        weekStart,
        MAX_WIDGET_ROWS + window,
      )
    : requestedGrid
  const offset = widenedGrid.length - requestedGrid.length
  const widenedValues = widenedGrid.map((day) => byDay.get(day) ?? null)
  const smoothed: (number | null)[] = []
  const raw: (number | null)[] = []
  for (let index = 0; index < requestedGrid.length; index++) {
    const widenedIndex = offset + index
    raw.push(widenedValues[widenedIndex] ?? null)
    smoothed.push(rollingWindowMean(widenedGrid, widenedValues, widenedIndex, grain, window))
  }
  return { smoothed, raw }
}

export function computeCumulativeValues(
  grid: readonly Day[],
  byDay: ReadonlyMap<Day, number | null>,
  paceCutoff: Day | null,
): (number | null)[] {
  let running = 0
  return grid.map((day) => {
    if (paceCutoff !== null && day > paceCutoff) return null
    running += byDay.get(day) ?? 0
    return running
  })
}

export function formatBucketValue(day: Day, rawXByDay: ReadonlyMap<Day, unknown>, suffix: string): unknown {
  return rawXByDay.has(day) ? rawXByDay.get(day) : `${day}${suffix}`
}
