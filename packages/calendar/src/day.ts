declare const CALENDAR_DAY: unique symbol

export type Day = string & { readonly [CALENDAR_DAY]: true }

export const MS_PER_DAY = 86_400_000
const DAY_TEXT = /^\d{4}-\d{2}-\d{2}$/

const dayOfUtcMs = (ms: number) => new Date(ms).toISOString().slice(0, 10) as Day

export function partsOf(day: Day): DayParts {
  const year =
    (day.charCodeAt(0) - 48) * 1000 +
    (day.charCodeAt(1) - 48) * 100 +
    (day.charCodeAt(2) - 48) * 10 +
    (day.charCodeAt(3) - 48)
  const monthIndex = (day.charCodeAt(5) - 48) * 10 + (day.charCodeAt(6) - 48) - 1
  const date = (day.charCodeAt(8) - 48) * 10 + (day.charCodeAt(9) - 48)
  return { year, monthIndex, date }
}

export function utcMsOf(day: Day) {
  const { year, monthIndex, date } = partsOf(day)
  // JS: Date.UTC maps years 0..99 to 1900..1999; setUTCFullYear handles year 0..99 accurately.
  if (year >= 100) return Date.UTC(year, monthIndex, date)
  return Date.parse(`${day}T00:00:00Z`)
}

export function parseDay(text: string): Day | null {
  if (!DAY_TEXT.test(text)) return null
  const ms = Date.parse(`${text}T00:00:00Z`)
  if (Number.isNaN(ms) || dayOfUtcMs(ms) !== text) return null
  return text as Day
}

export const addDays = (day: Day, days: number) => dayOfUtcMs(utcMsOf(day) + days * MS_PER_DAY)

export const daysFrom = (first: Day, last: Day) => (utcMsOf(last) - utcMsOf(first)) / MS_PER_DAY

export interface DayParts {
  year: number
  monthIndex: number
  date: number
}

// JS: Date.UTC takes a 0-based month and carries a month or day out of range into the next field, so day 0 is
// the last day of the month before.
export const dayOfParts = (year: number, monthIndex: number, date: number) =>
  dayOfUtcMs(Date.UTC(year, monthIndex, date))

export const weekdayOf = (day: Day) => new Date(utcMsOf(day)).getUTCDay()
