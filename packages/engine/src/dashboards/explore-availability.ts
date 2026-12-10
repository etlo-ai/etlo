import {
  bucketCount,
  isRunningCalendarPreset,
  MONDAY,
  parsePeriod,
  periodDays,
  ROLLING_WINDOWS,
  type ComparisonKind,
  type Day,
  type Grain,
  type PeriodValue,
  type Span,
  type Weekday,
} from '@etlo/calendar'
import { z } from 'zod'
import { ignoresAllFilters, isFilterIgnored } from '../shared/ignores-filters.ts'
import {
  isMetricWidget,
  type DashboardDef,
  type DashboardFilter,
  type WidgetDef,
  type WidgetType,
} from '../shared/types.ts'
import { comparisonRelationsNamed, placeholderNames } from './compile/index.ts'
import type { CompiledQuery, FilterValues } from './filters.ts'
import { MAX_WIDGET_ROWS } from './widgets.ts'

export type ExploreComparison = ComparisonKind

export type ExploreCalculation = { kind: 'cumulative' } | { kind: 'rolling'; window: number }

export const exploreComparisonSchema = z.enum(['previous', 'year_ago'])

export const exploreCalculationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cumulative') }).strict(),
  z.object({ kind: z.literal('rolling'), window: z.number().int().positive().max(28) }).strict(),
])

type ComparisonDisabledReason = 'unbounded_period' | 'active_breakdown'
type CumulativeDisabledReason = 'percent_format'
type RollingDisabledReason = 'year_grain'

export type ExploreComparisonAvailability =
  | { status: 'ineligible' }
  | { status: 'disabled'; reason: ComparisonDisabledReason }
  | { status: 'available' }

type ExploreCumulativeAvailability =
  | { status: 'ineligible' }
  | { status: 'disabled'; reason: CumulativeDisabledReason }
  | { status: 'available' }

type ExploreRollingAvailability =
  | { status: 'ineligible' }
  | { status: 'disabled'; reason: RollingDisabledReason }
  | { status: 'available'; windows: readonly number[] }

export interface ExploreCalculationAvailability {
  cumulative: ExploreCumulativeAvailability
  rolling: ExploreRollingAvailability
}

export interface ExplorePeriodInfo {
  periodValue: PeriodValue | null
  periodSpan: Span | null
  runningPreset: boolean
  clippedToToday: boolean
}

interface ResolvedPeriodInfo extends ExplorePeriodInfo {
  dateFilter: DashboardFilter | null
}

export interface ExploreAvailability {
  comparison: ExploreComparisonAvailability
  calculation: ExploreCalculationAvailability
  period: ResolvedPeriodInfo
  comparisonIneligibleReason: string | null
  calculationIneligibleReason: string | null
}

export const EMPTY_COMPARISON_AVAILABILITY: ExploreComparisonAvailability = {
  status: 'ineligible',
}

export const EMPTY_CALCULATION_AVAILABILITY: ExploreCalculationAvailability = {
  cumulative: { status: 'ineligible' },
  rolling: { status: 'ineligible' },
}

const TIME_SERIES_TYPES: ReadonlySet<WidgetType> = new Set<WidgetType>(['line', 'bar', 'area'])

const EMPTY_PERIOD_BOUNDS: ExplorePeriodInfo = {
  periodValue: null,
  periodSpan: null,
  runningPreset: false,
  clippedToToday: false,
}

function isPercentFormatted(widget: WidgetDef): boolean {
  if (widget.format === 'percent') return true
  const yCols = widget.y === undefined ? [] : Array.isArray(widget.y) ? widget.y : [widget.y]
  return yCols.some((col) => widget.columns?.[col]?.format === 'percent')
}

function declaredPlaceholders(widget: WidgetDef): string[] {
  const fromRows = widget.rows ? placeholderNames(widget.rows) : []
  return [...fromRows, ...placeholderNames(widget.sql ?? '')]
}

function sqlAlreadyCompares(
  widget: WidgetDef,
  names: readonly string[],
  dateIds: ReadonlySet<string>,
): boolean {
  if (isMetricWidget(widget)) return false
  if (comparisonRelationsNamed(widget.sql ?? '').length > 0) return true
  return names.some((name) => {
    const dot = name.indexOf('.')
    if (dot < 0) return false
    const id = name.slice(0, dot)
    const suffix = name.slice(dot + 1)
    return dateIds.has(id) && (suffix === 'previous' || suffix === 'year_ago')
  })
}

function findReferencedDateFilter(
  widget: WidgetDef,
  filters: readonly DashboardFilter[],
  names: readonly string[],
  grainFilterId: string | null,
): DashboardFilter | null {
  if (ignoresAllFilters(widget.ignoresFilters)) return null
  const nameSet = new Set(names)
  const dateFilters = filters.filter(
    (filter) =>
      filter.type === 'date_range' &&
      nameSet.has(filter.id) &&
      !isFilterIgnored(widget.ignoresFilters, filter.id),
  )
  if (dateFilters.length === 0) return null
  if (grainFilterId !== null) {
    const grainDef = filters.find((filter) => filter.id === grainFilterId)
    if (grainDef?.follows) {
      const followed = dateFilters.find((filter) => filter.id === grainDef.follows)
      if (followed) return followed
    }
  }
  return dateFilters[0] ?? null
}

function rawPeriodText(dateFilter: DashboardFilter, values: FilterValues): string {
  const raw = Object.hasOwn(values, dateFilter.id) ? values[dateFilter.id] : dateFilter.default
  if (raw === undefined || raw === null || raw === '') return 'all_time'
  return String(raw)
}

export function resolvePeriodBounds(
  periodText: string,
  today: Day,
  weekStart: Weekday = MONDAY,
): ExplorePeriodInfo {
  const parsed = parsePeriod(periodText)
  if (parsed.kind === 'problem') return EMPTY_PERIOD_BOUNDS
  const resolved = periodDays(parsed, today, weekStart)
  const periodSpan = resolved.kind === 'span' ? resolved : null
  const isPreset = parsed.kind === 'preset'
  return {
    periodValue: parsed,
    periodSpan,
    runningPreset: isPreset && isRunningCalendarPreset(parsed.preset),
    clippedToToday: isPreset && periodSpan !== null && periodSpan.last > today,
  }
}

function resolvePeriodInfo(
  dateFilter: DashboardFilter | null,
  values: FilterValues,
  today: Day,
  weekStart: Weekday = MONDAY,
): ResolvedPeriodInfo {
  if (dateFilter === null) return { ...EMPTY_PERIOD_BOUNDS, dateFilter: null }
  return { dateFilter, ...resolvePeriodBounds(rawPeriodText(dateFilter, values), today, weekStart) }
}

function comparisonIneligibleMessage(
  widget: WidgetDef,
  grain: Grain | null,
  alreadyCompares: boolean,
  dateFilter: DashboardFilter | null,
): string | null {
  if (!TIME_SERIES_TYPES.has(widget.type)) {
    return `Comparison is only available on line, bar, and area charts (this widget is ${widget.type})`
  }
  if (grain === null) return 'Comparison requires a time-series widget with a grain placeholder'
  if (widget.limit !== undefined) {
    return 'Comparison is not available on top-N limited widgets; remove limit to compare periods'
  }
  if (Array.isArray(widget.y) && widget.y.length > 1) {
    return 'Comparison is only available on single-series charts (this widget has multiple y columns)'
  }
  if (widget.series !== undefined && widget.breakdowns === undefined) {
    return 'Comparison is only available on single-series charts'
  }
  if (alreadyCompares) {
    return 'This widget already computes a comparison period in its own SQL'
  }
  if (dateFilter === null) {
    return 'Comparison requires a widget that reads a date_range filter'
  }
  return null
}

function calculationAvailabilityOf(
  widget: WidgetDef,
  grain: Grain | null,
): { availability: ExploreCalculationAvailability; ineligibleReason: string | null } {
  if (!TIME_SERIES_TYPES.has(widget.type)) {
    return {
      availability: EMPTY_CALCULATION_AVAILABILITY,
      ineligibleReason: `Calculations are only available on line, bar, and area charts (this widget is ${widget.type})`,
    }
  }
  if (grain === null) {
    return {
      availability: EMPTY_CALCULATION_AVAILABILITY,
      ineligibleReason: 'Calculations require a time-series widget with a grain placeholder',
    }
  }
  if (widget.limit !== undefined) {
    return {
      availability: EMPTY_CALCULATION_AVAILABILITY,
      ineligibleReason:
        'Calculations are not available on top-N limited widgets; remove limit to calculate across buckets',
    }
  }
  const percentBlocked = isPercentFormatted(widget)
  const windows = ROLLING_WINDOWS[grain]
  return {
    availability: {
      cumulative: percentBlocked ? { status: 'disabled', reason: 'percent_format' } : { status: 'available' },
      rolling:
        windows.length === 0
          ? { status: 'disabled', reason: 'year_grain' }
          : { status: 'available', windows },
    },
    ineligibleReason: null,
  }
}

export function assessExploreAvailability(
  widget: WidgetDef,
  dashboard: DashboardDef,
  values: FilterValues,
  baseQuery: CompiledQuery,
  today: Day,
  weekStart: Weekday = MONDAY,
): ExploreAvailability {
  const filters = dashboard.filters ?? []
  const names = isMetricWidget(widget) ? baseQuery.filters : declaredPlaceholders(widget)
  const dateIds = new Set(filters.filter((filter) => filter.type === 'date_range').map((filter) => filter.id))
  const alreadyCompares = sqlAlreadyCompares(widget, names, dateIds)
  const dateFilter =
    baseQuery.dateFilter !== undefined
      ? (filters.find((filter) => filter.id === baseQuery.dateFilter && filter.type === 'date_range') ?? null)
      : findReferencedDateFilter(widget, filters, names, baseQuery.grainFilter)
  const period = resolvePeriodInfo(dateFilter, values, today, weekStart)

  const compIneligible = comparisonIneligibleMessage(widget, baseQuery.grain, alreadyCompares, dateFilter)
  let comparison: ExploreComparisonAvailability
  if (compIneligible !== null) {
    comparison = EMPTY_COMPARISON_AVAILABILITY
  } else if (period.periodSpan === null) {
    comparison = { status: 'disabled', reason: 'unbounded_period' }
  } else if (baseQuery.breakdown !== null) {
    comparison = { status: 'disabled', reason: 'active_breakdown' }
  } else {
    comparison = { status: 'available' }
  }

  const calc = calculationAvailabilityOf(widget, baseQuery.grain)
  return {
    comparison,
    calculation: calc.availability,
    period,
    comparisonIneligibleReason: compIneligible,
    calculationIneligibleReason: calc.ineligibleReason,
  }
}

function assertComparisonAllowed(availability: ExploreAvailability): void {
  switch (availability.comparison.status) {
    case 'ineligible':
      throw new Error(
        availability.comparisonIneligibleReason ?? 'Comparison is not available for this widget',
      )
    case 'disabled':
      if (availability.comparison.reason === 'unbounded_period') {
        throw new Error('Comparison requires a bounded period; pick a bounded period first')
      }
      throw new Error('Comparison is only available on single-series charts; clear the breakdown first')
    case 'available':
      return
  }
}

function assertCalculationAllowed(
  availability: ExploreAvailability,
  grain: Grain | null,
  calculation: ExploreCalculation,
): void {
  if (grain === null) {
    throw new Error(
      availability.calculationIneligibleReason ?? 'Calculations are not available for this widget',
    )
  }
  if (calculation.kind === 'cumulative') {
    switch (availability.calculation.cumulative.status) {
      case 'ineligible':
        throw new Error(
          availability.calculationIneligibleReason ?? 'Calculations are not available for this widget',
        )
      case 'disabled':
        throw new Error(
          'Cumulative calculation is not available on percent-formatted widgets; choose Default or a rolling average instead',
        )
      case 'available':
        return
    }
  }
  switch (availability.calculation.rolling.status) {
    case 'ineligible':
      throw new Error(
        availability.calculationIneligibleReason ?? 'Calculations are not available for this widget',
      )
    case 'disabled':
      throw new Error(`Rolling average is not available at ${grain} grain; pick a finer grain`)
    case 'available': {
      const allowed = availability.calculation.rolling.windows
      if (!allowed.includes(calculation.window)) {
        throw new Error(
          `Rolling window ${calculation.window} is not allowed at ${grain} grain; allowed windows: ${allowed.join(', ')}`,
        )
      }
      return
    }
  }
}

function assertPeriodWithinGridLimit(
  availability: ExploreAvailability,
  grain: Grain | null,
  weekStart: Weekday = MONDAY,
): void {
  const span = availability.period.periodSpan
  if (span === null || grain === null) return
  if (bucketCount(span, grain, weekStart) > MAX_WIDGET_ROWS) {
    throw new Error(
      `This period spans more than ${MAX_WIDGET_ROWS.toLocaleString('en-US')} buckets at ${grain} grain; pick a coarser grain or shorter period.`,
    )
  }
}

export function assertExploreCutAllowed(
  availability: ExploreAvailability,
  grain: Grain | null,
  comparison: ExploreComparison | null,
  calculation: ExploreCalculation | null,
  weekStart: Weekday = MONDAY,
): void {
  if (comparison !== null) assertComparisonAllowed(availability)
  if (calculation !== null) assertCalculationAllowed(availability, grain, calculation)
  if (comparison !== null || calculation !== null) assertPeriodWithinGridLimit(availability, grain, weekStart)
}
