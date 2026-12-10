import { addDays, dayOfParts, daysFrom, partsOf, type Day } from './day'
import {
  fullPeriodSpan,
  isRunningCalendarPreset,
  periodDays,
  type DatePreset,
  type PeriodValue,
} from './period'
import { spanOf, type Span, type Weekday } from './span'

export type ComparisonKind = 'previous' | 'year_ago'

export function comparisonLabel(kind: ComparisonKind): string {
  return kind === 'year_ago' ? 'Last year' : 'Previous period'
}

export type ComparisonPeriod = Span | { kind: 'none' }

type CalendarStep = { days: number } | { months: number } | 'same-length-before'

const PRESET_STEP: Record<DatePreset, CalendarStep> = {
  last_7_days: 'same-length-before',
  last_30_days: 'same-length-before',
  last_90_days: 'same-length-before',
  this_week: { days: 7 },
  last_week: { days: 7 },
  this_month: { months: 1 },
  last_month: { months: 1 },
  this_quarter: { months: 3 },
  last_quarter: { months: 3 },
  year_to_date: { months: 12 },
  last_12_months: { months: 12 },
  last_year: { months: 12 },
  all_time: 'same-length-before',
}

function shiftMonths(day: Day, months: number) {
  const { year, monthIndex, date } = partsOf(day)
  const shifted = dayOfParts(year, monthIndex + months, date)
  const overflowed = partsOf(shifted).monthIndex !== (((monthIndex + months) % 12) + 12) % 12
  return overflowed ? dayOfParts(year, monthIndex + months + 1, 1) : shifted
}

const upTo = (first: Day, end: Day) => spanOf(first, addDays(end, -1))

function shiftSpan(kind: ComparisonKind, value: PeriodValue, first: Day, end: Day): Span {
  if (kind === 'year_ago') return upTo(shiftMonths(first, -12), shiftMonths(end, -12))
  const step = value.kind === 'preset' ? PRESET_STEP[value.preset] : 'same-length-before'
  if (step === 'same-length-before') return upTo(addDays(first, -daysFrom(first, end)), first)
  if ('days' in step) return upTo(addDays(first, -step.days), addDays(end, -step.days))
  return upTo(shiftMonths(first, -step.months), shiftMonths(end, -step.months))
}

export function comparisonPeriod(
  kind: ComparisonKind,
  value: PeriodValue,
  today: Day,
  weekStart: Weekday,
): ComparisonPeriod {
  const days = periodDays(value, today, weekStart)
  if (days.kind !== 'span') return { kind: 'none' }
  const runs = value.kind === 'preset' && days.last > today
  const end = addDays(runs ? today : days.last, 1)
  return shiftSpan(kind, value, days.first, end)
}

export function fullComparisonPeriod(
  kind: ComparisonKind,
  value: PeriodValue,
  today: Day,
  weekStart: Weekday,
): ComparisonPeriod {
  if (value.kind !== 'preset' || !isRunningCalendarPreset(value.preset)) {
    return comparisonPeriod(kind, value, today, weekStart)
  }
  const days = fullPeriodSpan(value, today, weekStart)
  if (days.kind !== 'span') return { kind: 'none' }
  return shiftSpan(kind, value, days.first, addDays(days.last, 1))
}
