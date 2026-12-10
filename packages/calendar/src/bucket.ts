import { addDays, dayOfParts, daysFrom, MS_PER_DAY, parseDay, partsOf, utcMsOf, type Day } from './day'
import { periodDays, type PeriodValue } from './period'
import { monthsSpan, quarterStart, spanOf, weekStartOf, type Span, type Weekday } from './span'

export const GRAINS = ['day', 'week', 'month', 'quarter', 'year'] as const

export type Grain = (typeof GRAINS)[number]

export const GRAIN_UNIT: Record<Grain, string> = {
  day: 'd',
  week: 'w',
  month: 'm',
  quarter: 'q',
  year: 'y',
}

export const ROLLING_WINDOWS: Record<Grain, readonly number[]> = {
  day: [7, 28],
  week: [4],
  month: [3, 12],
  quarter: [4],
  year: [],
}

export const MAX_BUCKET_COUNT = 5_000

const MIN_ISO_DAY = '0000-01-01' as Day
const MAX_ISO_DAY = '9999-12-31' as Day
const MIN_ISO_DAY_MS = utcMsOf(MIN_ISO_DAY)
const MAX_ISO_DAY_MS = utcMsOf(MAX_ISO_DAY)

function clampIsoDay(ms: number): Day {
  if (ms < MIN_ISO_DAY_MS) return MIN_ISO_DAY
  if (ms > MAX_ISO_DAY_MS) return MAX_ISO_DAY
  return new Date(ms).toISOString().slice(0, 10) as Day
}

export function bucketSpan(day: Day, grain: Grain, weekStart: Weekday): Span {
  switch (grain) {
    case 'day':
      return spanOf(day, day)
    case 'week': {
      const first = weekStartOf(day, weekStart)
      const lastMs = utcMsOf(first) + 6 * MS_PER_DAY
      return spanOf(
        first,
        lastMs > MAX_ISO_DAY_MS ? MAX_ISO_DAY : (new Date(lastMs).toISOString().slice(0, 10) as Day),
      )
    }
    case 'month': {
      const { year, monthIndex } = partsOf(day)
      return monthsSpan(year, monthIndex, 1)
    }
    case 'quarter': {
      const { year, monthIndex } = partsOf(day)
      return monthsSpan(year, quarterStart(monthIndex), 3)
    }
    case 'year':
      return monthsSpan(partsOf(day).year, 0, 12)
  }
}

const BUCKET_VALUE = /^(\d{4})-(\d{2})(?:-(\d{2}))?/

export function bucketDay(value: unknown): Day | null {
  if (value === null || value === undefined) return null
  const match = BUCKET_VALUE.exec(String(value))
  if (!match) return null
  return parseDay(`${match[1]}-${match[2]}-${match[3] ?? '01'}`)
}

function nextBucketMs(start: Day, grain: Grain): number {
  switch (grain) {
    case 'day':
      return utcMsOf(start) + MS_PER_DAY
    case 'week':
      return utcMsOf(start) + 7 * MS_PER_DAY
    case 'month': {
      const { year, monthIndex, date } = partsOf(start)
      return Date.UTC(year, monthIndex + 1, date)
    }
    case 'quarter': {
      const { year, monthIndex, date } = partsOf(start)
      return Date.UTC(year, monthIndex + 3, date)
    }
    case 'year': {
      const { year, monthIndex, date } = partsOf(start)
      return Date.UTC(year + 1, monthIndex, date)
    }
  }
}

function dayAfterBucket(start: Day, grain: Grain): Day | null {
  const ms = nextBucketMs(start, grain)
  if (ms > MAX_ISO_DAY_MS) return null
  return new Date(ms).toISOString().slice(0, 10) as Day
}

function shiftDayByMonths(day: Day, months: number): Day {
  const { year, monthIndex, date } = partsOf(day)
  const targetMonth = monthIndex + months
  const shiftedMs = Date.UTC(year, targetMonth, date)
  if (shiftedMs < MIN_ISO_DAY_MS || shiftedMs > MAX_ISO_DAY_MS) return clampIsoDay(shiftedMs)
  const shifted = dayOfParts(year, targetMonth, date)
  const expectedMonth = ((targetMonth % 12) + 12) % 12
  return partsOf(shifted).monthIndex === expectedMonth ? shifted : dayOfParts(year, targetMonth + 1, 0)
}

export function stepBucket(day: Day, grain: Grain, count: number): Day {
  if (count === 0) return day
  switch (grain) {
    case 'day':
      return clampIsoDay(utcMsOf(day) + count * MS_PER_DAY)
    case 'week':
      return clampIsoDay(utcMsOf(day) + count * 7 * MS_PER_DAY)
    case 'month':
      return shiftDayByMonths(day, count)
    case 'quarter':
      return shiftDayByMonths(day, count * 3)
    case 'year':
      return shiftDayByMonths(day, count * 12)
  }
}

function countBetweenStarts(firstStart: Day, lastStart: Day, grain: Grain): number {
  switch (grain) {
    case 'day':
      return daysFrom(firstStart, lastStart) + 1
    case 'week':
      return Math.floor(daysFrom(firstStart, lastStart) / 7) + 1
    case 'month': {
      const first = partsOf(firstStart)
      const last = partsOf(lastStart)
      return (last.year - first.year) * 12 + (last.monthIndex - first.monthIndex) + 1
    }
    case 'quarter': {
      const first = partsOf(firstStart)
      const last = partsOf(lastStart)
      return ((last.year - first.year) * 12 + (last.monthIndex - first.monthIndex)) / 3 + 1
    }
    case 'year':
      return partsOf(lastStart).year - partsOf(firstStart).year + 1
  }
}

export function bucketCount(span: Span, grain: Grain, weekStart: Weekday): number {
  if (span.first > span.last) return 0
  const firstStart = bucketSpan(span.first, grain, weekStart).first
  const lastStart = bucketSpan(span.last, grain, weekStart).first
  return countBetweenStarts(firstStart, lastStart, grain)
}

const PAD2 = Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0'))

function formatUtcDay(ms: number): Day {
  const d = new Date(ms)
  const y = d.getUTCFullYear()
  const yStr = y >= 1000 ? String(y) : String(y).padStart(4, '0')
  return `${yStr}-${PAD2[d.getUTCMonth() + 1]}-${PAD2[d.getUTCDate()]}` as Day
}

function monthFirstDay(year: number, monthIndex: number): Day {
  const yStr = year >= 1000 ? String(year) : String(year).padStart(4, '0')
  return `${yStr}-${PAD2[monthIndex + 1]}-01` as Day
}

function fixedStepStarts(firstStart: Day, lastStart: Day, stepMs: number): Day[] {
  const starts: Day[] = []
  const endMs = utcMsOf(lastStart)
  for (let ms = utcMsOf(firstStart); ms <= endMs && ms <= MAX_ISO_DAY_MS; ms += stepMs) {
    starts.push(formatUtcDay(ms))
  }
  return starts
}

function monthStepStarts(firstStart: Day, lastStart: Day, monthStep: number): Day[] {
  const starts: Day[] = []
  const first = partsOf(firstStart)
  const last = partsOf(lastStart)
  const endMonth = last.year * 12 + last.monthIndex
  for (let m = first.year * 12 + first.monthIndex; m <= endMonth; m += monthStep) {
    const year = Math.floor(m / 12)
    if (year > 9999) break
    starts.push(monthFirstDay(year, m - year * 12))
  }
  return starts
}

export function bucketStarts(
  span: Span,
  grain: Grain,
  weekStart: Weekday,
  maxBuckets = MAX_BUCKET_COUNT,
): Day[] {
  if (span.first > span.last) return []
  const firstStart = bucketSpan(span.first, grain, weekStart).first
  const lastStart = bucketSpan(span.last, grain, weekStart).first
  if (countBetweenStarts(firstStart, lastStart, grain) > maxBuckets) {
    throw new Error(
      `This period spans more than ${maxBuckets.toLocaleString('en-US')} buckets at ${grain} grain; pick a coarser grain or shorter period.`,
    )
  }
  if (grain === 'day') return fixedStepStarts(firstStart, lastStart, MS_PER_DAY)
  if (grain === 'week') return fixedStepStarts(firstStart, lastStart, 7 * MS_PER_DAY)
  return monthStepStarts(firstStart, lastStart, grain === 'month' ? 1 : grain === 'quarter' ? 3 : 12)
}

export function isOpenBucket(value: unknown, grain: Grain, today: Day): boolean {
  const start = bucketDay(value)
  if (start === null || start > today) return false
  const next = dayAfterBucket(start, grain)
  return next === null || today < next
}

const MAX_DAILY_DAYS = 31
const MAX_WEEKLY_DAYS = 26 * 7
const MAX_MONTHLY_YEARS = 3

export function autoGrain(value: PeriodValue, today: Day, weekStart: Weekday): Grain {
  const days = periodDays(value, today, weekStart)
  if (days.kind !== 'span') return 'year'
  const count = daysFrom(days.first, days.last) + 1
  if (count <= MAX_DAILY_DAYS) return 'day'
  if (count <= MAX_WEEKLY_DAYS) return 'week'
  const { year, monthIndex, date } = partsOf(days.first)
  const monthlyUntil = dayOfParts(year + MAX_MONTHLY_YEARS, monthIndex, date)
  return addDays(days.last, 1) <= monthlyUntil ? 'month' : 'quarter'
}
