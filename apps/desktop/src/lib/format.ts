import type { ColumnKind, ValueFormat } from '~/lib/engine'
import { activeDefaultCurrency, activeHourCycle, activeLocale } from '~/lib/formatting'

export interface FormatOptions {
  format?: ValueFormat
  currency?: string
  compact?: boolean
  decimals?: number
  unit?: string
}

function fractionDigits(format: ValueFormat, compact: boolean, decimals: number | undefined) {
  if (decimals !== undefined) {
    const digits = compact ? Math.min(decimals, 1) : decimals
    return { minimumFractionDigits: digits, maximumFractionDigits: digits }
  }
  if (format === 'percent') return { maximumFractionDigits: 1 }
  if (compact) return { maximumFractionDigits: 1 }
  return { maximumFractionDigits: format === 'currency' ? 0 : 2 }
}

export function formatValue(
  value: unknown,
  { format = 'number', currency, compact = false, decimals, unit }: FormatOptions = {},
) {
  if (value === null || value === undefined) return '—'
  if (typeof value !== 'number') return String(value)
  const resolvedCurrency = currency ?? activeDefaultCurrency()
  const text = numberFormat(activeLocale(), format, resolvedCurrency, compact, decimals).format(value)
  return unit ? `${text} ${unit}` : text
}

function numberFormatOptions(
  format: ValueFormat,
  currency: string,
  compact: boolean,
  decimals: number | undefined,
): Intl.NumberFormatOptions {
  const digits = fractionDigits(format, compact, decimals)
  const notation = compact ? 'compact' : 'standard'
  switch (format) {
    case 'currency':
      return { style: 'currency', currency, notation, ...digits }
    case 'percent':
      return { style: 'percent', ...digits }
    case 'number':
      return { notation, ...digits }
  }
}

const numberFormats = new Map<string, Intl.NumberFormat>()

function numberFormat(
  locale: string,
  format: ValueFormat,
  currency: string,
  compact: boolean,
  decimals: number | undefined,
) {
  const key = `${locale}|${format}|${format === 'currency' ? currency : ''}|${compact ? 1 : 0}|${decimals ?? ''}`
  let built = numberFormats.get(key)
  if (!built) {
    built = new Intl.NumberFormat(locale, numberFormatOptions(format, currency, compact, decimals))
    numberFormats.set(key, built)
  }
  return built
}

export function formatPoints(change: number) {
  const points = change * 100
  return `${points > 0 ? '+' : ''}${formatValue(points, { decimals: 1 })} pts`
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  let value = bytes
  let unitIndex = 0
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  const unit = BYTE_UNITS[unitIndex] ?? 'TB'
  if (unitIndex === 0) return `${Math.round(value)} B`
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10
  return `${rounded} ${unit}`
}

const DEFAULT_WORKSPACE_FOLDER = 'workspace'

export function workspaceLabel(path: string | undefined) {
  const name = path?.split(/[\\/]/).filter(Boolean).at(-1)
  return !name || name === DEFAULT_WORKSPACE_FOLDER ? 'Local workspace' : name
}

export function humanize(name: string) {
  const words = name.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const RELATIVE_UNITS: readonly [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
]

type TimeAgoStyle = 'long' | 'narrow'

const relativeFormats = new Map<TimeAgoStyle, Intl.RelativeTimeFormat>()

function relativeFormat(style: TimeAgoStyle) {
  let format = relativeFormats.get(style)
  if (!format) {
    format = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style })
    relativeFormats.set(style, format)
  }
  return format
}

export function timeAgo(iso: string | null | undefined, now = Date.now(), style: TimeAgoStyle = 'long') {
  if (!iso) return 'never'
  const seconds = Math.round((now - Date.parse(iso)) / 1000)
  if (seconds < 45) return 'just now'
  const format = relativeFormat(style)
  for (const [unit, size] of RELATIVE_UNITS) {
    if (seconds >= size) return format.format(-Math.round(seconds / size), unit)
  }
  return format.format(-1, 'minute')
}

export function timeUntil(ms: number, now = Date.now()) {
  const minutes = Math.max(1, Math.round((ms - now) / 60_000))
  if (minutes < 60) return `in ${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `in ${hours} h`
  return `in ${Math.round(hours / 24)} d`
}

const dateTimeFormats = new Map<string, Intl.DateTimeFormat>()

function cachedDateTimeFormat(key: string, build: () => Intl.DateTimeFormat) {
  let built = dateTimeFormats.get(key)
  if (!built) {
    built = build()
    dateTimeFormats.set(key, built)
  }
  return built
}

export function formatClockTime(value: number | Date) {
  const locale = activeLocale()
  const hourCycle = activeHourCycle()
  const format = cachedDateTimeFormat(
    `clock|${locale}|${hourCycle ?? ''}`,
    () => new Intl.DateTimeFormat(locale, { timeStyle: 'short', ...(hourCycle ? { hourCycle } : {}) }),
  )
  return format.format(value)
}

export function formatFullDateTime(value: number | Date) {
  const locale = activeLocale()
  const hourCycle = activeHourCycle()
  const format = cachedDateTimeFormat(
    `full|${locale}|${hourCycle ?? ''}`,
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
        ...(hourCycle ? { hourCycle } : {}),
      }),
  )
  return format.format(value)
}

export function formatMoment(ms: number, now = Date.now()) {
  const today = new Date(ms).toDateString() === new Date(now).toDateString()
  if (today) return formatClockTime(ms)
  const locale = activeLocale()
  const hourCycle = activeHourCycle()
  const format = cachedDateTimeFormat(
    `moment|${locale}|${hourCycle ?? ''}`,
    () =>
      new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        ...(hourCycle ? { hourCycle } : {}),
      }),
  )
  return format.format(ms)
}

export function cadence(everyMinutes: number) {
  if (everyMinutes % 1440 === 0) return everyMinutes === 1440 ? 'daily' : `every ${everyMinutes / 1440} days`
  if (everyMinutes % 60 === 0) return everyMinutes === 60 ? 'hourly' : `every ${everyMinutes / 60} hours`
  return `every ${everyMinutes} min`
}

// DuckDB: DATE and TIMESTAMP values arrive as strings without a zone, so they are shown in UTC, as stored.
export function formatDate(value: string, withTime = false) {
  const iso = value.replace(' ', 'T')
  const ms = Date.parse(/[zZ]|[+-]\d\d(:?\d\d)?$/.test(iso) || !iso.includes('T') ? iso : `${iso}Z`)
  if (Number.isNaN(ms)) return value
  const locale = activeLocale()
  if (!withTime) {
    const format = cachedDateTimeFormat(
      `date-utc|${locale}`,
      () => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }),
    )
    return format.format(ms)
  }
  const hourCycle = activeHourCycle()
  const format = cachedDateTimeFormat(
    `datetime-utc|${locale}|${hourCycle ?? ''}`,
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'medium',
        timeZone: 'UTC',
        ...(hourCycle ? { hourCycle } : {}),
      }),
  )
  return format.format(ms)
}

export function formatCalendarDay(value: Date | number, options: { withYear?: boolean; utc?: boolean } = {}) {
  const { withYear = true, utc = false } = options
  const locale = activeLocale()
  const format = cachedDateTimeFormat(
    `cal-day|${locale}|${withYear ? 1 : 0}|${utc ? 1 : 0}`,
    () =>
      new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        ...(withYear ? { year: 'numeric' } : {}),
        ...(utc ? { timeZone: 'UTC' } : {}),
      }),
  )
  return format.format(value)
}

const DECIMAL_TYPE = /^DECIMAL\(\d+,(\d+)\)$/
const HEX_BYTES = /^\\x([0-9a-f]*)(…?)$/i
const BYTES_SHOWN = 8

export function decimalScale(type: string): number | undefined {
  const scale = DECIMAL_TYPE.exec(type)?.[1]
  return scale === undefined ? undefined : Number(scale)
}

function formatByteCount(length: number, truncated: boolean) {
  const unit = length === 1 && !truncated ? 'byte' : 'bytes'
  return `${formatValue(length)}${truncated ? '+' : ''} ${unit}`
}

export function bytesLabel(value: string) {
  const match = HEX_BYTES.exec(value)
  if (!match) return value
  const hex = match[1] ?? ''
  const cut = match[2] ?? ''
  if (cut === '' && hex.length % 2 === 1) return value
  const length = Math.floor(hex.length / 2)
  if (length === 0) return '0 bytes'
  const truncated = cut !== ''
  const suffix = length > BYTES_SHOWN || truncated ? '…' : ''
  return `${formatByteCount(length, truncated)} · ${hex.slice(0, BYTES_SHOWN * 2)}${suffix}`
}

const exactNumberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 10 })

export function formatExactNumber(value: number) {
  return Number.isFinite(value) ? exactNumberFormat.format(value) : String(value)
}

export function formatNumber(value: unknown, scale?: number) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return String(value)
  if (scale !== undefined) return formatValue(n, { decimals: scale })
  return n !== 0 && Math.abs(n) < 0.01 ? String(Number(n.toPrecision(4))) : formatValue(n)
}

function formatTypedCell(value: unknown, kind: ColumnKind, type: string) {
  if (kind === 'number') return formatNumber(value, decimalScale(type))
  if (typeof value === 'string') {
    if (type === 'BLOB') return bytesLabel(value)
    if (kind === 'date' || kind === 'timestamp') return formatDate(value, kind === 'timestamp')
  }
  return String(value)
}

export function cellText(value: unknown, options: { kind?: ColumnKind; type?: string; empty?: string } = {}) {
  if (value === null || value === undefined) return options.empty ?? 'null'
  if (typeof value === 'object') return JSON.stringify(value)
  const kind = options.kind ?? (typeof value === 'number' ? 'number' : 'string')
  return formatTypedCell(value, kind, options.type ?? '')
}

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

const COLUMN_TYPE_LABELS: Record<string, string> = {
  VARCHAR: 'text',
  BIGINT: 'integer',
  INTEGER: 'integer',
  DOUBLE: 'number',
  BOOLEAN: 'boolean',
  DATE: 'date',
  TIMESTAMP: 'timestamp',
  JSON: 'json',
}

export function formatColumnType(type: string): string {
  const label = COLUMN_TYPE_LABELS[type]
  if (label) return label
  if (type.startsWith('DECIMAL')) return 'decimal'
  return type.toLowerCase()
}
