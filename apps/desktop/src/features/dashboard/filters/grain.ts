import { GRAINS, MS_PER_DAY } from '@etlo/calendar'
import type { Grain } from '~/lib/engine'

export const GRAIN_LABELS: Record<Grain, string> = {
  day: 'Day',
  week: 'Week',
  month: 'Month',
  quarter: 'Quarter',
  year: 'Year',
}

export const GRAIN_CHOICES: readonly (Grain | 'auto')[] = ['auto', ...GRAINS]

export function resolvedGrain(widgets: readonly { grain: Grain | null }[]): Grain | null {
  const bucketed = widgets.find((widget) => widget.grain !== null)
  return bucketed === undefined ? null : bucketed.grain
}

export function grainChipLabel(value: unknown, resolved: Grain | null): string {
  if (value === 'auto') return resolved === null ? 'Auto' : `Auto (${GRAIN_LABELS[resolved].toLowerCase()})`
  if (typeof value === 'string' && value in GRAIN_LABELS) return GRAIN_LABELS[value as Grain]
  return '—'
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const BUCKET = /^(\d{4})-(\d{2})(?:-(\d{2}))?/
const DATE_VALUE = /^(\d{4})-(\d{2})(?:-(\d{2}))?(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?Z?)?$/

interface BucketStart {
  year: number
  month: number
  day: number
}

function bucketStart(value: unknown): BucketStart | null {
  if (value === null || value === undefined) return null
  const match = BUCKET.exec(String(value))
  if (!match) return null
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: match[3] === undefined ? 1 : Number(match[3]),
  }
}

interface DateParts {
  year: number
  month: number
  day: number | null
  hour: number
  minute: number
  second: number
}

function dateParts(value: unknown): DateParts | null {
  if (typeof value !== 'string') return null
  const match = DATE_VALUE.exec(value)
  if (!match) return null
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: match[3] === undefined ? null : Number(match[3]),
    hour: Number(match[4] ?? 0),
    minute: Number(match[5] ?? 0),
    second: Number(match[6] ?? 0),
  }
}

const atMidnight = (date: DateParts) => date.hour === 0 && date.minute === 0 && date.second === 0

function steps(dates: DateParts[], index: (date: DateParts) => number) {
  const sorted = [...new Set(dates.map(index))].sort((a, b) => a - b)
  const diffs: number[] = []
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]
    const curr = sorted[i]
    if (prev !== undefined && curr !== undefined) diffs.push(curr - prev)
  }
  return diffs
}

function midnightDates(values: readonly unknown[]): DateParts[] | null {
  const dates: DateParts[] = []
  for (const value of values) {
    if (value === null || value === undefined) continue
    const parts = dateParts(value)
    if (!parts || !atMidnight(parts)) return null
    dates.push(parts)
  }
  return dates
}

function monthStartGrain(dates: DateParts[]): 'year' | 'quarter' | 'month' {
  if (dates.length > 1 && dates.every((date) => date.month === 1)) return 'year'
  const monthSteps = steps(dates, (date) => date.year * 12 + date.month)
  const quarterStarts = dates.every((date) => (date.month - 1) % 3 === 0)
  const quarterly = quarterStarts && monthSteps.length >= 2 && monthSteps.every((step) => step === 3)
  return quarterly ? 'quarter' : 'month'
}

function dayStartGrain(dates: DateParts[]): 'week' | 'day' {
  const daySteps = steps(dates, (date) => Date.UTC(date.year, date.month - 1, date.day ?? 1) / MS_PER_DAY)
  return daySteps.length > 0 && daySteps.every((step) => step % 7 === 0) ? 'week' : 'day'
}

export function inferGrain(values: readonly unknown[]): Grain | null {
  const dates = midnightDates(values)
  if (dates === null || dates.length === 0) return null
  if (dates.some((date) => date.day === null)) return 'month'
  if (dates.every((date) => date.day === 1)) return monthStartGrain(dates)
  return dayStartGrain(dates)
}

export function dateLabel(value: unknown): string | null {
  const date = dateParts(value)
  if (!date) return null
  const month = MONTHS[date.month - 1]
  if (month === undefined) return null
  if (date.day === null) return `${month} ${date.year}`
  const day = `${month} ${date.day}, ${date.year}`
  if (atMidnight(date)) return day
  const time = `${String(date.hour).padStart(2, '0')}:${String(date.minute).padStart(2, '0')}`
  return `${day}, ${time}`
}

export function grainLabel(value: unknown, grain: Grain): string {
  if (value === null || value === undefined) return ''
  const start = bucketStart(value)
  if (!start) return String(value)
  const month = MONTHS[start.month - 1] ?? String(start.month)
  switch (grain) {
    case 'day':
    case 'week':
      return `${month} ${start.day}`
    case 'month':
      return `${month} ${start.year}`
    case 'quarter':
      return `Q${Math.floor((start.month - 1) / 3) + 1} ${start.year}`
    case 'year':
      return String(start.year)
  }
}
