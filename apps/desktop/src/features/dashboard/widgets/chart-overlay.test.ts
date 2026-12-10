import { parseDay, type Day } from '@etlo/calendar'
import { describe, expect, test } from 'bun:test'
import {
  COMPARISON_KEY,
  comparisonBucketLabel,
  paceFillPolygons,
  prepareChartOverlay,
  RAW_KEY,
} from '~/features/dashboard/widgets/chart-overlay'
import type { Series } from '~/features/dashboard/widgets/chart-series'
import type { LinePoint } from '~/features/dashboard/widgets/dense-lines'

const day = (value: string): Day => parseDay(value)!

const PRIMARY: Series = {
  key: 's0',
  label: 'Revenue',
  color: 'var(--chart-1)',
  print: { format: 'currency' },
  mark: 'line',
  axis: 'left',
}

describe('prepareChartOverlay', () => {
  test('augments single-series rows with comparison and raw values and skips multi-series charts', () => {
    const rows = [
      { day: '2026-12-01', s0: 120 },
      { day: '2026-12-02', s0: 140 },
    ]
    const prepared = prepareChartOverlay(rows, [PRIMARY], {
      comparison: {
        kind: 'previous',
        period: { first: day('2026-11-01'), last: day('2026-11-02') },
        fullPeriod: null,
        paceTarget: null,
        points: [
          {
            bucket: day('2026-12-01'),
            comparisonBucket: day('2026-11-01'),
            comparisonValue: 100,
            delta: 20,
            deltaPercent: 0.2,
            paceTail: false,
          },
          {
            bucket: day('2026-12-02'),
            comparisonBucket: day('2026-11-02'),
            comparisonValue: 150,
            delta: -10,
            deltaPercent: -10 / 150,
            paceTail: false,
          },
        ],
      },
      calculation: { kind: 'rolling', window: 7 },
      rawSeries: [
        { bucket: day('2026-12-01'), value: 110 },
        { bucket: day('2026-12-02'), value: 180 },
      ],
      showRawBehind: true,
    })

    expect(prepared.active).toBe(true)
    expect(prepared.hasComparison).toBe(true)
    expect(prepared.hasRaw).toBe(true)
    expect(prepared.hasPaceFill).toBe(false)
    expect(prepared.rows).toEqual([
      { day: '2026-12-01', s0: 120, [COMPARISON_KEY]: 100, [RAW_KEY]: 110 },
      { day: '2026-12-02', s0: 140, [COMPARISON_KEY]: 150, [RAW_KEY]: 180 },
    ])
    expect(prepared.overlayAxisKeys).toEqual([COMPARISON_KEY, RAW_KEY])

    const multi = prepareChartOverlay(rows, [PRIMARY, { ...PRIMARY, key: 's1' }], {
      comparison: null,
      calculation: { kind: 'rolling', window: 7 },
      rawSeries: [{ bucket: day('2026-12-01'), value: 110 }],
      showRawBehind: true,
    })
    expect(multi.active).toBe(false)
    expect(multi.rows).toBe(rows)
  })

  test('omits raw ghost series when showRawBehind is false and enables pace fill under cumulative comparison', () => {
    const rows = [{ day: '2026-12-01', s0: 120 }]
    const prepared = prepareChartOverlay(rows, [PRIMARY], {
      comparison: {
        kind: 'previous',
        period: { first: day('2026-11-01'), last: day('2026-11-01') },
        fullPeriod: null,
        paceTarget: null,
        points: [
          {
            bucket: day('2026-12-01'),
            comparisonBucket: day('2026-11-01'),
            comparisonValue: 100,
            delta: 20,
            deltaPercent: 0.2,
            paceTail: false,
          },
        ],
      },
      calculation: { kind: 'cumulative' },
      rawSeries: [{ bucket: day('2026-12-01'), value: 110 }],
      showRawBehind: false,
    })

    expect(prepared.hasComparison).toBe(true)
    expect(prepared.hasRaw).toBe(false)
    expect(prepared.hasPaceFill).toBe(true)
    expect(prepared.overlayAxisKeys).toEqual([COMPARISON_KEY])
  })
})

describe('paceFillPolygons', () => {
  test('splits ahead and behind ribbons cleanly across crossings and stops at null pace-tail points', () => {
    const current: (LinePoint | null)[] = [
      { row: 0, x: 0, y: 80, value: 120 },
      { row: 1, x: 100, y: 120, value: 80 },
      null,
    ]
    const comparison: (LinePoint | null)[] = [
      { row: 0, x: 0, y: 100, value: 100 },
      { row: 1, x: 100, y: 100, value: 100 },
      { row: 2, x: 200, y: 60, value: 140 },
    ]

    const { aheadPath, behindPath } = paceFillPolygons(current, comparison)
    expect(aheadPath).toBe('M0,80L50,100L0,100Z')
    expect(behindPath).toBe('M50,100L100,120L100,100Z')
  })
})

describe('comparisonBucketLabel', () => {
  test('includes the year for day and week grains when comparing across years', () => {
    expect(comparisonBucketLabel(day('2026-11-15'), day('2026-12-15'), 'day')).toBe('Nov 15')
    expect(comparisonBucketLabel(day('2025-12-15'), day('2026-12-15'), 'day')).toBe('Dec 15, 2025')
    expect(comparisonBucketLabel(day('2025-12-15'), day('2026-01-12'), 'week')).toBe('Dec 15, 2025')
    expect(comparisonBucketLabel(day('2025-12-01'), day('2026-12-01'), 'month')).toBe('Dec 2025')
    expect(comparisonBucketLabel(day('2025-10-01'), day('2026-10-01'), 'quarter')).toBe('Q4 2025')
  })
})
