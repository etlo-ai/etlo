import { createHash } from 'node:crypto'
import { parseDuration } from '../duration.ts'

export interface ExpressionFunction {
  name: string
  usage: string
  description: string
  // JSONata: checks a call's arguments against this signature before calling the implementation.
  signature: string
  implementation: (...args: never[]) => unknown
}

const DAY_MS = 86_400_000
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

const pad = (value: number, width = 2) => String(value).padStart(width, '0')

// Bun: Date.parse alone also reads text like "abc-123" as a year.
const ISO_TIME = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)(Z|[+-]\d\d:?\d\d)?)?$/i

function timeMs(value: number | string, fn: string) {
  if (typeof value === 'number') return value
  const match = ISO_TIME.exec(value.trim())
  const ms = match ? Date.parse(`${match[1]}T${match[2] ?? '00:00'}${match[3] ?? 'Z'}`) : NaN
  if (!Number.isFinite(ms)) {
    throw new Error(
      `$${fn}: "${value}" isn't a date or date-time; use one like 2026-01-02T00:00:00Z, or epoch milliseconds`,
    )
  }
  return ms
}

const DIRECTIVES: Record<string, (date: Date) => string> = {
  Y: (d) => pad(d.getUTCFullYear(), 4),
  y: (d) => pad(d.getUTCFullYear() % 100),
  m: (d) => pad(d.getUTCMonth() + 1),
  d: (d) => pad(d.getUTCDate()),
  e: (d) => String(d.getUTCDate()).padStart(2, ' '),
  H: (d) => pad(d.getUTCHours()),
  I: (d) => pad(d.getUTCHours() % 12 || 12),
  p: (d) => (d.getUTCHours() < 12 ? 'AM' : 'PM'),
  M: (d) => pad(d.getUTCMinutes()),
  S: (d) => pad(d.getUTCSeconds()),
  f: (d) => pad(d.getUTCMilliseconds() * 1000, 6),
  z: () => '+0000',
  Z: () => 'UTC',
  j: (d) => pad(Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY_MS) + 1, 3),
  a: (d) => (DAYS[d.getUTCDay()] ?? '').slice(0, 3),
  A: (d) => DAYS[d.getUTCDay()] ?? '',
  b: (d) => (MONTHS[d.getUTCMonth()] ?? '').slice(0, 3),
  B: (d) => MONTHS[d.getUTCMonth()] ?? '',
  s: (d) => String(Math.floor(d.getTime() / 1000)),
  ms: (d) => String(d.getTime()),
  '%': () => '%',
}

function formatTime(time: number | string | undefined, format?: string) {
  if (time === undefined) return undefined
  const date = new Date(timeMs(time, 'formatTime'))
  if (format === undefined) return date.toISOString()
  return format.replace(/%(ms|.)/g, (directive, name: string) => {
    const write = DIRECTIVES[name]
    if (!write) {
      throw new Error(
        `$formatTime: ${directive} isn't a supported directive; the format reference lists them`,
      )
    }
    return write(date)
  })
}

const READERS: Record<string, { pattern: string; set: (parts: TimeParts, digits: string) => void }> = {
  Y: { pattern: '\\d{4}', set: (p, v) => (p.year = Number(v)) },
  y: { pattern: '\\d{2}', set: (p, v) => (p.year = 2000 + Number(v)) },
  m: { pattern: '\\d{1,2}', set: (p, v) => (p.month = Number(v)) },
  d: { pattern: '\\d{1,2}', set: (p, v) => (p.day = Number(v)) },
  H: { pattern: '\\d{1,2}', set: (p, v) => (p.hour = Number(v)) },
  M: { pattern: '\\d{1,2}', set: (p, v) => (p.minute = Number(v)) },
  S: { pattern: '\\d{1,2}', set: (p, v) => (p.second = Number(v)) },
  f: { pattern: '\\d{1,6}', set: (p, v) => (p.ms = Math.floor(Number(v.padEnd(6, '0')) / 1000)) },
  z: { pattern: 'Z|[+-]\\d\\d:?\\d\\d', set: (p, v) => (p.offsetMinutesEast = offsetMinutesEast(v)) },
  s: { pattern: '-?\\d+', set: (p, v) => (p.epochMs = Number(v) * 1000) },
  ms: { pattern: '-?\\d+', set: (p, v) => (p.epochMs = Number(v)) },
}

interface TimeParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  ms: number
  offsetMinutesEast: number
  epochMs?: number
}

function offsetMinutesEast(zone: string) {
  if (zone.toUpperCase() === 'Z') return 0
  const sign = zone.startsWith('-') ? -1 : 1
  const digits = zone.slice(1).replace(':', '')
  return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)))
}

interface CompiledTimeFormat {
  regex: RegExp
  readers: ((parts: TimeParts, digits: string) => void)[]
}

const compiledTimeFormats = new Map<string, CompiledTimeFormat>()
const MAX_TIME_FORMATS = 256

function compileTimeFormat(format: string): CompiledTimeFormat {
  const cached = compiledTimeFormats.get(format)
  if (cached) return cached
  const readers: ((parts: TimeParts, digits: string) => void)[] = []
  const source = format.replace(/%(ms|.)|[^%]+/g, (token, name: string | undefined) => {
    if (name === '%') return '%'
    if (name === undefined) return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const reader = READERS[name]
    if (!reader) {
      throw new Error(`$parseTime: %${name} isn't a directive it can read; it reads numeric ones only`)
    }
    readers.push(reader.set)
    return `(${reader.pattern})`
  })
  const compiled = { regex: new RegExp(`^${source}$`, 'i'), readers }
  if (compiledTimeFormats.size >= MAX_TIME_FORMATS) {
    const oldest = compiledTimeFormats.keys().next().value
    if (oldest !== undefined) compiledTimeFormats.delete(oldest)
  }
  compiledTimeFormats.set(format, compiled)
  return compiled
}

function parseTime(text: string | undefined, format?: string) {
  if (text === undefined) return undefined
  if (format === undefined) return timeMs(text, 'parseTime')
  const { regex, readers } = compileTimeFormat(format)
  const match = regex.exec(text.trim())
  if (!match) throw new Error(`$parseTime: "${text}" doesn't match the format "${format}"`)
  const parts: TimeParts = {
    year: 1970,
    month: 1,
    day: 1,
    hour: 0,
    minute: 0,
    second: 0,
    ms: 0,
    offsetMinutesEast: 0,
  }
  readers.forEach((set, i) => {
    const value = match[i + 1]
    if (value !== undefined) set(parts, value)
  })
  if (parts.epochMs !== undefined) return parts.epochMs
  const utc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.ms,
  )
  return utc - parts.offsetMinutesEast * 60_000
}

function duration(text: string | undefined) {
  if (text === undefined) return undefined
  const parsed = parseDuration(text)
  if ('error' in parsed) throw new Error(`$duration: ${parsed.error}`)
  return parsed.ms
}

function parseJson(text: string) {
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error("$parseJson: the text isn't valid JSON")
  }
}

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

export const EXPRESSION_FUNCTIONS: ExpressionFunction[] = [
  {
    name: 'formatTime',
    usage: '$formatTime(time, format?)',
    description:
      'Writes a time in UTC. `time` is epoch milliseconds (what $millis() gives) or a date or date-time string ' +
      '(one without a zone is UTC). `format` uses strftime directives: %Y %y %m %d %e %H %I %p %M %S, %f ' +
      '(microseconds), %z (+0000), %Z (UTC), %j (day of the year), %a %A %b %B (English names), %s (epoch seconds), ' +
      '%ms (epoch milliseconds) and %%. Without a format it gives ISO 8601, e.g. 2026-01-02T00:00:00.000Z.',
    signature: '<(ns)s?:s>',
    implementation: formatTime as ExpressionFunction['implementation'],
  },
  {
    name: 'parseTime',
    usage: '$parseTime(text, format?)',
    description:
      'Reads a time into epoch milliseconds, for arithmetic or $formatTime. Without a format `text` is an ISO 8601 ' +
      'date or date-time, UTC when it has no zone (unlike $toMillis, which reads it as local time). With one, ' +
      '`format` uses the numeric strftime directives %Y %y %m %d %H %M %S %f %z %s %ms, e.g. "%d/%m/%Y %H:%M".',
    signature: '<ss?:n>',
    implementation: parseTime as ExpressionFunction['implementation'],
  },
  {
    name: 'duration',
    usage: '$duration(text)',
    description:
      'An ISO 8601 duration in milliseconds, to add to or subtract from a time: $millis() - $duration("P30D") ' +
      'is 30 days ago. Takes weeks, days, hours, minutes and seconds; not months or years, whose length varies.',
    signature: '<s:n>',
    implementation: duration as ExpressionFunction['implementation'],
  },
  {
    name: 'parseJson',
    usage: '$parseJson(text)',
    description:
      'Reads JSON text into a value, for a setting that holds a JSON document, such as a key file the user pastes ' +
      'in: $parseJson(secrets.key_file).client_email.',
    signature: '<s:x>',
    implementation: parseJson as ExpressionFunction['implementation'],
  },
  {
    name: 'hash',
    usage: '$hash(text)',
    description:
      'A short, stable key computed from text: the first 16 hex digits of its SHA-256. For a record the site gives ' +
      "no id, join the fields that together tell it apart: $hash(record.date & '|' & record.amount).",
    signature: '<s:s>',
    implementation: hash as ExpressionFunction['implementation'],
  },
]
