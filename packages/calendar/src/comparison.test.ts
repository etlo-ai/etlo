import { describe, expect, test } from 'bun:test'
import {
  comparisonPeriod,
  fullComparisonPeriod,
  fullPeriodSpan,
  isRunningCalendarPreset,
  MONDAY,
  parseDay,
  parsePeriod,
  RUNNING_CALENDAR_PRESETS,
  type ComparisonKind,
} from './index'

const THURSDAY = parseDay('2026-10-22')!

function compared(kind: ComparisonKind, value: string, today = THURSDAY) {
  const parsed = parsePeriod(value)
  if (parsed.kind === 'problem') throw new Error(parsed.problem)
  const period = comparisonPeriod(kind, parsed, today, MONDAY)
  return period.kind === 'span' ? `${period.first}..${period.last}` : period.kind
}
const previous = (value: string, today = THURSDAY) => compared('previous', value, today)
const yearAgo = (value: string) => compared('year_ago', value)

describe('the previous period', () => {
  test('is the span of equal length before a rolling or fixed period', () => {
    expect(previous('last_30_days')).toBe('2026-08-24..2026-09-22')
    expect(previous('2026-01-01..2026-03-31')).toBe('2025-10-03..2025-12-31')
  })

  test('is the previous calendar span of a calendar preset, cut to date while it runs', () => {
    expect(previous('last_month')).toBe('2026-08-01..2026-08-31')
    expect(previous('last_quarter')).toBe('2026-04-01..2026-06-30')
    expect(previous('this_month')).toBe('2026-09-01..2026-09-22')
    expect(previous('this_quarter')).toBe('2026-07-01..2026-07-22')
    expect(previous('year_to_date')).toBe('2025-01-01..2025-10-22')
    expect(previous('this_week')).toBe('2026-10-12..2026-10-15')
    expect(previous('last_week')).toBe('2026-10-05..2026-10-11')
    expect(previous('last_12_months')).toBe('2024-11-01..2025-10-22')
    expect(previous('last_year')).toBe('2024-01-01..2024-12-31')
  })

  test('of this month cut at the 30th is the whole of February, which has no 30th', () => {
    expect(previous('this_month', parseDay('2026-03-30')!)).toBe('2026-02-01..2026-02-28')
  })
})

describe('the period a year ago', () => {
  test('is the same dates a year earlier, cut the same way', () => {
    expect(yearAgo('last_30_days')).toBe('2025-09-23..2025-10-22')
    expect(yearAgo('this_month')).toBe('2025-10-01..2025-10-22')
    expect(yearAgo('last_month')).toBe('2025-09-01..2025-09-30')
    expect(yearAgo('this_week')).toBe('2025-10-19..2025-10-22')
    expect(yearAgo('2026-01-01..2026-03-31')).toBe('2025-01-01..2025-03-31')
  })
})

describe('a period without a first or last day', () => {
  test('has no comparison period', () => {
    for (const value of ['all_time', '2026-01-01..', '..2026-03-31']) {
      expect(previous(value)).toBe('none')
      expect(yearAgo(value)).toBe('none')
    }
  })
})

describe('full unclipped spans for running calendar presets', () => {
  function fullCompared(kind: ComparisonKind, value: string, today = THURSDAY) {
    const parsed = parsePeriod(value)
    if (parsed.kind === 'problem') throw new Error(parsed.problem)
    const period = fullComparisonPeriod(kind, parsed, today, MONDAY)
    return period.kind === 'span' ? `${period.first}..${period.last}` : period.kind
  }

  function fullSpan(value: string, today = THURSDAY) {
    const parsed = parsePeriod(value)
    if (parsed.kind === 'problem') throw new Error(parsed.problem)
    const period = fullPeriodSpan(parsed, today, MONDAY)
    return period.kind === 'span' ? `${period.first}..${period.last}` : period.kind
  }

  test('identifies the four running calendar presets', () => {
    expect([...RUNNING_CALENDAR_PRESETS]).toEqual(['this_week', 'this_month', 'this_quarter', 'year_to_date'])
    expect(isRunningCalendarPreset('this_month')).toBe(true)
    expect(isRunningCalendarPreset('year_to_date')).toBe(true)
    expect(isRunningCalendarPreset('last_30_days')).toBe(false)
    expect(isRunningCalendarPreset('last_12_months')).toBe(false)
  })

  test('extends year_to_date to Dec 31 and returns full unclipped prior spans for all running presets', () => {
    expect(fullSpan('this_week')).toBe('2026-10-19..2026-10-25')
    expect(fullSpan('this_month')).toBe('2026-10-01..2026-10-31')
    expect(fullSpan('this_quarter')).toBe('2026-10-01..2026-12-31')
    expect(fullSpan('year_to_date')).toBe('2026-01-01..2026-12-31')

    expect(fullCompared('previous', 'this_week')).toBe('2026-10-12..2026-10-18')
    expect(fullCompared('year_ago', 'this_week')).toBe('2025-10-19..2025-10-25')
    expect(fullCompared('previous', 'this_month')).toBe('2026-09-01..2026-09-30')
    expect(fullCompared('year_ago', 'this_month')).toBe('2025-10-01..2025-10-31')
    expect(fullCompared('previous', 'this_quarter')).toBe('2026-07-01..2026-09-30')
    expect(fullCompared('year_ago', 'this_quarter')).toBe('2025-10-01..2025-12-31')
    expect(fullCompared('previous', 'year_to_date')).toBe('2025-01-01..2025-12-31')
    expect(fullCompared('year_ago', 'year_to_date')).toBe('2025-01-01..2025-12-31')
  })

  test('handles unequal calendar months and leap years in full prior spans', () => {
    expect(fullCompared('previous', 'this_month', parseDay('2026-03-10')!)).toBe('2026-02-01..2026-02-28')
    expect(fullCompared('previous', 'this_month', parseDay('2024-03-10')!)).toBe('2024-02-01..2024-02-29')
    expect(fullCompared('previous', 'this_month', parseDay('2026-11-15')!)).toBe('2026-10-01..2026-10-31')
    expect(fullCompared('year_ago', 'this_month', parseDay('2024-02-15')!)).toBe('2023-02-01..2023-02-28')
  })

  test('falls back to comparisonPeriod for non-running presets and unbounded periods', () => {
    expect(fullCompared('previous', 'last_30_days')).toBe(previous('last_30_days'))
    expect(fullCompared('previous', 'last_month')).toBe(previous('last_month'))
    expect(fullCompared('previous', 'all_time')).toBe('none')
    expect(fullCompared('previous', '2026-01-01..')).toBe('none')
  })
})
