import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { dayOfParts, daysFrom, partsOf } from './day.ts'
import {
  addDays,
  autoGrain,
  bucketCount,
  bucketDay,
  bucketSpan,
  bucketStarts,
  comparisonPeriod,
  fullComparisonPeriod,
  GRAINS,
  isOpenBucket,
  MONDAY,
  offsetMinutesAt,
  parseDay,
  parseTimezone,
  periodDays,
  stepBucket,
  SUNDAY,
  todayAt,
  type ComparisonKind,
  type DatePreset,
  type Day,
  type Grain,
  type PeriodValue,
  type Span,
  type Timezone,
  type Weekday,
} from './index.ts'
import { spanOf } from './span.ts'
import { localDayAt } from './timezone.ts'

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function daysInMonth(year: number, month1: number): number {
  if (month1 === 2) return isLeapYear(year) ? 29 : 28
  if (month1 === 4 || month1 === 6 || month1 === 9 || month1 === 11) return 30
  return 31
}

function formatIsoDay(year: number, month1: number, date: number): Day {
  return `${String(year).padStart(4, '0')}-${String(month1).padStart(2, '0')}-${String(date).padStart(2, '0')}` as Day
}

function arbDayInYears(minYear: number, maxYear: number): fc.Arbitrary<Day> {
  return fc
    .tuple(
      fc.integer({ min: minYear, max: maxYear }),
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 31 }),
    )
    .map(([y, m, d]) => formatIsoDay(y, m, Math.min(d, daysInMonth(y, m))))
}

const TRICKY_DAYS: Day[] = [
  '1900-02-28',
  '1900-03-01',
  '2000-02-28',
  '2000-02-29',
  '2000-03-01',
  '2024-01-31',
  '2024-02-28',
  '2024-02-29',
  '2024-03-01',
  '2024-12-31',
  '2025-01-01',
  '2026-03-31',
  '2100-02-28',
] as Day[]

const arbModernDay = fc.oneof(fc.constantFrom(...TRICKY_DAYS), arbDayInYears(1900, 2100))

const ALL_PRESETS: DatePreset[] = [
  'last_7_days',
  'last_30_days',
  'last_90_days',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'this_quarter',
  'last_quarter',
  'year_to_date',
  'last_12_months',
  'last_year',
  'all_time',
]

const arbPreset = fc.constantFrom<DatePreset>(...ALL_PRESETS)
const arbWeekStart = fc.constantFrom<Weekday>(MONDAY, SUNDAY)
const arbGrain = fc.constantFrom<Grain>(...GRAINS)
const arbCompKind = fc.constantFrom<ComparisonKind>('previous', 'year_ago')

function arbOrderedSpan(dayArb: fc.Arbitrary<Day>): fc.Arbitrary<Span> {
  return fc.tuple(dayArb, dayArb).map(([a, b]) => (a <= b ? spanOf(a, b) : spanOf(b, a)))
}

const TRICKY_ZONES: Timezone[] = [
  'UTC',
  'America/New_York',
  'Europe/Berlin',
  'Asia/Kathmandu',
  'Asia/Kolkata',
  'Pacific/Chatham',
  'Pacific/Apia',
  'Pacific/Kiritimati',
  'Australia/Lord_Howe',
  'America/Santiago',
  'America/Havana',
  'America/St_Johns',
]
  .map((zone) => parseTimezone(zone))
  .filter((zone): zone is Timezone => zone !== null)

const TRICKY_INSTANTS: number[] = [
  Date.parse('2011-12-30T09:59:59.999Z'),
  Date.parse('2011-12-30T10:00:00.000Z'),
  Date.parse('2026-03-08T06:59:59.999Z'),
  Date.parse('2026-03-08T07:00:00.000Z'),
  Date.parse('2026-04-05T03:30:00.000Z'),
  Date.parse('2026-09-06T03:59:59.999Z'),
  Date.parse('2026-11-01T04:30:00.000Z'),
  Date.parse('2026-11-01T05:00:00.000Z'),
]

describe('calendar algebraic laws PBT', () => {
  test('parseDay validates Gregorian dates across 0000..9999 including century leap rules', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 9999 }),
        fc.integer({ min: 0, max: 14 }),
        fc.integer({ min: 0, max: 33 }),
        (y, m, d) => {
          const text = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
          const expectedValid = m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)
          const parsed = parseDay(text)
          expect(parsed).toBe(expectedValid ? (text as Day) : null)
        },
      ),
      { numRuns: 600 },
    )
  })

  test('partsOf / dayOfParts round-trip and addDays / daysFrom inverse & additivity hold across 0100..9900', () => {
    fc.assert(
      fc.property(
        arbDayInYears(100, 9900),
        fc.integer({ min: -3000, max: 3000 }),
        fc.integer({ min: -3000, max: 3000 }),
        (day, a, b) => {
          const parts = partsOf(day)
          expect(dayOfParts(parts.year, parts.monthIndex, parts.date)).toBe(day)

          const shifted = addDays(day, a)
          expect(parseDay(shifted)).toBe(shifted)
          expect(daysFrom(day, shifted)).toBe(a)
          expect(daysFrom(shifted, day)).toBe(a === 0 ? 0 : -a)
          expect(addDays(shifted, -a)).toBe(day)
          expect(addDays(shifted, b)).toBe(addDays(day, a + b))
        },
      ),
      { numRuns: 500 },
    )
  })

  test('bucketSpan, bucketStarts, bucketCount, isOpenBucket, and stepBucket satisfy partitioning laws', () => {
    fc.assert(
      fc.property(
        arbModernDay,
        fc.integer({ min: 0, max: 800 }),
        arbGrain,
        arbWeekStart,
        (first, len, grain, weekStart) => {
          const last = addDays(first, len)
          const span = spanOf(first, last)
          const bs = bucketSpan(first, grain, weekStart)
          expect(bs.first <= first && first <= bs.last).toBe(true)
          expect(bucketSpan(bs.first, grain, weekStart)).toEqual(bs)
          expect(isOpenBucket(bs.first, grain, first)).toBe(true)

          const count = bucketCount(span, grain, weekStart)
          const starts = bucketStarts(span, grain, weekStart)
          expect(starts.length).toBe(count)
          expect(starts[0]).toBe(bs.first)
          expect(starts.at(-1)).toBe(bucketSpan(last, grain, weekStart).first)
          for (let i = 1; i < starts.length; i++) {
            const prev = bucketSpan(starts[i - 1]!, grain, weekStart)
            expect(starts[i]).toBe(addDays(prev.last, 1))
          }

          const nextStep = stepBucket(first, grain, 1)
          const prevStep = stepBucket(first, grain, -1)
          expect(nextStep >= first).toBe(true)
          expect(prevStep <= first).toBe(true)
        },
      ),
      { numRuns: 300 },
    )
  })

  test('autoGrain is monotonic with span length across modern dates', () => {
    const rank: Record<Grain, number> = { day: 0, week: 1, month: 2, quarter: 3, year: 4 }
    fc.assert(
      fc.property(
        arbModernDay,
        fc.integer({ min: 0, max: 3000 }),
        arbWeekStart,
        (first, extra, weekStart) => {
          const last = addDays(first, extra)
          const mid = addDays(first, Math.floor(extra / 2))
          const gShort = autoGrain({ kind: 'fixed', days: spanOf(first, mid) }, first, weekStart)
          const gLong = autoGrain({ kind: 'fixed', days: spanOf(first, last) }, first, weekStart)
          expect(rank[gLong]).toBeGreaterThanOrEqual(rank[gShort])
        },
      ),
      { numRuns: 300 },
    )
  })

  test('comparisonPeriod and fullComparisonPeriod satisfy ordering and containment on presets', () => {
    fc.assert(
      fc.property(arbCompKind, arbPreset, arbModernDay, arbWeekStart, (kind, preset, today, weekStart) => {
        const period: PeriodValue = { kind: 'preset', preset }
        const current = periodDays(period, today, weekStart)
        const comp = comparisonPeriod(kind, period, today, weekStart)
        const fullComp = fullComparisonPeriod(kind, period, today, weekStart)
        if (current.kind !== 'span') {
          expect(comp.kind).toBe('none')
          return
        }
        expect(comp.kind).toBe('span')
        expect(fullComp.kind).toBe('span')
        if (comp.kind !== 'span' || fullComp.kind !== 'span') return
        expect(comp.first <= comp.last).toBe(true)
        expect(comp.first < current.first).toBe(true)
        expect(fullComp.first <= comp.first && fullComp.last >= comp.last).toBe(true)
      }),
      { numRuns: 500 },
    )
  })

  test('comparisonPeriod("previous") on fixed spans preserves exact length and adjacency', () => {
    fc.assert(
      fc.property(arbOrderedSpan(arbModernDay), arbModernDay, arbWeekStart, (span, today, weekStart) => {
        const comp = comparisonPeriod('previous', { kind: 'fixed', days: span }, today, weekStart)
        expect(comp.kind).toBe('span')
        if (comp.kind !== 'span') return
        expect(daysFrom(comp.first, comp.last)).toBe(daysFrom(span.first, span.last))
        expect(addDays(comp.last, 1)).toBe(span.first)
      }),
      { numRuns: 300 },
    )
  })

  test('todayAt, localDayAt, and offsetMinutesAt agree across DST boundaries and tricky IANA zones', () => {
    const arbInstant = fc.oneof(
      fc.constantFrom(...TRICKY_INSTANTS),
      fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2035, 0, 1) }),
    )
    fc.assert(
      fc.property(fc.constantFrom(...TRICKY_ZONES), arbInstant, (zone, ms) => {
        const moment = new Date(ms)
        const { day, endsAt } = todayAt(moment, zone)
        expect(parseDay(day)).toBe(day)
        expect(localDayAt(ms, zone)).toBe(day)
        expect(endsAt.getTime()).toBeGreaterThan(ms)
        expect(localDayAt(endsAt.getTime() - 1, zone)).toBe(day)
        expect(localDayAt(endsAt.getTime(), zone) > day).toBe(true)
        const offset = offsetMinutesAt(moment, zone)
        expect(Number.isFinite(offset)).toBe(true)
        expect(offset).toBeGreaterThanOrEqual(-12 * 60)
        expect(offset).toBeLessThanOrEqual(14 * 60)
      }),
      { numRuns: 400 },
    )
  })

  test('bucketDay never throws on arbitrary values and returns valid Day or null', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.anything(), fc.constantFrom('2024-02-29', '2026-02-29', '2026-13-01', 'not-a-date')),
        (val) => {
          const day = bucketDay(val)
          if (day !== null) expect(parseDay(day)).toBe(day)
        },
      ),
      { numRuns: 200 },
    )
  })

  test.failing(
    'comparisonPeriod("year_ago") on fixed leap-day span 2024-02-29..2024-02-29 does not invert',
    () => {
      const span = spanOf('2024-02-29' as Day, '2024-02-29' as Day)
      const comp = comparisonPeriod('year_ago', { kind: 'fixed', days: span }, '2024-03-15' as Day, MONDAY)
      expect(comp.kind).toBe('span')
      if (comp.kind !== 'span') return
      expect(comp.first <= comp.last).toBe(true)
    },
  )

  test.failing('dayOfParts preserves years 0000..0099 without Date.UTC +1900 shift', () => {
    const day = '0050-06-15' as Day
    const parts = partsOf(day)
    expect(dayOfParts(parts.year, parts.monthIndex, parts.date)).toBe(day)
  })
})
