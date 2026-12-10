import { expect, spyOn, test } from 'bun:test'
import {
  UTC,
  currentNamedRegion,
  namedRegions,
  offsetMinutesAt,
  parseDay,
  parseNamedRegion,
  parseTimezone,
  todayAt,
  type Timezone,
} from './index'

const day = (text: string) => parseDay(text)!
const zone = (name: string) => parseTimezone(name)!
const at = (iso: string) => new Date(iso)

const BERLIN = zone('Europe/Berlin')
const NEW_YORK = zone('America/New_York')
const KOLKATA = zone('Asia/Kolkata')

test('today is the UTC day a moment falls on in UTC, whatever the hour', () => {
  expect(todayAt(at('2026-11-21T00:00:00Z'), UTC).day).toBe(day('2026-11-21'))
  expect(todayAt(at('2026-11-21T23:00:00Z'), UTC).day).toBe(day('2026-11-21'))
  expect(todayAt(at('2026-11-21T23:59:59.999Z'), UTC).day).toBe(day('2026-11-21'))
})

test('in UTC, today ends at the next UTC midnight', () => {
  expect(todayAt(at('2026-11-21T23:00:00Z'), UTC).endsAt).toEqual(at('2026-11-22T00:00:00Z'))
  expect(todayAt(at('2026-12-31T00:00:00Z'), UTC).endsAt).toEqual(at('2027-01-01T00:00:00Z'))
})

test('east of UTC, today is already the next day before UTC midnight, and ends at local midnight', () => {
  const today = todayAt(at('2026-11-21T23:30:00Z'), BERLIN)
  expect(today.day).toBe(day('2026-11-22'))
  expect(today.endsAt).toEqual(at('2026-11-22T23:00:00Z'))
})

test('west of UTC, today is still the day before after UTC midnight, and ends at local midnight', () => {
  const today = todayAt(at('2026-11-22T03:00:00Z'), NEW_YORK)
  expect(today.day).toBe(day('2026-11-21'))
  expect(today.endsAt).toEqual(at('2026-11-22T05:00:00Z'))
})

test('the day the clocks go forward is 23 hours long, and the day they go back 25', () => {
  const spring = todayAt(at('2026-03-29T12:00:00Z'), BERLIN)
  expect(spring.day).toBe(day('2026-03-29'))
  expect(spring.endsAt).toEqual(at('2026-03-29T22:00:00Z'))
  expect(todayAt(at('2026-03-28T22:59:59Z'), BERLIN).day).toBe(day('2026-03-28'))
  expect(todayAt(at('2026-03-28T23:00:00Z'), BERLIN).day).toBe(day('2026-03-29'))

  const autumn = todayAt(at('2026-11-01T04:00:00Z'), NEW_YORK)
  expect(autumn.day).toBe(day('2026-11-01'))
  expect(autumn.endsAt).toEqual(at('2026-11-02T05:00:00Z'))
})

test('a half-hour timezone is cut at its own midnight', () => {
  expect(todayAt(at('2026-11-21T18:29:59Z'), KOLKATA).day).toBe(day('2026-11-21'))
  const today = todayAt(at('2026-11-21T18:30:00Z'), KOLKATA)
  expect(today.day).toBe(day('2026-11-22'))
  expect(today.endsAt).toEqual(at('2026-11-22T18:30:00Z'))
})

test('a day whose midnight the clocks skip starts at the first moment it has', () => {
  const santiago = zone('America/Santiago')
  const before = todayAt(at('2026-09-06T02:00:00Z'), santiago)
  expect(before.day).toBe(day('2026-09-05'))
  expect(before.endsAt).toEqual(at('2026-09-06T04:00:00Z'))
  expect(todayAt(before.endsAt, santiago).day).toBe(day('2026-09-06'))
})

test("a timezone's offset is how far its clock is ahead of UTC at a moment, in minutes", () => {
  expect(offsetMinutesAt(at('2026-11-21T12:00:00Z'), UTC)).toBe(0)
  expect(offsetMinutesAt(at('2026-11-21T12:00:00Z'), BERLIN)).toBe(60)
  expect(offsetMinutesAt(at('2026-11-21T12:00:00Z'), NEW_YORK)).toBe(-300)
  expect(offsetMinutesAt(at('2026-11-21T12:00:00Z'), KOLKATA)).toBe(330)
  expect(offsetMinutesAt(at('2026-11-21T12:00:00.999Z'), UTC)).toBe(0)
})

test('the offset changes the moment the clocks do, and not before', () => {
  expect(offsetMinutesAt(at('2026-03-29T00:59:59Z'), BERLIN)).toBe(60)
  expect(offsetMinutesAt(at('2026-03-29T01:00:00Z'), BERLIN)).toBe(120)
  expect(offsetMinutesAt(at('2026-11-01T05:59:59Z'), NEW_YORK)).toBe(-240)
  expect(offsetMinutesAt(at('2026-11-01T06:00:00Z'), NEW_YORK)).toBe(-300)
})

test('a timezone is a name the runtime knows, as it spells it', () => {
  const named: [string, Timezone | null][] = [
    ['UTC', UTC],
    ['Europe/Berlin', BERLIN],
    ['europe/berlin', BERLIN],
    ['Asia/Kolkata', KOLKATA],
  ]
  for (const [text, timezone] of named) expect(parseTimezone(text)).toBe(timezone)
})

test('a name the runtime does not know, an offset or anything else is no timezone', () => {
  for (const text of [
    'Mars/Base',
    '+01:00',
    '-05:00',
    '',
    ' Europe/Berlin',
    "Europe/Berlin'; drop table x; --",
  ]) {
    expect(parseTimezone(text)).toBeNull()
  }
})

test('a named region is a timezone the runtime knows by a place, or UTC', () => {
  for (const text of ['Europe/Berlin', 'America/New_York', 'Asia/Kolkata', 'UTC']) {
    expect(parseNamedRegion(text)).toBe(zone(text))
  }
})

test('a fixed offset, an abbreviation or no timezone at all is no named region', () => {
  for (const text of ['Etc/GMT+5', 'Etc/GMT-14', 'Etc/UTC', 'EST', 'GMT', '+01:00', 'Mars/Base', '']) {
    expect(parseNamedRegion(text)).toBeNull()
  }
})

test("a named region known by an old name is read as today's name, the one the named regions offer", () => {
  expect(currentNamedRegion('Asia/Calcutta')).toBe(KOLKATA)
  expect(currentNamedRegion('Europe/Kiev')).toBe(zone('Europe/Kyiv'))
  expect(currentNamedRegion('Europe/Berlin')).toBe(BERLIN)
  for (const text of ['Etc/GMT+5', 'Etc/UTC', 'EST', 'Mars/Base', '']) {
    expect(currentNamedRegion(text)).toBeNull()
  }
  expect(namedRegions()).toContain(currentNamedRegion('Asia/Calcutta')!)
})

test("on a runtime that turns today's names back to the old ones, the named regions still offer today's names", () => {
  const turnedBack: Record<string, string> = { 'Asia/Kolkata': 'Asia/Calcutta', 'Europe/Kyiv': 'Europe/Kiev' }
  class TurningNamesBack extends Intl.DateTimeFormat {
    override resolvedOptions() {
      const options = super.resolvedOptions()
      return { ...options, timeZone: turnedBack[options.timeZone] ?? options.timeZone }
    }
  }
  const resolving = spyOn(Intl, 'DateTimeFormat').mockImplementation(
    ((locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) =>
      new TurningNamesBack(locales, options)) as unknown as typeof Intl.DateTimeFormat,
  )
  const listing = spyOn(Intl, 'supportedValuesOf').mockReturnValue([
    'Asia/Calcutta',
    'Europe/Kyiv',
    'Europe/Berlin',
  ])
  try {
    expect(namedRegions()).toEqual([UTC, 'Asia/Kolkata', 'Europe/Kyiv', 'Europe/Berlin'] as Timezone[])
    expect(currentNamedRegion('Asia/Kolkata')).toBe('Asia/Kolkata' as Timezone)
    expect(currentNamedRegion('Europe/Kiev')).toBe('Europe/Kyiv' as Timezone)
  } finally {
    resolving.mockRestore()
    listing.mockRestore()
  }
})

test('the named regions offered are UTC and places, never a fixed offset', () => {
  const offered = namedRegions()
  expect(offered).toContain(UTC)
  expect(offered).toContain(BERLIN)
  expect(offered).toContain(KOLKATA)
  expect(offered).not.toContain(zone('Asia/Calcutta'))
  expect(offered.filter((timezone) => parseNamedRegion(timezone) !== timezone)).toEqual([])
})
