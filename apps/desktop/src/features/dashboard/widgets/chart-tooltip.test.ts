import { parseDay, type Day } from '@etlo/calendar'
import { describe, expect, test } from 'bun:test'
import {
  buildPieTooltip,
  buildSeriesTooltip,
  type TooltipSeriesItem,
} from '~/features/dashboard/widgets/chart-tooltip'

const day = (value: string): Day => parseDay(value)!

const SERIES: TooltipSeriesItem[] = [
  {
    key: 's0',
    label: 'Starter',
    color: 'var(--color-s0)',
    print: { format: 'currency' },
    axis: 'left',
    mark: 'bar',
  },
  {
    key: 's1',
    label: 'Pro',
    color: 'var(--color-s1)',
    print: { format: 'currency' },
    axis: 'left',
    mark: 'bar',
  },
  {
    key: 's2',
    label: 'Enterprise',
    color: 'var(--color-s2)',
    print: { format: 'currency' },
    axis: 'left',
    mark: 'bar',
  },
]

describe('buildSeriesTooltip', () => {
  test('sorts multi-series rows descending by numeric value with nulls last', () => {
    const model = buildSeriesTooltip({
      entries: [
        { key: 's0', value: 120 },
        { key: 's1', value: null },
        { key: 's2', value: 450 },
      ],
      series: SERIES,
      header: 'Mar 2026',
      stacking: 'none',
      currency: 'USD',
      timeContext: null,
    })

    expect(model.header).toBe('Mar 2026')
    expect(model.headerNote).toBeNull()
    expect(model.total).toBeNull()
    expect(model.rows.map((row) => [row.label, row.valueText, row.shareText])).toEqual([
      ['Enterprise', '$450', null],
      ['Starter', '$120', null],
      ['Pro', '—', null],
    ])
  })

  test('appends a Total row and segment shares on stacked charts', () => {
    const model = buildSeriesTooltip({
      entries: [
        { key: 's0', value: 24 },
        { key: 's1', value: 76 },
      ],
      series: SERIES.slice(0, 2),
      header: 'Mar 2026',
      stacking: 'stacked',
      currency: 'USD',
      timeContext: null,
    })

    expect(model.rows.map((row) => [row.label, row.valueText, row.shareText])).toEqual([
      ['Pro', '$76', '76%'],
      ['Starter', '$24', '24%'],
    ])
    expect(model.total).toEqual({ label: 'Total', valueText: '$100' })
  })

  test('omits stacked shares when any segment is negative while keeping the arithmetic Total', () => {
    const model = buildSeriesTooltip({
      entries: [
        { key: 's0', value: -20 },
        { key: 's1', value: 50 },
      ],
      series: SERIES.slice(0, 2),
      header: 'Mar 2026',
      stacking: 'stacked',
      currency: 'USD',
      timeContext: null,
    })

    expect(model.rows.map((row) => [row.label, row.shareText])).toEqual([
      ['Pro', null],
      ['Starter', null],
    ])
    expect(model.total).toEqual({ label: 'Total', valueText: '$30' })
  })

  test('shows normalized percentages without a redundant Total row for percent stacking', () => {
    const model = buildSeriesTooltip({
      entries: [
        { key: 's0', value: 10 },
        { key: 's1', value: 30 },
      ],
      series: SERIES.slice(0, 2),
      header: 'Mar 2026',
      stacking: 'percent',
      currency: 'USD',
      timeContext: null,
    })

    expect(model.total).toBeNull()
    expect(model.rows.map((row) => [row.label, row.valueText, row.shareText])).toEqual([
      ['Pro', '75%', null],
      ['Starter', '25%', null],
    ])
  })

  test('computes previous-bucket delta on single-series time charts and skips null gaps', () => {
    const rows = [
      { month: '2026-01-01', s0: 100 },
      { month: '2026-02-01', s0: 108.2 },
      { month: '2026-03-01', s0: null },
      { month: '2026-04-01', s0: 54.1 },
    ]
    const single = SERIES.slice(0, 1)

    const feb = buildSeriesTooltip({
      entries: [{ key: 's0', value: 108.2 }],
      series: single,
      header: 'Feb 2026',
      stacking: 'none',
      currency: 'USD',
      timeContext: { rows, xKey: 'month', rowIndex: 1, grain: 'month' },
    })
    expect(feb.headerNote).toBe('+8.2% vs Jan')

    const apr = buildSeriesTooltip({
      entries: [{ key: 's0', value: 54.1 }],
      series: single,
      header: 'Apr 2026',
      stacking: 'none',
      currency: 'USD',
      timeContext: { rows, xKey: 'month', rowIndex: 3, grain: 'month' },
    })
    expect(apr.headerNote).toBe('-50% vs Feb')
  })

  test('keeps the year in previous-bucket delta when crossing a year boundary', () => {
    const rows = [
      { month: '2025-12-01', s0: 100 },
      { month: '2026-01-01', s0: 120 },
    ]
    const jan = buildSeriesTooltip({
      entries: [{ key: 's0', value: 120 }],
      series: SERIES.slice(0, 1),
      header: 'Jan 2026',
      stacking: 'none',
      currency: 'USD',
      timeContext: { rows, xKey: 'month', rowIndex: 1, grain: 'month' },
    })
    expect(jan.headerNote).toBe('+20% vs Dec 2025')
  })

  test('skips previous-bucket delta on the first bucket, zero denominator, or stacked/multi-series charts', () => {
    const rows = [
      { month: '2026-01-01', s0: 0 },
      { month: '2026-02-01', s0: 50 },
    ]
    const single = SERIES.slice(0, 1)

    const first = buildSeriesTooltip({
      entries: [{ key: 's0', value: 0 }],
      series: single,
      header: 'Jan 2026',
      stacking: 'none',
      currency: 'USD',
      timeContext: { rows, xKey: 'month', rowIndex: 0, grain: 'month' },
    })
    expect(first.headerNote).toBeNull()

    const fromZero = buildSeriesTooltip({
      entries: [{ key: 's0', value: 50 }],
      series: single,
      header: 'Feb 2026',
      stacking: 'none',
      currency: 'USD',
      timeContext: { rows, xKey: 'month', rowIndex: 1, grain: 'month' },
    })
    expect(fromZero.headerNote).toBeNull()

    const stackedSingle = buildSeriesTooltip({
      entries: [{ key: 's0', value: 120 }],
      series: single,
      header: 'Feb 2026',
      stacking: 'stacked',
      currency: 'USD',
      timeContext: {
        rows: [
          { month: '2026-01-01', s0: 100 },
          { month: '2026-02-01', s0: 120 },
        ],
        xKey: 'month',
        rowIndex: 1,
        grain: 'month',
      },
    })
    expect(stackedSingle.headerNote).toBeNull()
  })

  test('never sums a right-axis line into a left-axis bar stack and formats Total with the stacked series style', () => {
    const singleBarCombo = buildSeriesTooltip({
      entries: [
        { key: 'rev', value: 500 },
        { key: 'deals', value: 5 },
      ],
      series: [
        {
          key: 'deals',
          label: 'Deals',
          color: 'var(--color-deals)',
          print: { format: 'number' },
          axis: 'right',
          mark: 'line',
        },
        {
          key: 'rev',
          label: 'Revenue',
          color: 'var(--color-rev)',
          print: { format: 'currency' },
          axis: 'left',
          mark: 'bar',
        },
      ],
      header: 'Mar 2026',
      stacking: 'stacked',
      currency: 'USD',
      timeContext: null,
    })

    expect(singleBarCombo.total).toBeNull()
    expect(singleBarCombo.rows.map((row) => [row.label, row.valueText, row.shareText])).toEqual([
      ['Revenue', '$500', null],
      ['Deals', '5', null],
    ])

    const multiBarCombo = buildSeriesTooltip({
      entries: [
        { key: 'deals', value: 5 },
        { key: 'new_rev', value: 300 },
        { key: 'exp_rev', value: 200 },
      ],
      series: [
        {
          key: 'deals',
          label: 'Deals',
          color: 'var(--color-deals)',
          print: { format: 'number' },
          axis: 'right',
          mark: 'line',
        },
        {
          key: 'new_rev',
          label: 'New',
          color: 'var(--color-new)',
          print: { format: 'currency' },
          axis: 'left',
          mark: 'bar',
        },
        {
          key: 'exp_rev',
          label: 'Expansion',
          color: 'var(--color-exp)',
          print: { format: 'currency' },
          axis: 'left',
          mark: 'bar',
        },
      ],
      header: 'Mar 2026',
      stacking: 'stacked',
      currency: 'USD',
      timeContext: null,
    })

    expect(multiBarCombo.total).toEqual({ label: 'Total', valueText: '$500' })
    expect(multiBarCombo.rows.map((row) => [row.label, row.valueText, row.shareText])).toEqual([
      ['New', '$300', '60%'],
      ['Expansion', '$200', '40%'],
      ['Deals', '5', null],
    ])
  })

  test('renders paired comparison date, value, signed absolute and percent change, and suppresses previous-bucket headerNote', () => {
    const rows = [
      { day: '2026-12-14', s0: 100 },
      { day: '2026-12-15', s0: 125 },
    ]
    const model = buildSeriesTooltip({
      entries: [
        { key: 's0', value: 125 },
        { key: '__cmp', value: 100 },
      ],
      series: SERIES.slice(0, 1),
      header: 'Dec 15',
      stacking: 'none',
      currency: 'USD',
      timeContext: { rows, xKey: 'day', rowIndex: 1, grain: 'day' },
      overlay: {
        comparisonKind: 'previous',
        comparisonPoint: {
          bucket: day('2026-12-15'),
          comparisonBucket: day('2026-11-15'),
          comparisonValue: 100,
          delta: 25,
          deltaPercent: 0.25,
          paceTail: false,
        },
        calculation: null,
        rawPoint: null,
      },
    })

    expect(model.header).toBe('Dec 15')
    expect(model.headerNote).toBeNull()
    expect(model.rows.map((row) => [row.label, row.valueText])).toEqual([['Starter', '$125']])
    expect(model.comparison).toEqual({
      label: 'Nov 15',
      valueText: '$100',
      deltaText: '+$25',
      deltaPercentText: '+25%',
      deltaTone: 'good',
      deltaDirection: 1,
      paceTail: false,
    })
  })

  test('shows raw bucket value under rolling average and handles pace-tail buckets with null current value', () => {
    const rolling = buildSeriesTooltip({
      entries: [
        { key: 's0', value: 150 },
        { key: '__raw', value: 210 },
      ],
      series: SERIES.slice(0, 1),
      header: 'Dec 15',
      stacking: 'none',
      currency: 'USD',
      timeContext: { rows: [{ day: '2026-12-15', s0: 150 }], xKey: 'day', rowIndex: 0, grain: 'day' },
      overlay: {
        comparisonKind: null,
        comparisonPoint: null,
        calculation: { kind: 'rolling', window: 7 },
        rawPoint: { bucket: day('2026-12-15'), value: 210 },
      },
    })
    expect(rolling.raw).toEqual({ label: 'Raw', valueText: '$210' })

    const paceTail = buildSeriesTooltip({
      entries: [{ key: '__cmp', value: 420 }],
      series: SERIES.slice(0, 1),
      header: 'Dec 25',
      stacking: 'none',
      currency: 'USD',
      timeContext: { rows: [{ day: '2026-12-25', s0: null }], xKey: 'day', rowIndex: 0, grain: 'day' },
      overlay: {
        comparisonKind: 'year_ago',
        comparisonPoint: {
          bucket: day('2026-12-25'),
          comparisonBucket: day('2025-12-25'),
          comparisonValue: 420,
          delta: null,
          deltaPercent: null,
          paceTail: true,
        },
        calculation: { kind: 'cumulative' },
        rawPoint: null,
      },
    })
    expect(paceTail.rows.map((row) => [row.label, row.valueText])).toEqual([['Starter', '—']])
    expect(paceTail.comparison).toEqual({
      label: 'Dec 25, 2025',
      valueText: '$420',
      deltaText: null,
      deltaPercentText: null,
      deltaTone: 'flat',
      deltaDirection: 0,
      paceTail: true,
    })
  })
})

describe('buildPieTooltip', () => {
  test('shows slice value and percentage of total when format is not percent', () => {
    const model = buildPieTooltip({
      entry: { key: 's0', value: 284 },
      series: { key: 's0', label: 'Direct', color: 'var(--color-s0)', print: { format: 'number' } },
      total: 1000,
      currency: 'USD',
    })

    expect(model.rows).toEqual([
      {
        key: 's0',
        label: 'Direct',
        color: 'var(--color-s0)',
        valueText: '284',
        shareText: '28.4%',
      },
    ])
  })

  test('omits percentage share when metric format is already percent or total is zero', () => {
    const alreadyPercent = buildPieTooltip({
      entry: { key: 's0', value: 0.42 },
      series: { key: 's0', label: 'Direct', color: 'var(--color-s0)', print: { format: 'percent' } },
      total: 1,
      currency: 'USD',
    })
    expect(alreadyPercent.rows[0]?.valueText).toBe('42%')
    expect(alreadyPercent.rows[0]?.shareText).toBeNull()

    const zeroTotal = buildPieTooltip({
      entry: { key: 's0', value: 0 },
      series: { key: 's0', label: 'Direct', color: 'var(--color-s0)', print: { format: 'number' } },
      total: 0,
      currency: 'USD',
    })
    expect(zeroTotal.rows[0]?.shareText).toBeNull()
  })
})
