import { describe, expect, test } from 'bun:test'
import { parseDay, type Day } from '@etlo/calendar'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { bucketFigures } from '~/features/explore/series-figures'
import type { ExploreComparisonData, WidgetDef } from '~/lib/engine'

const day = (value: string): Day => parseDay(value)!

const widget: WidgetDef = {
  id: 'revenue',
  title: 'Revenue',
  type: 'bar',
  sql: 'select 1',
  x: 'bucket',
  y: 'revenue',
  series: 'split',
  format: 'currency',
  breakdowns: [{ column: 'plan' }],
  breakdown: 'plan',
}

const result: Result = {
  columns: [
    { name: 'bucket', type: 'DATE', kind: 'date' },
    { name: 'split', type: 'VARCHAR', kind: 'string' },
    { name: 'revenue', type: 'DOUBLE', kind: 'number' },
  ],
  rows: [
    { bucket: '2026-09-01', split: 'Pro', revenue: 10 },
    { bucket: '2026-09-01', split: null, revenue: 4 },
    { bucket: '2026-10-01', split: 'Pro', revenue: 20 },
    { bucket: '2026-10-01', split: null, revenue: 5 },
    { bucket: '2026-11-01', split: 'Pro', revenue: 3 },
  ],
}

const today = parseDay('2026-11-30')!

const figuresFor = (overrides: Partial<Parameters<typeof bucketFigures>[0]> = {}) =>
  bucketFigures({
    widget,
    result,
    breakdown: 'plan',
    grain: 'month',
    today,
    openBucket: undefined,
    hoveredRowIndex: null,
    comparisonData: null,
    calculation: null,
    ...overrides,
  })

describe('the figures above a chart drawn over time', () => {
  test('are each series at the last bucket that is over, not the one still running', () => {
    const figures = figuresFor()
    expect(figures?.bucket).toBe('2026-10-01')
    expect(figures?.figures.map((one) => [one.label, one.value])).toEqual([
      ['Pro', 20],
      ['(none)', 5],
    ])
  })

  test('follow the bucket whose rows are open', () => {
    expect(figuresFor({ openBucket: '2026-09-01' })?.figures.map((one) => one.value)).toEqual([10, 4])
  })

  test('are the running bucket when no bucket is over yet', () => {
    const running = { ...result, rows: result.rows.slice(4) }
    expect(figuresFor({ result: running })?.bucket).toBe('2026-11-01')
  })

  test('name the value a click on one keeps, null for the empty value', () => {
    expect(figuresFor()?.figures.map((one) => one.pick)).toEqual([
      { column: 'split', value: 'Pro' },
      { column: 'split', value: null },
    ])
  })

  test('are one figure named for its y, with nothing to keep, when no breakdown is in effect', () => {
    const total = { ...result, rows: [{ bucket: '2026-10-01', split: null, revenue: 25 }] }
    const figures = figuresFor({ result: total, breakdown: null })
    expect(figures?.figures.map((one) => [one.label, one.value, one.pick])).toEqual([
      ['Revenue', 25, undefined],
    ])
  })

  test('are absent without a grain, without a result, and for a widget not drawn over time', () => {
    expect(figuresFor({ grain: null })).toBeNull()
    expect(figuresFor({ result: null })).toBeNull()
    expect(figuresFor({ widget: { ...widget, type: 'pie' } })).toBeNull()
  })
})

describe('live scrubbing, comparison deltas, cues and pace finish readout', () => {
  const dailyWidget: WidgetDef = {
    id: 'daily-rev',
    title: 'Daily revenue',
    type: 'line',
    sql: 'select 1',
    x: 'day',
    y: 'revenue',
    format: 'currency',
  }

  const dailyResult: Result = {
    columns: [
      { name: 'day', type: 'DATE', kind: 'date' },
      { name: 'revenue', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { day: '2026-12-01', revenue: 100000 },
      { day: '2026-12-02', revenue: 326400 },
      { day: '2026-12-03', revenue: 350000 },
      { day: '2026-12-04', revenue: null },
    ],
  }

  const paceComparison: ExploreComparisonData = {
    kind: 'previous',
    period: { first: day('2026-11-01'), last: day('2026-11-03') },
    fullPeriod: { first: day('2026-11-01'), last: day('2026-11-04') },
    paceTarget: 480000,
    points: [
      {
        bucket: day('2026-12-01'),
        comparisonBucket: day('2026-11-01'),
        comparisonValue: 90000,
        delta: 10000,
        deltaPercent: 10000 / 90000,
        paceTail: false,
      },
      {
        bucket: day('2026-12-02'),
        comparisonBucket: day('2026-11-02'),
        comparisonValue: 280000,
        delta: 46400,
        deltaPercent: 46400 / 280000,
        paceTail: false,
      },
      {
        bucket: day('2026-12-03'),
        comparisonBucket: day('2026-11-03'),
        comparisonValue: 300000,
        delta: 50000,
        deltaPercent: 50000 / 300000,
        paceTail: false,
      },
      {
        bucket: day('2026-12-04'),
        comparisonBucket: day('2026-11-04'),
        comparisonValue: 480000,
        delta: null,
        deltaPercent: null,
        paceTail: true,
      },
    ],
  }

  test('defaults to the last finished bucket, skipping both pace-tail and open buckets, with delta badge, paired date and pace finish readout', () => {
    const figures = bucketFigures({
      widget: dailyWidget,
      result: dailyResult,
      breakdown: null,
      grain: 'day',
      today: day('2026-12-03'),
      openBucket: undefined,
      hoveredRowIndex: null,
      comparisonData: paceComparison,
      calculation: { kind: 'cumulative' },
      currency: 'USD',
    })

    expect(figures?.bucket).toBe('2026-12-02')
    expect(figures?.cue).toBe('Cumulative · vs Previous period')
    expect(figures?.paceReadout).toBe('68% of prior period finish ($480K)')
    expect(figures?.figures[0]?.value).toBe(326400)
    expect(figures?.figures[0]?.comparison).toEqual({
      change: { text: '+16.6%', tone: 'good', direction: 1 },
      label: 'vs $280,000 · Nov 2',
    })
  })

  test('scrubs live to any hovered bucket index and snaps back on null or out-of-range', () => {
    const hoveredFirst = bucketFigures({
      widget: dailyWidget,
      result: dailyResult,
      breakdown: null,
      grain: 'day',
      today: day('2026-12-03'),
      openBucket: undefined,
      hoveredRowIndex: 0,
      comparisonData: paceComparison,
      calculation: { kind: 'cumulative' },
      currency: 'USD',
    })
    expect(hoveredFirst?.bucket).toBe('2026-12-01')
    expect(hoveredFirst?.figures[0]?.comparison?.label).toBe('vs $90,000 · Nov 1')
    expect(hoveredFirst?.paceReadout).toBe('21% of prior period finish ($480K)')

    const hoveredTail = bucketFigures({
      widget: dailyWidget,
      result: dailyResult,
      breakdown: null,
      grain: 'day',
      today: day('2026-12-03'),
      openBucket: undefined,
      hoveredRowIndex: 3,
      comparisonData: paceComparison,
      calculation: { kind: 'cumulative' },
      currency: 'USD',
    })
    expect(hoveredTail?.bucket).toBe('2026-12-04')
    expect(hoveredTail?.figures[0]?.value).toBeNull()
    expect(hoveredTail?.figures[0]?.comparison).toEqual({
      change: null,
      label: 'vs $480,000 · Nov 4',
    })
    expect(hoveredTail?.paceReadout).toBe('68% of prior period finish ($480K)')

    const snapped = bucketFigures({
      widget: dailyWidget,
      result: dailyResult,
      breakdown: null,
      grain: 'day',
      today: day('2026-12-03'),
      openBucket: undefined,
      hoveredRowIndex: 99,
      comparisonData: paceComparison,
      calculation: { kind: 'cumulative' },
      currency: 'USD',
    })
    expect(snapped?.bucket).toBe('2026-12-02')
  })

  test('includes the year on cross-year Last year comparison dates, respects lowerIsBetter, and shows rolling cue', () => {
    const yearAgo: ExploreComparisonData = {
      kind: 'year_ago',
      period: { first: day('2025-12-01'), last: day('2025-12-02') },
      fullPeriod: null,
      paceTarget: null,
      points: [
        {
          bucket: day('2026-12-01'),
          comparisonBucket: day('2025-12-01'),
          comparisonValue: 200,
          delta: -20,
          deltaPercent: -0.1,
          paceTail: false,
        },
        {
          bucket: day('2026-12-02'),
          comparisonBucket: day('2025-12-02'),
          comparisonValue: 18100,
          delta: -1810,
          deltaPercent: -0.1,
          paceTail: false,
        },
      ],
    }

    const figures = bucketFigures({
      widget: { ...dailyWidget, lowerIsBetter: true },
      result: {
        columns: dailyResult.columns,
        rows: [
          { day: '2026-12-01', revenue: 180 },
          { day: '2026-12-02', revenue: 16290 },
        ],
      },
      breakdown: null,
      grain: 'day',
      today: day('2026-12-05'),
      openBucket: undefined,
      hoveredRowIndex: null,
      comparisonData: yearAgo,
      calculation: { kind: 'rolling', window: 7 },
      currency: 'USD',
    })

    expect(figures?.cue).toBe('7d rolling · vs Last year')
    expect(figures?.paceReadout).toBeNull()
    expect(figures?.figures[0]?.comparison).toEqual({
      change: { text: '-10%', tone: 'good', direction: -1 },
      label: 'vs $18,100 · Dec 2, 2025',
    })
  })
})
