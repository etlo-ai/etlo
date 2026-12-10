import type { Day } from './day'

declare const TIMEZONE: unique symbol

export type Timezone = string & { readonly [TIMEZONE]: true }

export const UTC = 'UTC' as Timezone

const NAME = /^[A-Za-z][A-Za-z0-9_+/-]*$/

const clockFormats = new Map<Timezone, Intl.DateTimeFormat>()

function clockFormat(timezone: Timezone) {
  const known = clockFormats.get(timezone)
  if (known) return known
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  })
  clockFormats.set(timezone, format)
  return format
}

const SECOND_MS = 1_000
const MINUTE_MS = 60_000

interface ClockParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

function clockPartsAt(moment: Date | number, timezone: Timezone): ClockParts {
  const parts = clockFormat(timezone).formatToParts(moment)
  let year = 0
  let month = 0
  let day = 0
  let hour = 0
  let minute = 0
  let second = 0
  for (const part of parts) {
    const { type, value } = part
    if (type === 'year') year = Number(value)
    else if (type === 'month') month = Number(value)
    else if (type === 'day') day = Number(value)
    else if (type === 'hour') hour = Number(value)
    else if (type === 'minute') minute = Number(value)
    else if (type === 'second') second = Number(value)
  }
  return { year, month, day, hour, minute, second }
}

export function offsetMinutesAt(moment: Date, timezone: Timezone): number {
  if (timezone === UTC) return 0
  const { year, month, day, hour, minute, second } = clockPartsAt(moment, timezone)
  const clockAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second)
  const wholeSecondMs = Math.floor(moment.getTime() / SECOND_MS) * SECOND_MS
  return (clockAsUtcMs - wholeSecondMs) / MINUTE_MS
}

const parsedTimezones = new Map<string, Timezone | null>()
const MAX_PARSED_TIMEZONES = 1024
let cachedDateTimeFormat: typeof Intl.DateTimeFormat | null = null

export function parseTimezone(text: string): Timezone | null {
  if (cachedDateTimeFormat !== Intl.DateTimeFormat) {
    parsedTimezones.clear()
    cachedDateTimeFormat = Intl.DateTimeFormat
  }
  const cached = parsedTimezones.get(text)
  if (cached !== undefined) return cached
  let result: Timezone | null = null
  if (NAME.test(text)) {
    try {
      const resolved = new Intl.DateTimeFormat('en-US', { timeZone: text }).resolvedOptions().timeZone
      result = NAME.test(resolved) ? (resolved as Timezone) : null
    } catch {
      result = null
    }
  }
  if (parsedTimezones.size >= MAX_PARSED_TIMEZONES) {
    const oldest = parsedTimezones.keys().next().value
    if (oldest !== undefined) parsedTimezones.delete(oldest)
  }
  parsedTimezones.set(text, result)
  return result
}

const PLACE = /^[A-Za-z]+\/[A-Za-z]/

const FIXED_OFFSET = /^Etc\//

const isNamedRegion = (timezone: Timezone) =>
  timezone === UTC || (PLACE.test(timezone) && !FIXED_OFFSET.test(timezone))

export function parseNamedRegion(text: string): Timezone | null {
  const timezone = parseTimezone(text)
  return timezone !== null && isNamedRegion(timezone) ? timezone : null
}

const RENAMED_BY_IANA: Record<string, string> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
}

function currentName(name: string) {
  const timezone = parseTimezone(name)
  const renamed = timezone === null ? undefined : RENAMED_BY_IANA[timezone]
  return renamed !== undefined && parseTimezone(renamed) !== null ? (renamed as Timezone) : timezone
}

export function currentNamedRegion(text: string): Timezone | null {
  const timezone = currentName(text)
  return timezone !== null && isNamedRegion(timezone) ? timezone : null
}

let cachedNamedRegions: Timezone[] | null = null
let cachedSupportedValuesOf: typeof Intl.supportedValuesOf | null = null
let cachedRegionsDateTimeFormat: typeof Intl.DateTimeFormat | null = null

export function namedRegions(): Timezone[] {
  if (
    cachedNamedRegions === null ||
    cachedSupportedValuesOf !== Intl.supportedValuesOf ||
    cachedRegionsDateTimeFormat !== Intl.DateTimeFormat
  ) {
    const known = Intl.supportedValuesOf('timeZone').map(currentName)
    const regions = known.filter(
      (timezone): timezone is Timezone => timezone !== null && isNamedRegion(timezone),
    )
    cachedNamedRegions = [...new Set([UTC, ...regions])]
    cachedSupportedValuesOf = Intl.supportedValuesOf
    cachedRegionsDateTimeFormat = Intl.DateTimeFormat
  }
  return [...cachedNamedRegions]
}

const twoDigits = (value: number) => String(value).padStart(2, '0')

export function localDayAt(ms: number, timezone: Timezone): Day {
  if (timezone === UTC) {
    const d = new Date(ms)
    return `${d.getUTCFullYear()}-${twoDigits(d.getUTCMonth() + 1)}-${twoDigits(d.getUTCDate())}` as Day
  }
  const { year, month, day } = clockPartsAt(ms, timezone)
  return `${year}-${twoDigits(month)}-${twoDigits(day)}` as Day
}
