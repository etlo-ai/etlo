import { describe, expect, test } from 'bun:test'
import { fixedPeriod, MONDAY, parseDay, parsePeriod, periodDays, stepSpan, type StepDirection } from './index'

const TODAY = parseDay('2026-11-02')!

function step(value: string, direction: StepDirection) {
  const parsed = parsePeriod(value)
  if (parsed.kind === 'problem') throw new Error(parsed.problem)
  const days = periodDays(parsed, TODAY, MONDAY)
  if (days.kind !== 'span') throw new Error(`${value} is not a span of days`)
  return fixedPeriod(stepSpan(days, direction))
}
const back = (value: string) => step(value, 'back')
const forward = (value: string) => step(value, 'forward')

describe('stepping calendar presets', () => {
  test('this month moves by a whole month', () => {
    expect(back('this_month')).toBe('2026-10-01..2026-10-31')
    expect(forward('this_month')).toBe('2026-12-01..2026-12-31')
  })

  test('weeks, quarters and years move by their own span', () => {
    expect(back('this_week')).toBe('2026-10-26..2026-11-01')
    expect(back('last_week')).toBe('2026-10-19..2026-10-25')
    expect(back('this_quarter')).toBe('2026-07-01..2026-09-30')
    expect(back('last_quarter')).toBe('2026-04-01..2026-06-30')
    expect(back('last_year')).toBe('2024-01-01..2024-12-31')
    expect(back('last_12_months')).toBe('2024-12-01..2025-11-30')
    expect(forward('last_month')).toBe('2026-11-01..2026-11-30')
  })
})

describe('stepping rolling presets', () => {
  test('last 30 days moves to the 30 days before the span', () => {
    expect(back('last_30_days')).toBe('2026-09-04..2026-10-03')
    expect(forward('last_30_days')).toBe('2026-11-03..2026-12-02')
  })

  test('year to date moves by the days elapsed so far', () => {
    expect(back('year_to_date')).toBe('2025-03-01..2025-12-31')
  })
})

describe('stepping fixed ranges', () => {
  test('whole calendar months move by months, so February keeps its length', () => {
    expect(back('2026-10-01..2026-10-31')).toBe('2026-09-01..2026-09-30')
    expect(back('2026-03-01..2026-03-31')).toBe('2026-02-01..2026-02-28')
    expect(forward('2026-02-01..2026-02-28')).toBe('2026-03-01..2026-03-31')
    expect(back('2026-01-01..2026-12-31')).toBe('2025-01-01..2025-12-31')
  })

  test('other ranges move by their number of days', () => {
    expect(back('2026-10-10..2026-10-19')).toBe('2026-09-30..2026-10-09')
    expect(forward('2026-10-10..2026-10-19')).toBe('2026-10-20..2026-10-29')
    expect(back('2026-10-05..2026-10-05')).toBe('2026-10-04..2026-10-04')
  })

  test('three steps back and three forward return to the start', () => {
    let value = 'this_month'
    for (let i = 0; i < 3; i++) value = back(value)
    expect(value).toBe('2026-08-01..2026-08-31')
    for (let i = 0; i < 3; i++) value = forward(value)
    expect(value).toBe('2026-11-01..2026-11-30')
  })
})
