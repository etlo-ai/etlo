import { describe, expect, test } from 'bun:test'
import {
  autoGrain,
  bucketDay,
  bucketSpan,
  bucketStarts,
  fixedPeriod,
  GRAINS,
  isOpenBucket,
  MONDAY,
  parseDay,
  parsePeriod,
  stepBucket,
  type Grain,
} from './index'

const day = (text: string) => parseDay(text)!

describe('the grains', () => {
  test('run from day to year, finest first', () => {
    expect(GRAINS).toEqual(['day', 'week', 'month', 'quarter', 'year'])
  })
})

describe("a bucket's days", () => {
  test('a bucket starts where DuckDB truncates it: the day, the Monday, the first of the month, quarter or year', () => {
    const thursday = day('2026-10-22')
    const start = (grain: Grain, of = thursday): string => bucketSpan(of, grain, MONDAY).first
    expect(start('day')).toBe('2026-10-22')
    expect(start('week')).toBe('2026-10-19')
    expect(start('month')).toBe('2026-10-01')
    expect(start('quarter')).toBe('2026-10-01')
    expect(start('year')).toBe('2026-01-01')
    expect(start('week', day('2026-10-19'))).toBe('2026-10-19')
    expect(start('quarter', day('2026-09-30'))).toBe('2026-07-01')
  })

  const range = (value: unknown, grain: Grain) => {
    const start = bucketDay(value)
    return start === null ? null : fixedPeriod(bucketSpan(start, grain, MONDAY))
  }

  test('a month, a quarter and a year run to their last day', () => {
    expect(range('2026-03-01 00:00:00', 'month')).toBe('2026-03-01..2026-03-31')
    expect(range('2024-02-01 00:00:00', 'month')).toBe('2024-02-01..2024-02-29')
    expect(range('2026-04-01 00:00:00', 'quarter')).toBe('2026-04-01..2026-06-30')
    expect(range('2026-10-01', 'quarter')).toBe('2026-10-01..2026-12-31')
    expect(range('2026-01-01T00:00:00.000Z', 'year')).toBe('2026-01-01..2026-12-31')
  })

  test('a week runs Monday to Sunday and a day is itself', () => {
    expect(range('2026-03-16 00:00:00', 'week')).toBe('2026-03-16..2026-03-22')
    expect(range('2026-12-28', 'week')).toBe('2026-12-28..2027-01-03')
    expect(range('2026-03-16', 'day')).toBe('2026-03-16..2026-03-16')
  })

  test('a value inside a bucket gives the whole bucket', () => {
    expect(range('2026-03-18', 'week')).toBe('2026-03-16..2026-03-22')
    expect(range('2026-03-18', 'month')).toBe('2026-03-01..2026-03-31')
    expect(range('2026-05-18', 'quarter')).toBe('2026-04-01..2026-06-30')
  })

  test('a value that is no date has no bucket', () => {
    expect(bucketDay('Q1')).toBeNull()
    expect(bucketDay(null)).toBeNull()
    expect(bucketDay(42)).toBeNull()
  })
})

describe('the open bucket', () => {
  const today = day('2026-11-05')
  const open = (values: unknown[], grain: Grain) => values.map((value) => isOpenBucket(value, grain, today))

  test('the bucket that contains today is the open one, at each grain', () => {
    expect(open(['2026-09', '2026-10', '2026-11'], 'month')).toEqual([false, false, true])
    expect(open(['2026-10-26', '2026-11-02'], 'week')).toEqual([false, true])
    expect(open(['2026-11-04', '2026-11-05'], 'day')).toEqual([false, true])
    expect(open(['2026-07-01', '2026-10-01'], 'quarter')).toEqual([false, true])
    expect(open(['2025-01-01', '2026-01-01'], 'year')).toEqual([false, true])
    expect(open(['2026-10-01 00:00:00', '2026-11-01 00:00:00'], 'month')).toEqual([false, true])
  })

  test('a bucket that ended before today is not open', () => {
    expect(open(['2026-08', '2026-09', '2026-10'], 'month')).toEqual([false, false, false])
    expect(open(['2026-10-19', '2026-10-26'], 'week')).toEqual([false, false])
  })

  test('a value that is no date is not open', () => {
    expect(open(['Ada', null, 42], 'month')).toEqual([false, false, false])
  })
})

describe('the auto grain', () => {
  const NOW = day('2026-10-22')
  const auto = (value: string, today = NOW) => {
    const parsed = parsePeriod(value)
    if (parsed.kind === 'problem') throw new Error(parsed.problem)
    return autoGrain(parsed, today, MONDAY)
  }

  test('resolves from the length of the period at each threshold', () => {
    expect(auto('2026-01-01..2026-01-31')).toBe('day')
    expect(auto('2026-01-01..2026-02-01')).toBe('week')
    expect(auto('2026-01-01..2026-07-01')).toBe('week')
    expect(auto('2026-01-01..2026-07-02')).toBe('month')
    expect(auto('2024-01-01..2026-12-31')).toBe('month')
    expect(auto('2024-01-01..2027-01-01')).toBe('quarter')
  })

  test('presets resolve by their days from today', () => {
    expect(auto('last_7_days')).toBe('day')
    expect(auto('this_month')).toBe('day')
    expect(auto('last_30_days')).toBe('day')
    expect(auto('last_90_days')).toBe('week')
    expect(auto('last_quarter')).toBe('week')
    expect(auto('last_12_months')).toBe('month')
    expect(auto('last_year')).toBe('month')
    expect(auto('year_to_date')).toBe('month')
    expect(auto('year_to_date', day('2026-02-10'))).toBe('week')
  })

  test('all time and open-ended ranges are yearly', () => {
    expect(auto('all_time')).toBe('year')
    expect(auto('2026-01-01..')).toBe('year')
    expect(auto('..2026-03-31')).toBe('year')
  })
})

describe('stepping a day by grain buckets', () => {
  test('steps backwards and forwards across all grains including month, year and leap boundaries', () => {
    expect(stepBucket(day('2026-03-01'), 'day', -6)).toBe(day('2026-02-23'))
    expect(stepBucket(day('2024-03-01'), 'day', -1)).toBe(day('2024-02-29'))
    expect(stepBucket(day('2026-03-16'), 'week', -3)).toBe(day('2026-02-23'))
    expect(stepBucket(day('2026-01-01'), 'month', -2)).toBe(day('2025-11-01'))
    expect(stepBucket(day('2026-03-31'), 'month', -1)).toBe(day('2026-02-28'))
    expect(stepBucket(day('2024-03-31'), 'month', -1)).toBe(day('2024-02-29'))
    expect(stepBucket(day('2026-04-01'), 'quarter', -3)).toBe(day('2025-07-01'))
    expect(stepBucket(day('2026-01-01'), 'year', -2)).toBe(day('2024-01-01'))
    expect(stepBucket(day('2026-03-01'), 'day', 0)).toBe(day('2026-03-01'))
    expect(stepBucket(day('2026-01-31'), 'month', 1)).toBe(day('2026-02-28'))
  })
})

describe('enumerating calendar bucket starts', () => {
  const span = (first: string, last: string) => ({
    kind: 'span' as const,
    first: day(first),
    last: day(last),
  })

  test('enumerates daily buckets across month, leap-year and DST-transition calendar spans', () => {
    expect(bucketStarts(span('2026-02-27', '2026-03-02'), 'day', MONDAY)).toEqual([
      day('2026-02-27'),
      day('2026-02-28'),
      day('2026-03-01'),
      day('2026-03-02'),
    ])
    expect(bucketStarts(span('2024-02-28', '2024-03-01'), 'day', MONDAY)).toEqual([
      day('2024-02-28'),
      day('2024-02-29'),
      day('2024-03-01'),
    ])
    expect(bucketStarts(span('2026-03-07', '2026-03-10'), 'day', MONDAY)).toEqual([
      day('2026-03-07'),
      day('2026-03-08'),
      day('2026-03-09'),
      day('2026-03-10'),
    ])
  })

  test('enumerates weekly, monthly, quarterly and yearly bucket starts respecting weekStart', () => {
    expect(bucketStarts(span('2026-12-29', '2027-01-06'), 'week', MONDAY)).toEqual([
      day('2026-12-28'),
      day('2027-01-04'),
    ])
    expect(bucketStarts(span('2026-12-29', '2027-01-06'), 'week', 0)).toEqual([
      day('2026-12-27'),
      day('2027-01-03'),
    ])
    expect(bucketStarts(span('2026-11-15', '2027-02-05'), 'month', MONDAY)).toEqual([
      day('2026-11-01'),
      day('2026-12-01'),
      day('2027-01-01'),
      day('2027-02-01'),
    ])
    expect(bucketStarts(span('2025-10-15', '2026-04-10'), 'quarter', MONDAY)).toEqual([
      day('2025-10-01'),
      day('2026-01-01'),
      day('2026-04-01'),
    ])
    expect(bucketStarts(span('2024-06-01', '2026-02-01'), 'year', MONDAY)).toEqual([
      day('2024-01-01'),
      day('2025-01-01'),
      day('2026-01-01'),
    ])
  })

  test('returns empty when first is after last', () => {
    expect(bucketStarts(span('2026-03-05', '2026-03-01'), 'day', MONDAY)).toEqual([])
  })

  test('terminates cleanly at year 9999 without RangeError across all grains and refuses spans exceeding the bucket cap', () => {
    expect(bucketStarts(span('9999-12-30', '9999-12-31'), 'day', MONDAY)).toEqual([
      day('9999-12-30'),
      day('9999-12-31'),
    ])
    expect(bucketStarts(span('9999-12-20', '9999-12-30'), 'week', MONDAY)).toEqual([
      day('9999-12-20'),
      day('9999-12-27'),
    ])
    expect(bucketStarts(span('9999-11-01', '9999-12-30'), 'month', MONDAY)).toEqual([
      day('9999-11-01'),
      day('9999-12-01'),
    ])
    expect(bucketStarts(span('9999-07-01', '9999-12-30'), 'quarter', MONDAY)).toEqual([
      day('9999-07-01'),
      day('9999-10-01'),
    ])
    expect(bucketStarts(span('9998-01-01', '9999-12-30'), 'year', MONDAY)).toEqual([
      day('9998-01-01'),
      day('9999-01-01'),
    ])
    expect(() => bucketStarts(span('0001-01-01', '9998-12-31'), 'day', MONDAY)).toThrow(/5,000 buckets/)
    expect(() => bucketStarts(span('2026-01-01', '9999-12-30'), 'year', MONDAY)).toThrow(/5,000 buckets/)
    expect(stepBucket(day('1900-01-03'), 'day', -6)).toBe(day('1899-12-28'))
  })
})
