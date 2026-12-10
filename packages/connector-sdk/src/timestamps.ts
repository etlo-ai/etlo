import { epochMs } from './duration.ts'

export function timestampText(value: unknown): string | undefined {
  const micros = timestampMicros(value)
  return micros === undefined ? undefined : formatMicros(micros)
}

const FIRST_MICROS = BigInt(utcMs(0, 1, 1)) * 1000n
const PAST_LAST_MICROS = BigInt(utcMs(10000, 1, 1)) * 1000n

export function timestampMicros(value: unknown): bigint | undefined {
  const micros = epochMicros(value)
  if (micros === undefined || micros < FIRST_MICROS || micros >= PAST_LAST_MICROS) return undefined
  return micros
}

export function textMs(text: string): number | undefined {
  const micros = textMicros(text)
  if (micros === undefined) return undefined
  return floorMicrosToMs(micros)
}

const floorMicrosToMs = (micros: bigint) => Number(micros / 1000n) - (micros % 1000n < 0n ? 1 : 0)

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$/

const ISO_SHAPED = /^\s*\d{4}-\d{2}-\d{2}/

const NAMED_ZONE =
  /(?:^|[\s,])(?:(?:GMT|UTC?)(?:[+-]\d{2}:?\d{2})?|Z|[ECMP][SD]T|[+-]\d{2}:?\d{2})(?=$|[\s)])/i

const pad = (n: number, width = 2) => String(n).padStart(width, '0')

// JS: Date.UTC maps years 0 to 99 to 1900 to 1999, and setUTCFullYear doesn't.
function utcMs(year: number, month: number, day: number, hour = 0, minute = 0, second = 0) {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, 0)
  return date.getTime()
}

function isoZoneOffsetMicros(zone: string | undefined): bigint {
  if (!zone || zone.toUpperCase() === 'Z') return 0n
  const sign = zone[0] === '-' ? -1n : 1n
  const digits = zone.slice(1).replace(':', '')
  const offsetMinutes = BigInt(Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || 0))
  return sign * offsetMinutes * 60_000_000n
}

function validIsoParts(ms: number, month: number, day: number, hour: number, minute: number, second: number) {
  if (!Number.isFinite(ms)) return false
  if (hour > 23 || minute > 59 || second > 59) return false
  const check = new Date(ms)
  // JS: a Date rolls Feb 30 over to March, so a real date is one that round-trips.
  return check.getUTCDate() === day && check.getUTCMonth() === month - 1
}

function parseIso(text: string): bigint | undefined {
  const m = ISO.exec(text.trim())
  if (!m) return undefined
  const [, y, mo, d, h = '0', mi = '0', s = '0', frac = '', zone] = m
  const month = Number(mo)
  const day = Number(d)
  const hour = Number(h)
  const minute = Number(mi)
  const second = Number(s)
  const ms = utcMs(Number(y), month, day, hour, minute, second)
  if (!validIsoParts(ms, month, day, hour, minute, second)) return undefined
  const micros = BigInt(ms) * 1000n + BigInt(frac.slice(0, 6).padEnd(6, '0'))
  return micros - isoZoneOffsetMicros(zone)
}

function epochMicros(value: unknown): bigint | undefined {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? BigInt(value.getTime()) * 1000n : undefined
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined
    return BigInt(Math.round(epochMs(value))) * 1000n
  }
  if (typeof value === 'string') return textMicros(value)
  return undefined
}

function textMicros(text: string): bigint | undefined {
  return canonicalUtcMicros(text) ?? parsedTextMicros(text)
}

const ZERO = 48
const DASH = 45
const COLON = 58
const DOT = 46
const UPPER_T = 84
const UPPER_Z = 90
const DATE_LENGTH = 10
const SECONDS_END = 19
const MICROS_DIGITS = 6
const MAX_FRACTION_DIGITS = 9
const MS_PER_DAY = 86_400_000
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function digitsAt(text: string, from: number, count: number) {
  let value = 0
  for (let i = from; i < from + count; i++) {
    const digit = text.charCodeAt(i) - ZERO
    if (!(digit >= 0 && digit <= 9)) return -1
    value = value * 10 + digit
  }
  return value
}

const isLeapYear = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)

function daysInMonth(year: number, month: number) {
  return month === 2 && isLeapYear(year) ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0)
}

function daysSinceEpoch(year: number, month: number, day: number) {
  const y = month <= 2 ? year - 1 : year
  const era = Math.floor(y / 400)
  const yearOfEra = y - era * 400
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear
  return era * 146_097 + dayOfEra - 719_468
}

function canonicalDateMs(text: string) {
  if (text.charCodeAt(4) !== DASH || text.charCodeAt(7) !== DASH) return undefined
  const year = digitsAt(text, 0, 4)
  const month = digitsAt(text, 5, 2)
  const day = digitsAt(text, 8, 2)
  if (year < 0 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined
  return daysSinceEpoch(year, month, day) * MS_PER_DAY
}

function fractionMicros(text: string, fractionDigits: number) {
  const fraction = digitsAt(text, SECONDS_END + 1, fractionDigits)
  if (fraction < 0) return -1
  const shift = MICROS_DIGITS - fractionDigits
  return shift >= 0 ? fraction * 10 ** shift : Math.floor(fraction / 10 ** -shift)
}

const SPACE = 32
const LOWER_Z = 122
const PLUS = 43
const MINUS_SIGN = 45

export function canonicalEpochDay(text: string): number | undefined {
  if (text.length !== DATE_LENGTH) return undefined
  if (text.charCodeAt(4) !== DASH || text.charCodeAt(7) !== DASH) return undefined
  const year = digitsAt(text, 0, 4)
  const month = digitsAt(text, 5, 2)
  const day = digitsAt(text, 8, 2)
  if (year < 0 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined
  return daysSinceEpoch(year, month, day)
}

function hmOffsetMs(sign: number, hh: number, mm: number): number | undefined {
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return undefined
  return sign * (hh * 60 + mm) * 60_000
}

function signedZoneOffsetMs(
  text: string,
  start: number,
  remaining: number,
  sign: number,
): number | undefined {
  const hh = digitsAt(text, start + 1, 2)
  if (remaining === 3) return hmOffsetMs(sign, hh, 0)
  if (remaining === 5) return hmOffsetMs(sign, hh, digitsAt(text, start + 3, 2))
  if (remaining === 6 && text.charCodeAt(start + 3) === COLON) {
    return hmOffsetMs(sign, hh, digitsAt(text, start + 4, 2))
  }
  return undefined
}

function parseZoneOffsetMs(text: string, start: number): number | undefined {
  const remaining = text.length - start
  if (remaining === 0) return 0
  const first = text.charCodeAt(start)
  if (remaining === 1) return first === UPPER_Z || first === LOWER_Z ? 0 : undefined
  if (first !== PLUS && first !== MINUS_SIGN) return undefined
  return signedZoneOffsetMs(text, start, remaining, first === PLUS ? 1 : -1)
}

function fractionEnd(text: string): number {
  let end = SECONDS_END + 1
  while (end < text.length) {
    const d = text.charCodeAt(end) - ZERO
    if (d < 0 || d > 9) break
    end++
  }
  return end
}

function clockMsAt(text: string): number | undefined {
  const hour = digitsAt(text, 11, 2)
  const minute = digitsAt(text, 14, 2)
  const second = digitsAt(text, 17, 2)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return undefined
  return ((hour * 60 + minute) * 60 + second) * 1000
}

function hasIsoSeparators(text: string): boolean {
  const sep = text.charCodeAt(DATE_LENGTH)
  return (sep === UPPER_T || sep === SPACE) && text.charCodeAt(13) === COLON && text.charCodeAt(16) === COLON
}

function parseFractionAndZone(text: string): { micros: number; offsetMs: number } | undefined {
  let zoneStart = SECONDS_END
  let micros = 0
  if (zoneStart < text.length && text.charCodeAt(zoneStart) === DOT) {
    zoneStart = fractionEnd(text)
    const digits = zoneStart - SECONDS_END - 1
    if (digits < 1 || digits > MAX_FRACTION_DIGITS) return undefined
    micros = fractionMicros(text, digits)
    if (micros < 0) return undefined
  }
  const offsetMs = parseZoneOffsetMs(text, zoneStart)
  return offsetMs === undefined ? undefined : { micros, offsetMs }
}

function fastIsoMicros(text: string): bigint | undefined {
  if (text.length < SECONDS_END || !hasIsoSeparators(text)) return undefined
  const tail = parseFractionAndZone(text)
  if (!tail) return undefined
  const dateMs = canonicalDateMs(text)
  const clockMs = clockMsAt(text)
  if (dateMs === undefined || clockMs === undefined) return undefined
  return BigInt(dateMs + clockMs - tail.offsetMs) * 1000n + BigInt(tail.micros)
}

function hasCanonicalUtcSeparators(text: string): boolean {
  return (
    text.charCodeAt(DATE_LENGTH) === UPPER_T && text.charCodeAt(13) === COLON && text.charCodeAt(16) === COLON
  )
}

function canonicalUtcFractionMicros(text: string, last: number): number | undefined {
  if (last < SECONDS_END || text.charCodeAt(last) !== UPPER_Z) return undefined
  if (last === SECONDS_END) return 0
  const fractionDigits = last - SECONDS_END - 1
  if (text.charCodeAt(SECONDS_END) !== DOT || fractionDigits < 1 || fractionDigits > MAX_FRACTION_DIGITS) {
    return undefined
  }
  const micros = fractionMicros(text, fractionDigits)
  return micros < 0 ? undefined : micros
}

export function canonicalUtcMicros(text: string): bigint | undefined {
  if (text.length === DATE_LENGTH) {
    const ms = canonicalDateMs(text)
    return ms === undefined ? undefined : BigInt(ms) * 1000n
  }
  const micros = canonicalUtcFractionMicros(text, text.length - 1)
  if (micros === undefined || !hasCanonicalUtcSeparators(text)) return undefined
  const dateMs = canonicalDateMs(text)
  const clockMs = clockMsAt(text)
  if (dateMs === undefined || clockMs === undefined) return undefined
  return BigInt(dateMs + clockMs) * 1000n + BigInt(micros)
}

export function parsedTextMicros(text: string): bigint | undefined {
  const fast = fastIsoMicros(text)
  if (fast !== undefined) return fast
  if (ISO_SHAPED.test(text)) return parseIso(text)
  if (!NAMED_ZONE.test(text)) return undefined
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? BigInt(ms) * 1000n : undefined
}

function formatMicros(micros: bigint) {
  const date = new Date(floorMicrosToMs(micros))
  const year = date.getUTCFullYear()
  const sub = Number(((micros % 1_000_000n) + 1_000_000n) % 1_000_000n)
  return `${pad(year, 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${pad(sub, 6)}Z`
}
