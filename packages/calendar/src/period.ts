import { addDays, dayOfParts, parseDay, partsOf, type Day } from './day'
import { monthsSpan, quarterStart, spanOf, weekStartOf, type Span, type Weekday } from './span'

const DATE_PRESETS = [
  'last_7_days',
  'last_30_days',
  'last_90_days',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'this_quarter',
  'last_quarter',
  'year_to_date',
  'last_12_months',
  'last_year',
  'all_time',
] as const

export type DatePreset = (typeof DATE_PRESETS)[number]

export const RUNNING_CALENDAR_PRESETS: ReadonlySet<DatePreset> = new Set<DatePreset>([
  'this_week',
  'this_month',
  'this_quarter',
  'year_to_date',
])

export function isRunningCalendarPreset(preset: DatePreset): boolean {
  return RUNNING_CALENDAR_PRESETS.has(preset)
}

export type Period =
  | { kind: 'all-time' }
  | { kind: 'since'; first: Day }
  | { kind: 'until'; last: Day }
  | Span

export type PeriodValue = { kind: 'preset'; preset: DatePreset } | { kind: 'fixed'; days: Period }

export interface PeriodProblem {
  kind: 'problem'
  problem: string
}

const FIXED_DATES = /^(\d{4}-\d{2}-\d{2})?\.\.(\d{4}-\d{2}-\d{2})?$/

const isPreset = (value: string): value is DatePreset => (DATE_PRESETS as readonly string[]).includes(value)

export function parsePeriod(value: string): PeriodValue | PeriodProblem {
  if (isPreset(value)) return { kind: 'preset', preset: value }
  const match = FIXED_DATES.exec(value)
  const first = match?.[1] === undefined ? undefined : parseDay(match[1])
  const last = match?.[2] === undefined ? undefined : parseDay(match[2])
  if (match === null || first === null || last === null) {
    return {
      kind: 'problem',
      problem: `"${value}" isn't a date preset (${DATE_PRESETS.join(', ')}) or a range like 2026-01-01..2026-03-31`,
    }
  }
  if (first !== undefined && last !== undefined && first > last) {
    return { kind: 'problem', problem: `Date range "${value}" ends before it starts` }
  }
  return { kind: 'fixed', days: boundedBy(first, last) }
}

function boundedBy(first: Day | undefined, last: Day | undefined): Period {
  if (first !== undefined && last !== undefined) return spanOf(first, last)
  if (first !== undefined) return { kind: 'since', first }
  if (last !== undefined) return { kind: 'until', last }
  return { kind: 'all-time' }
}

export function periodDays(value: PeriodValue, today: Day, weekStart: Weekday): Period {
  return value.kind === 'fixed' ? value.days : presetDays(value.preset, today, weekStart)
}

export function fullPeriodSpan(value: PeriodValue, today: Day, weekStart: Weekday): Period {
  if (value.kind === 'preset' && value.preset === 'year_to_date') {
    return monthsSpan(partsOf(today).year, 0, 12)
  }
  return periodDays(value, today, weekStart)
}

function presetDays(preset: DatePreset, today: Day, weekStart: Weekday): Period {
  switch (preset) {
    case 'last_7_days':
      return spanOf(addDays(today, -6), today)
    case 'last_30_days':
      return spanOf(addDays(today, -29), today)
    case 'last_90_days':
      return spanOf(addDays(today, -89), today)
    case 'this_week': {
      const week = weekStartOf(today, weekStart)
      return spanOf(week, addDays(week, 6))
    }
    case 'last_week': {
      const week = weekStartOf(today, weekStart)
      return spanOf(addDays(week, -7), addDays(week, -1))
    }
    case 'this_month': {
      const { year, monthIndex } = partsOf(today)
      return monthsSpan(year, monthIndex, 1)
    }
    case 'last_month': {
      const { year, monthIndex } = partsOf(today)
      return monthsSpan(year, monthIndex - 1, 1)
    }
    case 'this_quarter': {
      const { year, monthIndex } = partsOf(today)
      return monthsSpan(year, quarterStart(monthIndex), 3)
    }
    case 'last_quarter': {
      const { year, monthIndex } = partsOf(today)
      return monthsSpan(year, quarterStart(monthIndex) - 3, 3)
    }
    case 'year_to_date':
      return spanOf(dayOfParts(partsOf(today).year, 0, 1), today)
    case 'last_12_months': {
      const { year, monthIndex } = partsOf(today)
      return monthsSpan(year, monthIndex - 11, 12)
    }
    case 'last_year':
      return monthsSpan(partsOf(today).year - 1, 0, 12)
    case 'all_time':
      return { kind: 'all-time' }
  }
}
