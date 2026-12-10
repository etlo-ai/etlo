import type { WidgetData } from '~/lib/engine'
import { activeLocale } from '~/lib/formatting'

const MS_PER_DAY = 86_400_000
const monthFormats = new Map<string, Intl.DateTimeFormat>()

function monthFormat(locale: string) {
  let built = monthFormats.get(locale)
  if (!built) {
    built = new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' })
    monthFormats.set(locale, built)
  }
  return built
}

interface Day {
  year: number
  month: number
  day: number
}

function dayOf(iso: string): Day {
  const date = new Date(`${iso.slice(0, 10)}T00:00:00Z`)
  return { year: date.getUTCFullYear(), month: date.getUTCMonth(), day: date.getUTCDate() }
}

function monthOf(day: Day) {
  return monthFormat(activeLocale()).format(Date.UTC(day.year, day.month, 1))
}

function calendarName(from: Day, to: Day) {
  if (from.day !== 1 || to.day !== 1) return null
  const months = (to.year - from.year) * 12 + to.month - from.month
  if (months === 1) return monthOf(from)
  if (months === 3 && from.month % 3 === 0) return `Q${from.month / 3 + 1}`
  if (months === 12 && from.month === 0) return String(from.year)
  return null
}

function spanName(from: Day, last: Day) {
  if (from.year !== last.year) {
    return `${from.day} ${monthOf(from)} ${from.year} – ${last.day} ${monthOf(last)} ${last.year}`
  }
  if (from.month !== last.month) return `${from.day} ${monthOf(from)} – ${last.day} ${monthOf(last)}`
  if (from.day !== last.day) return `${from.day}–${last.day} ${monthOf(from)}`
  return `${from.day} ${monthOf(from)}`
}

function lengthName(from: string, to: string) {
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / MS_PER_DAY)
  if (days === 1) return 'previous day'
  if (days === 7) return 'previous week'
  return `previous ${days} days`
}

export interface ComparisonLabelOptions {
  short?: boolean
}

export function comparisonName(
  comparison: NonNullable<WidgetData['comparison']>,
  { short = false }: ComparisonLabelOptions = {},
) {
  if (comparison.from === null || comparison.to === null) return null
  if (comparison.kind === 'year_ago') return 'last year'
  const from = dayOf(comparison.from)
  const to = dayOf(comparison.to)
  const whole = calendarName(from, to)
  if (whole !== null) return whole
  if (short) return lengthName(comparison.from.slice(0, 10), comparison.to.slice(0, 10))
  const last = dayOf(new Date(Date.parse(`${comparison.to}T00:00:00Z`) - MS_PER_DAY).toISOString())
  return spanName(from, last)
}

export function comparisonLabel(comparison: WidgetData['comparison'], options: ComparisonLabelOptions = {}) {
  if (comparison === null) return 'vs previous period'
  const name = comparisonName(comparison, options)
  return name === null ? null : `vs ${name}`
}
