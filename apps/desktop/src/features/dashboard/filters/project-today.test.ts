import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { UTC, parseTimezone } from '@etlo/calendar'
import { daysNote, hearProjectMidnight, projectToday } from '~/features/dashboard/filters/project-today'

const HOUR = 3_600_000
const NEW_YORK = parseTimezone('America/New_York')!
const KOLKATA = parseTimezone('Asia/Kolkata')!
const UTC_MIDNIGHT = Date.parse('2026-11-22T00:00:00Z')
const NEW_YORK_MIDNIGHT = Date.parse('2026-11-22T05:00:00Z')

beforeEach(() => {
  jest.useFakeTimers({ now: UTC_MIDNIGHT - HOUR })
})
afterEach(() => {
  jest.useRealTimers()
})

test("today is the project's day, which west of UTC is still yesterday after UTC midnight", () => {
  jest.setSystemTime(UTC_MIDNIGHT + HOUR)
  expect(String(projectToday(UTC))).toBe('2026-11-22')
  expect(String(projectToday(NEW_YORK))).toBe('2026-11-21')
})

test("a listener hears the project's midnight pass, not UTC's, and today is the new day when it does", () => {
  const days: string[] = []
  const stop = hearProjectMidnight(NEW_YORK, () => days.push(projectToday(NEW_YORK)))

  jest.advanceTimersByTime(NEW_YORK_MIDNIGHT - Date.now() - 1)
  expect(days).toEqual([])

  jest.advanceTimersByTime(5_000)
  expect(days).toEqual(['2026-11-22'])
  stop()
})

test('a listener hears every midnight of the project, half-hour timezones included', () => {
  jest.setSystemTime(Date.parse('2026-11-21T18:00:00Z'))
  const days: string[] = []
  const stop = hearProjectMidnight(KOLKATA, () => days.push(projectToday(KOLKATA)))
  jest.advanceTimersByTime(HOUR)
  expect(days).toEqual(['2026-11-22'])
  jest.advanceTimersByTime(24 * HOUR)
  expect(days).toEqual(['2026-11-22', '2026-11-23'])
  stop()
})

test('a timer that fires before midnight finds the old day and waits out the rest', () => {
  const days: string[] = []
  const stop = hearProjectMidnight(UTC, () => days.push(projectToday(UTC)))
  jest.setSystemTime(UTC_MIDNIGHT - HOUR - 60_000)

  jest.advanceTimersByTime(HOUR + 5_000)
  expect(days).toEqual(['2026-11-21'])

  jest.advanceTimersByTime(60_000)
  expect(days).toEqual(['2026-11-21', '2026-11-22'])
  stop()
})

test('a listener that left hears nothing and leaves no timer', () => {
  let heard = 0
  const stop = hearProjectMidnight(NEW_YORK, () => heard++)
  stop()
  expect(jest.getTimerCount()).toBe(0)
  jest.advanceTimersByTime(8 * HOUR)
  expect(heard).toBe(0)
})

const BERLIN = parseTimezone('Europe/Berlin')!
const LAGOS = parseTimezone('Africa/Lagos')!
const TOKYO = parseTimezone('Asia/Tokyo')!
const BERLIN_SPRING_FORWARD = Date.parse('2026-03-29T01:00:00Z')

test("a viewer whose clock is at another offset from the project's is told whose days these are", () => {
  const moment = new Date('2026-11-21T12:00:00Z')
  expect(daysNote(moment, BERLIN, TOKYO)).toBe(
    "Days start at midnight in Berlin, the project's timezone, not yours",
  )
  expect(daysNote(moment, NEW_YORK, UTC)).toBe(
    "Days start at midnight in New York, the project's timezone, not yours",
  )
  expect(daysNote(moment, UTC, NEW_YORK)).toBe(
    "Days start at midnight in UTC, the project's timezone, not yours",
  )
})

test('a viewer on the same clock sees no note, whether the region is the same or another', () => {
  const moment = new Date('2026-11-21T12:00:00Z')
  expect(daysNote(moment, BERLIN, BERLIN)).toBeNull()
  expect(daysNote(moment, BERLIN, LAGOS)).toBeNull()
})

test('the note follows the offsets at this moment, across a change of clocks only the project makes', () => {
  expect(daysNote(new Date(BERLIN_SPRING_FORWARD - 1_000), BERLIN, LAGOS)).toBeNull()
  expect(daysNote(new Date(BERLIN_SPRING_FORWARD), BERLIN, LAGOS)).toContain('in Berlin')
})

test("the note follows the offsets at this moment, across a change of clocks only the viewer's region makes", () => {
  expect(daysNote(new Date(BERLIN_SPRING_FORWARD - 1_000), LAGOS, BERLIN)).toBeNull()
  expect(daysNote(new Date(BERLIN_SPRING_FORWARD), LAGOS, BERLIN)).toContain('in Lagos')
})
