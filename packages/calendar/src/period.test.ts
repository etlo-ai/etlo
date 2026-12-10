import { describe, expect, test } from 'bun:test'
import { MONDAY, parseDay, parsePeriod, periodDays, type Period } from './index'

const day = (text: string) => parseDay(text)!
const THURSDAY = day('2026-10-22')

function daysOf(value: string, today = THURSDAY): Period {
  const parsed = parsePeriod(value)
  if (parsed.kind === 'problem') throw new Error(parsed.problem)
  return periodDays(parsed, today, MONDAY)
}

const span = (first: string, last: string): Period => ({ kind: 'span', first: day(first), last: day(last) })

describe('a preset', () => {
  test('rolling presets end today and start the days before', () => {
    expect(daysOf('last_7_days')).toEqual(span('2026-10-16', '2026-10-22'))
    expect(daysOf('last_30_days')).toEqual(span('2026-09-23', '2026-10-22'))
    expect(daysOf('last_90_days')).toEqual(span('2026-07-25', '2026-10-22'))
    expect(daysOf('year_to_date')).toEqual(span('2026-01-01', '2026-10-22'))
  })

  test('months and quarters are whole calendar spans, across a year end', () => {
    expect(daysOf('this_month')).toEqual(span('2026-10-01', '2026-10-31'))
    expect(daysOf('last_month')).toEqual(span('2026-09-01', '2026-09-30'))
    expect(daysOf('this_quarter')).toEqual(span('2026-10-01', '2026-12-31'))
    expect(daysOf('last_quarter')).toEqual(span('2026-07-01', '2026-09-30'))
    expect(daysOf('last_month', day('2026-01-15'))).toEqual(span('2025-12-01', '2025-12-31'))
    expect(daysOf('last_quarter', day('2026-02-01'))).toEqual(span('2025-10-01', '2025-12-31'))
  })

  test('weeks run from the week start to the day before the next one', () => {
    expect(daysOf('this_week')).toEqual(span('2026-10-19', '2026-10-25'))
    expect(daysOf('last_week')).toEqual(span('2026-10-12', '2026-10-18'))
    expect(daysOf('this_week', day('2026-10-19'))).toEqual(span('2026-10-19', '2026-10-25'))
    expect(daysOf('last_week', day('2026-10-19'))).toEqual(span('2026-10-12', '2026-10-18'))
    expect(daysOf('this_week', day('2026-10-25'))).toEqual(span('2026-10-19', '2026-10-25'))
    expect(daysOf('this_week', day('2026-01-01'))).toEqual(span('2025-12-29', '2026-01-04'))
    expect(daysOf('last_week', day('2026-01-01'))).toEqual(span('2025-12-22', '2025-12-28'))
  })

  test('last 12 months and last year are whole calendar spans', () => {
    expect(daysOf('last_12_months')).toEqual(span('2025-11-01', '2026-10-31'))
    expect(daysOf('last_year')).toEqual(span('2025-01-01', '2025-12-31'))
    expect(daysOf('last_12_months', day('2026-01-01'))).toEqual(span('2025-02-01', '2026-01-31'))
    expect(daysOf('last_year', day('2026-01-01'))).toEqual(span('2025-01-01', '2025-12-31'))
  })

  test('all time holds every day', () => {
    expect(daysOf('all_time')).toEqual({ kind: 'all-time' })
  })
})

describe('fixed dates', () => {
  test('hold their first and last day, today or not', () => {
    expect(daysOf('2026-01-01..2026-03-31')).toEqual(span('2026-01-01', '2026-03-31'))
    expect(daysOf('2026-10-05..2026-10-05')).toEqual(span('2026-10-05', '2026-10-05'))
  })

  test('may leave out either end, or both', () => {
    expect(daysOf('2026-01-01..')).toEqual({ kind: 'since', first: day('2026-01-01') })
    expect(daysOf('..2026-03-31')).toEqual({ kind: 'until', last: day('2026-03-31') })
    expect(daysOf('..')).toEqual({ kind: 'all-time' })
  })
})

describe('a value that is no period', () => {
  test('names the presets and the shape of fixed dates', () => {
    for (const value of ['soon', 'last_365_days', 'toString', '2026-02-30..2026-03-01', '2026-1-1..']) {
      expect(parsePeriod(value)).toEqual({
        kind: 'problem',
        problem: `"${value}" isn't a date preset (last_7_days, last_30_days, last_90_days, this_week, last_week, this_month, last_month, this_quarter, last_quarter, year_to_date, last_12_months, last_year, all_time) or a range like 2026-01-01..2026-03-31`,
      })
    }
  })

  test('says when fixed dates end before they start', () => {
    expect(parsePeriod('2026-03-01..2026-01-01')).toEqual({
      kind: 'problem',
      problem: 'Date range "2026-03-01..2026-01-01" ends before it starts',
    })
  })
})
