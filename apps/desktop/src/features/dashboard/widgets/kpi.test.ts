import { expect, test } from 'bun:test'
import type { WidgetData } from '~/lib/engine'
import {
  kpiChange,
  kpiChangeLabel,
  kpiChangeTooltip,
  kpiCopyText,
  kpiDeltaText,
  kpiFit,
  kpiProgress,
  kpiReading,
  kpiTrendLabels,
} from './kpi'

type Result = NonNullable<WidgetData['result']>

function months(rows: { value: number; previous?: number }[]): Result {
  return {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'value', type: 'DOUBLE', kind: 'number' },
      { name: 'previous', type: 'DOUBLE', kind: 'number' },
    ],
    rows: rows.map((row, i) => ({ month: `2026-${String(i + 1).padStart(2, '0')}`, ...row })),
  }
}

test('one row is the plain number: no sparkline', () => {
  expect(kpiReading(months([{ value: 42, previous: 40 }]))).toEqual({
    value: 42,
    previous: 40,
    trend: null,
    goal: undefined,
  })
})

test('several rows read the number and its change from the last row and preserve labels alongside values', () => {
  const reading = kpiReading(
    months([
      { value: 10, previous: 9 },
      { value: 12, previous: 10 },
      { value: 11, previous: 12 },
    ]),
  )
  expect(reading).toEqual({
    value: 11,
    previous: 12,
    trend: [
      { label: '2026-01', value: 10 },
      { label: '2026-02', value: 12 },
      { label: '2026-03', value: 11 },
    ],
    goal: undefined,
  })
})

test('trend without a label column keeps null labels', () => {
  const result: Result = {
    columns: [
      { name: 'value', type: 'DOUBLE', kind: 'number' },
      { name: 'previous', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { value: 10, previous: 9 },
      { value: 15, previous: 10 },
    ],
  }
  expect(kpiReading(result).trend).toEqual([
    { label: null, value: 10 },
    { label: null, value: 15 },
  ])
})

test('kpiTrendLabels formats date buckets by inferred grain and leaves plain labels as strings', () => {
  expect(
    kpiTrendLabels([
      { label: '2026-01-01', value: 10 },
      { label: '2026-02-01', value: 12 },
      { label: '2026-03-01', value: 14 },
    ]),
  ).toEqual(['Jan 2026', 'Feb 2026', 'Mar 2026'])

  expect(
    kpiTrendLabels([
      { label: '2026-03-01', value: 10 },
      { label: '2026-03-02', value: 12 },
    ]),
  ).toEqual(['Mar 1', 'Mar 2'])

  expect(
    kpiTrendLabels([
      { label: 'Sprint 1', value: 10 },
      { label: null, value: 12 },
    ]),
  ).toEqual(['Sprint 1', null])
})

test('kpiCopyText preserves full numeric precision while keeping currency, percent, and unit formatting', () => {
  expect(kpiCopyText(1234.567)).toBe('1,234.567')
  expect(kpiCopyText(1234.567, { format: 'currency', currency: 'USD' })).toBe('$1,234.567')
  expect(kpiCopyText(100_000, { format: 'currency', currency: 'USD' })).toBe('$100,000')
  expect(kpiCopyText(0.12345, { format: 'percent' })).toBe('12.345%')
  expect(kpiCopyText(1234.567, { unit: 'ms' })).toBe('1,234.567 ms')
})

test('kpiDeltaText formats signed absolute deltas and omits percent formats', () => {
  expect(kpiDeltaText(100_000, 87_600, { format: 'currency', currency: 'USD' })).toBe('+$12,400')
  expect(kpiDeltaText(80_000, 83_200, { format: 'currency', currency: 'USD' })).toBe('-$3,200')
  expect(kpiDeltaText(50, 50, {})).toBe('+0')
  expect(kpiDeltaText(0.42, 0.4, { format: 'percent' })).toBeNull()
  expect(kpiDeltaText('n/a', 10, {})).toBeNull()
})

test('kpiChangeTooltip pairs relative and signed absolute change with the comparison label', () => {
  const change = kpiChange(100_000, 87_600, { format: 'currency' })!
  const delta = kpiDeltaText(100_000, 87_600, { format: 'currency', currency: 'USD' })
  expect(kpiChangeTooltip(change, delta, 'vs prior 30 days', '$87.6K')).toBe(
    '+14.2% (+$12,400) vs prior 30 days',
  )

  const rateChange = kpiChange(0.42, 0.4, { format: 'percent' })!
  expect(kpiChangeTooltip(rateChange, null, 'vs prior 30 days', '40%')).toBe(
    '+2.0 pts vs prior 30 days (40%)',
  )
})

test('no rows is an empty reading', () => {
  expect(kpiReading(months([]))).toEqual({
    value: undefined,
    previous: undefined,
    trend: null,
    goal: undefined,
  })
})

test('a number that fits the card keeps its full size and full value', () => {
  expect(kpiFit('$31,412,630', '$31.4M', 300)).toEqual({ text: '$31,412,630', fontSizePx: 30 })
})

test('a number a little too wide shrinks before it loses digits', () => {
  expect(kpiFit('$31,412,630', '$31.4M', 160)).toEqual({ text: '$31,412,630', fontSizePx: 24 })
})

test('a number too wide at every size switches to compact notation at full size', () => {
  expect(kpiFit('$31,412,630', '$31.4M', 115)).toEqual({ text: '$31.4M', fontSizePx: 30 })
})

test('compact notation shrinks too, down to the smallest size, rather than clip', () => {
  expect(kpiFit('$31,412,630', '$31.4M', 90)).toEqual({ text: '$31.4M', fontSizePx: 24 })
  expect(kpiFit('$31,412,630', '$31.4M', 20)).toEqual({ text: '$31.4M', fontSizePx: 20 })
})

test('before the card is measured the number shows in full', () => {
  expect(kpiFit('$31,412,630', '$31.4M', 0)).toEqual({ text: '$31,412,630', fontSizePx: 30 })
})

test('a value compact notation leaves alone is never marked compact', () => {
  expect(kpiFit('38.8%', '38.8%', 20)).toEqual({ text: '38.8%', fontSizePx: 20 })
})

test('a goal column is read from the last row, like the value', () => {
  const result: Result = {
    columns: [
      { name: 'value', type: 'DOUBLE', kind: 'number' },
      { name: 'goal', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [{ value: 6_900_000, goal: 10_000_000 }],
  }
  expect(kpiReading(result).goal).toBe(10_000_000)
  expect(kpiReading(result, 5).goal).toBe(10_000_000)
})

test("the widget's goal stands in for a query without a goal column", () => {
  expect(kpiReading(months([{ value: 42 }]), 50).goal).toBe(50)
})

test('progress is the share of the goal reached, and the bar stops full past it', () => {
  expect(kpiProgress(6_900_000, 10_000_000)).toEqual({ share: 0.69, bar: 0.69, tone: 'flat' })
  expect(kpiProgress(10, 10)).toEqual({ share: 1, bar: 1, tone: 'good' })
  expect(kpiProgress(12, 10)).toEqual({ share: 1.2, bar: 1, tone: 'good' })
  expect(kpiProgress(-3, 10)).toEqual({ share: -0.3, bar: 0, tone: 'flat' })
})

test('a lower-is-better goal is a ceiling: landing on it is fine, only passing it is bad', () => {
  expect(kpiProgress(8, 10, { lowerIsBetter: true })?.tone).toBe('flat')
  expect(kpiProgress(10, 10, { lowerIsBetter: true })?.tone).toBe('flat')
  expect(kpiProgress(11, 10, { lowerIsBetter: true })?.tone).toBe('bad')
})

test('a change is relative for amounts and in points for a rate, a rise good unless lower is better', () => {
  expect(kpiChange(110, 100, {})).toEqual({ text: '+10%', tone: 'good', direction: 1 })
  expect(kpiChange(91.25, 100, {})).toEqual({ text: '-8.8%', tone: 'bad', direction: -1 })
  expect(kpiChange(0.42, 0.4, { format: 'percent' })).toEqual({
    text: '+2.0 pts',
    tone: 'good',
    direction: 1,
  })
  expect(kpiChange(110, 100, { lowerIsBetter: true })?.tone).toBe('bad')
  expect(kpiChange(100, 100, {})).toEqual({ text: '+0%', tone: 'flat', direction: 0 })
})

test('no change without two numbers, or from zero for an amount', () => {
  expect(kpiChange(5, undefined, {})).toBeNull()
  expect(kpiChange(5, 0, {})).toBeNull()
  expect(kpiChange(0.05, 0, { format: 'percent' })?.text).toBe('+5.0 pts')
})

test("the widget's compact option settles the form whatever the width", () => {
  expect(kpiFit('$31,412,630', '$31.4M', 300, true)).toEqual({ text: '$31.4M', fontSizePx: 30 })
  expect(kpiFit('$31,412,630', '$31.4M', 0, true)).toEqual({ text: '$31.4M', fontSizePx: 30 })
  expect(kpiFit('$31,412,630', '$31.4M', 90, false)).toEqual({ text: '$31,412,630', fontSizePx: 20 })
})

test('the comparison takes the longest wording that fits beside its badge', () => {
  const wordings = [
    'vs 11 Nov 2025 – 8 Feb 2026 · $7.4M',
    'vs 11 Nov 2025 – 8 Feb 2026',
    'vs previous 90 days',
  ]
  expect(kpiChangeLabel(wordings, '-7.2%', 400)).toBe('vs 11 Nov 2025 – 8 Feb 2026 · $7.4M')
  expect(kpiChangeLabel(wordings, '-7.2%', 260)).toBe('vs 11 Nov 2025 – 8 Feb 2026')
  expect(kpiChangeLabel(wordings, '-7.2%', 190)).toBe('vs previous 90 days')
})

test('a card too narrow for any wording shows the badge alone, never a cut-off label', () => {
  expect(kpiChangeLabel(['vs previous 90 days'], '-7.2%', 150)).toBeNull()
})

test('before the card is measured, the longest wording', () => {
  expect(kpiChangeLabel(['vs 10 May – 7 Aug', 'vs previous 90 days'], '-0.5%', 0)).toBe('vs 10 May – 7 Aug')
})

test('no progress without a number and a positive goal', () => {
  expect(kpiProgress('—', 10)).toBeNull()
  expect(kpiProgress(5, undefined)).toBeNull()
  expect(kpiProgress(5, 0)).toBeNull()
  expect(kpiProgress(5, null)).toBeNull()
})
