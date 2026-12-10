import { addDays, dayOfParts, weekdayOf, type Day } from './day'

export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6

export const SUNDAY: Weekday = 0
export const MONDAY: Weekday = 1

export const WEEK_STARTS = ['monday', 'sunday'] as const
export type WeekStart = (typeof WEEK_STARTS)[number]

export function weekdayOfWeekStart(weekStart: WeekStart): Weekday {
  return weekStart === 'sunday' ? SUNDAY : MONDAY
}

export function parseWeekStart(value: unknown): WeekStart | null {
  return value === 'monday' || value === 'sunday' ? value : null
}

export interface Span {
  kind: 'span'
  first: Day
  last: Day
}

export const spanOf = (first: Day, last: Day): Span => ({ kind: 'span', first, last })

export const fixedPeriod = (span: Span) => `${span.first}..${span.last}`

export function weekStartOf(day: Day, weekStart: Weekday) {
  return addDays(day, -((weekdayOf(day) - weekStart + 7) % 7))
}

export const quarterStart = (monthIndex: number) => Math.floor(monthIndex / 3) * 3

export const monthsSpan = (year: number, monthIndex: number, count: number) =>
  spanOf(dayOfParts(year, monthIndex, 1), dayOfParts(year, monthIndex + count, 0))
