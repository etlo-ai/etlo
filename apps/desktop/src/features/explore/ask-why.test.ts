import { parseDay, type Day } from '@etlo/calendar'
import { describe, expect, test } from 'bun:test'
import { askWhy, withValue, type AskedWidget } from '~/features/explore/ask-why'
import type { ExploreComparisonData, WidgetDef } from '~/lib/engine'

const day = (text: string): Day => parseDay(text)!

const MARCH = '2026-03-01 00:00:00'
const APRIL = '2026-04-01 00:00:00'

function column(name: string) {
  return { name, type: 'VARCHAR', kind: 'string' as const }
}

function asked(
  widget: Partial<WidgetDef>,
  rows: Record<string, unknown>[],
  rest: Partial<AskedWidget> = {},
): AskedWidget {
  const names = Object.keys(rows[0] ?? {})
  return {
    widget: { id: 'w', title: 'Revenue', type: 'bar' as const, sql: 'select 1', ...widget },
    result: { columns: names.map(column), rows },
    breakdown: null,
    grain: null,
    currency: undefined,
    comparison: null,
    calculation: null,
    comparisonData: null,
    ...rest,
  }
}

const BY_REGION = asked(
  { x: 'bucket', y: 'revenue', series: 'split', breakdowns: [{ column: 'region' }] },
  [
    { bucket: MARCH, split: 'EMEA', revenue: 41200 },
    { bucket: MARCH, split: 'US', revenue: 30500 },
    { bucket: APRIL, split: 'EMEA', revenue: 52000 },
    { bucket: APRIL, split: null, revenue: 900 },
  ],
  { breakdown: 'region', grain: 'month' },
)

describe('Ask why on a point', () => {
  test('names the value of the breakdown, its number and its bucket, and carries the point with its value', () => {
    expect(askWhy({ x: MARCH, series: 'EMEA' }, BY_REGION)).toEqual({
      question: 'Why is EMEA 41,200 in Mar 2026?',
      point: { x: MARCH, series: 'EMEA', value: 41200 },
    })
  })

  test('says the bucket as its grain reads: a week of, a day on', () => {
    const point = { x: '2026-03-02 00:00:00', series: 'EMEA' }
    const rows = [{ bucket: '2026-03-02 00:00:00', split: 'EMEA', revenue: 9800 }]
    const columns = ['bucket', 'split', 'revenue'].map(column)
    const weekly = { ...BY_REGION, result: { columns, rows }, grain: 'week' as const }

    expect(askWhy(point, weekly).question).toBe('Why is EMEA 9,800 in the week of Mar 2?')
    expect(askWhy(point, { ...weekly, grain: 'day' }).question).toBe('Why is EMEA 9,800 on Mar 2?')
  })

  test('names the rows with no value in the breakdown as the chart does, and sends them as null', () => {
    expect(askWhy({ x: APRIL, series: null }, BY_REGION)).toEqual({
      question: 'Why is (none) 900 in Apr 2026?',
      point: { x: APRIL, series: null, value: 900 },
    })
  })

  test('a bucket of several series has no one number, so the question names the widget and the bucket', () => {
    expect(askWhy({ x: MARCH }, BY_REGION)).toEqual({
      question: 'Why is Revenue what it is in Mar 2026?',
      point: { x: MARCH },
    })
  })

  test('a legend item is a series over the whole period', () => {
    expect(askWhy({ series: 'US' }, BY_REGION)).toEqual({
      question: 'Why is US what it is?',
      point: { series: 'US' },
    })
  })

  test('a widget with one series names the widget for the bucket, in the format the widget prints', () => {
    const monthly = asked(
      { type: 'line', x: 'bucket', y: 'revenue', format: 'currency' },
      [{ bucket: MARCH, revenue: 41200 }],
      { grain: 'month', currency: 'EUR' },
    )

    expect(askWhy({ x: MARCH }, monthly)).toEqual({
      question: 'Why is Revenue €41,200 in Mar 2026?',
      point: { x: MARCH, value: 41200 },
    })
  })

  test('a category names itself, by its label when the widget gives it one', () => {
    const byCountry = asked({ type: 'pie', x: 'country', y: 'won', columns: { DE: { label: 'Germany' } } }, [
      { country: 'DE', won: 12 },
      { country: 'FR', won: 7 },
    ])

    expect(askWhy({ x: 'DE' }, byCountry)).toEqual({
      question: 'Why is Germany 12?',
      point: { x: 'DE', value: 12 },
    })
  })

  test('a cell of a pivot names its column for its row', () => {
    const pivot = asked({ type: 'pivot', x: 'owner', series: 'stage', y: 'deals' }, [
      { owner: 'Ada', stage: 'Won', deals: 4 },
      { owner: 'Ada', stage: 'Lost', deals: 9 },
    ])

    expect(askWhy({ x: 'Ada', series: 'Lost' }, pivot)).toEqual({
      question: 'Why is Lost 9 for Ada?',
      point: { x: 'Ada', series: 'Lost', value: 9 },
    })
  })

  test('works on a widget that declares nothing', () => {
    const plain = asked({ x: 'stage', y: 'deals' }, [{ stage: 'Won', deals: 4 }])

    expect(askWhy({ x: 'Won' }, plain).question).toBe('Why is Won 4?')
  })
})

describe('Ask why on a KPI', () => {
  const kpi = asked({ type: 'kpi', format: 'currency' }, [{ value: 41200, previous: 38000 }])

  test('asks about its number', () => {
    expect(askWhy({}, kpi)).toEqual({
      question: 'Why is Revenue $41,200?',
      point: { value: 41200 },
    })
  })

  test('asks about its comparison value, as the comparison value', () => {
    expect(askWhy({ comparison: true }, kpi)).toEqual({
      question: 'Why was Revenue $38,000 in the comparison period?',
      point: { comparison: true, value: 38000 },
    })
  })
})

describe('Ask why with Comparison and Calculation', () => {
  const dailyRows = [
    { day: '2026-03-15', revenue: 12000 },
    { day: '2026-03-28', revenue: null },
    { day: '2026-03-31', revenue: 15000 },
  ]

  const previousComparison: ExploreComparisonData = {
    kind: 'previous',
    period: { first: day('2026-02-01'), last: day('2026-02-15') },
    fullPeriod: { first: day('2026-02-01'), last: day('2026-02-28') },
    paceTarget: 480000,
    points: [
      {
        bucket: day('2026-03-15'),
        comparisonBucket: day('2026-02-15'),
        comparisonValue: 10000,
        delta: 2000,
        deltaPercent: 0.2,
        paceTail: false,
      },
      {
        bucket: day('2026-03-28'),
        comparisonBucket: day('2026-02-28'),
        comparisonValue: 480000,
        delta: null,
        deltaPercent: null,
        paceTail: true,
      },
      {
        bucket: day('2026-03-31'),
        comparisonBucket: null,
        comparisonValue: null,
        delta: null,
        deltaPercent: null,
        paceTail: false,
      },
    ],
  }

  const yearAgoComparison: ExploreComparisonData = {
    kind: 'year_ago',
    period: { first: day('2025-03-01'), last: day('2025-03-15') },
    fullPeriod: null,
    paceTarget: null,
    points: [
      {
        bucket: day('2026-03-15'),
        comparisonBucket: day('2025-03-15'),
        comparisonValue: 9500,
        delta: 2500,
        deltaPercent: 2500 / 9500,
        paceTail: false,
      },
    ],
  }

  test('names Cumulative and Rolling average calculations without Comparison', () => {
    const base = asked({ type: 'line', x: 'day', y: 'revenue', format: 'currency' }, dailyRows, {
      grain: 'day',
      currency: 'USD',
    })

    expect(askWhy({ x: '2026-03-15' }, { ...base, calculation: { kind: 'cumulative' } })).toEqual({
      question: 'Why is cumulative Revenue $12,000 on Mar 15?',
      point: { x: '2026-03-15', value: 12000 },
    })
    expect(askWhy({ x: '2026-03-15' }, { ...base, calculation: { kind: 'rolling', window: 7 } })).toEqual({
      question: 'Why is 7d rolling average Revenue $12,000 on Mar 15?',
      point: { x: '2026-03-15', value: 12000 },
    })
    expect(
      askWhy({ x: MARCH, series: 'EMEA' }, { ...BY_REGION, calculation: { kind: 'cumulative' } }).question,
    ).toBe('Why is cumulative EMEA 41,200 in Mar 2026?')
  })

  test('includes the paired comparison value and date on a current-period point', () => {
    const compared = asked({ type: 'line', x: 'day', y: 'revenue', format: 'currency' }, dailyRows, {
      grain: 'day',
      currency: 'USD',
      comparison: 'previous',
      comparisonData: previousComparison,
    })

    expect(askWhy({ x: '2026-03-15' }, compared)).toEqual({
      question: 'Why is Revenue $12,000 on Mar 15 vs $10,000 on Feb 15 (previous period)?',
      point: { x: '2026-03-15', value: 12000, comparisonValue: 10000, comparisonBucket: '2026-02-15' },
    })
    expect(askWhy({ x: '2026-03-31' }, compared)).toEqual({
      question: 'Why is Revenue $15,000 on Mar 31?',
      point: { x: '2026-03-31', value: 15000 },
    })
  })

  test('combines year-ago comparison with rolling average and shows the prior year in the date', () => {
    const rollingYoY = asked(
      { type: 'line', x: 'day', y: 'revenue', format: 'currency' },
      [{ day: '2026-03-15', revenue: 12000 }],
      {
        grain: 'day',
        currency: 'USD',
        comparison: 'year_ago',
        calculation: { kind: 'rolling', window: 7 },
        comparisonData: yearAgoComparison,
      },
    )

    expect(askWhy({ x: '2026-03-15' }, rollingYoY)).toEqual({
      question: 'Why is 7d rolling average Revenue $12,000 on Mar 15 vs $9,500 on Mar 15, 2025 (last year)?',
      point: { x: '2026-03-15', value: 12000, comparisonValue: 9500, comparisonBucket: '2025-03-15' },
    })
  })

  test('works on an explicit comparison point and on a cumulative pace-tail point', () => {
    const cumulativePace = asked({ type: 'line', x: 'day', y: 'revenue', format: 'currency' }, dailyRows, {
      grain: 'day',
      currency: 'USD',
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      comparisonData: previousComparison,
    })

    expect(askWhy({ x: '2026-03-15', comparison: true }, cumulativePace)).toEqual({
      question: 'Why was cumulative Revenue $10,000 on Feb 15 (previous period)?',
      point: { x: '2026-03-15', comparison: true, value: 10000, comparisonBucket: '2026-02-15' },
    })
    expect(askWhy({ x: '2026-03-28' }, cumulativePace)).toEqual({
      question: 'Why was cumulative Revenue $480,000 on Feb 28 (previous period)?',
      point: { x: '2026-03-28', comparison: true, value: 480000, comparisonBucket: '2026-02-28' },
    })
    expect(withValue({ x: '2026-03-28' }, cumulativePace)).toEqual({
      x: '2026-03-28',
      comparison: true,
      value: 480000,
      comparisonBucket: '2026-02-28',
    })
  })
})
