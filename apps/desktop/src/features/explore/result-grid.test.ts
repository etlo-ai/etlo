import { describe, expect, test } from 'bun:test'
import { parseDay, type Day } from '@etlo/calendar'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { resultGrid } from '~/features/explore/result-grid'
import type { ExploreComparisonData, ExploreRawPoint, SortSpec, WidgetDef } from '~/lib/engine'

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
    { bucket: '2025-12-01', split: 'Pro', revenue: 10 },
    { bucket: '2025-12-01', split: 'Free', revenue: 4 },
    { bucket: '2026-01-01', split: 'Pro', revenue: 3 },
    { bucket: '2026-04-01', split: 'Free', revenue: 9 },
  ],
}

const shown = (overrides: Partial<Parameters<typeof resultGrid>[0]> = {}) =>
  resultGrid({
    widget,
    result,
    breakdown: 'plan',
    grain: 'month',
    currency: 'EUR',
    sort: [],
    comparisonData: null,
    calculation: null,
    rawSeries: null,
    ...overrides,
  })

const sortedBy = (column: string, desc = false): SortSpec[] => [{ column, desc }]

describe('the result under an explored widget', () => {
  test('with a breakdown in effect is a row per bucket and a column per series, printed as the widget prints', () => {
    const grid = shown()
    expect(grid.columns.map((column) => column.name)).toEqual(['Month', 'Pro', 'Free'])
    expect(grid.columns[1]?.print).toMatchObject({ format: 'currency', currency: 'EUR' })
    expect(grid.rows).toEqual([
      { Month: 'Dec 2025', Pro: 10, Free: 4 },
      { Month: 'Jan 2026', Pro: 3, Free: null },
      { Month: 'Apr 2026', Pro: null, Free: 9 },
    ])
  })

  test('keeps the bucket column apart from a series that has its name', () => {
    const rows = [
      { bucket: '2025-12-01', split: 'Month', revenue: 10 },
      { bucket: '2025-12-01', split: 'Year', revenue: 4 },
    ]
    const grid = shown({ result: { ...result, rows } })
    expect(grid.columns.map((column) => column.name)).toEqual(['Month (x axis)', 'Month', 'Year'])
    expect(grid.rows).toEqual([{ 'Month (x axis)': 'Dec 2025', Month: 10, Year: 4 }])
  })

  test('sorts its buckets by when they are, not by how their labels spell', () => {
    const newestFirst = shown({ sort: sortedBy('Month', true) })
    expect(newestFirst.rows.map((row) => row.Month)).toEqual(['Apr 2026', 'Jan 2026', 'Dec 2025'])
  })

  test('sorts by a series with the buckets that have no value last', () => {
    expect(shown({ sort: sortedBy('Pro') }).rows.map((row) => row.Pro)).toEqual([3, 10, null])
  })

  test('without a breakdown in effect is the rows as answered, its measure printed as the widget prints', () => {
    const grid = shown({ breakdown: null })
    expect(grid.columns.map((column) => [column.name, column.print?.format])).toEqual([
      ['bucket', undefined],
      ['split', undefined],
      ['revenue', 'currency'],
    ])
    expect(grid.rows).toEqual(result.rows)
  })

  test('drawn as a pivot is the rows as answered, so the result is not the pivot twice', () => {
    expect(shown({ widget: { ...widget, type: 'pivot' } }).rows).toEqual(result.rows)
  })

  test('drawn as a cohort or a scatter is the rows as answered: a matrix once, and a row per point', () => {
    expect(shown({ widget: { ...widget, type: 'cohort' } }).rows).toEqual(result.rows)
    expect(shown({ widget: { ...widget, type: 'scatter' } }).rows).toEqual(result.rows)
  })

  test('of a KPI prints every number as the KPI does', () => {
    const kpi: WidgetDef = { id: 'won', title: 'Won', type: 'kpi', sql: 'select 1', format: 'currency' }
    const answered: Result = {
      columns: [
        { name: 'value', type: 'DOUBLE', kind: 'number' },
        { name: 'previous', type: 'DOUBLE', kind: 'number' },
      ],
      rows: [{ value: 28, previous: 4 }],
    }
    const grid = shown({ widget: kpi, result: answered, breakdown: null, grain: null })
    expect(grid.columns.map((column) => column.print?.format)).toEqual(['currency', 'currency'])
  })

  test('tracks original chart row indices across sorts for bidirectional hover', () => {
    const sorted = shown({ sort: sortedBy('Month', true) })
    expect(sorted.rowIndices).toEqual([2, 1, 0])
  })
})

describe('adapted result table columns for comparison and rolling average', () => {
  const dailyWidget: WidgetDef = {
    id: 'daily-revenue',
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
      { day: '2026-12-01', revenue: 100 },
      { day: '2026-12-02', revenue: 230 },
      { day: '2026-12-03', revenue: null },
    ],
  }

  const comparisonData: ExploreComparisonData = {
    kind: 'previous',
    period: { first: day('2026-11-01'), last: day('2026-11-02') },
    fullPeriod: { first: day('2026-11-01'), last: day('2026-11-03') },
    paceTarget: 310,
    points: [
      {
        bucket: day('2026-12-01'),
        comparisonBucket: day('2026-11-01'),
        comparisonValue: 90,
        delta: 10,
        deltaPercent: 10 / 90,
        paceTail: false,
      },
      {
        bucket: day('2026-12-02'),
        comparisonBucket: day('2026-11-02'),
        comparisonValue: 200,
        delta: 30,
        deltaPercent: 0.15,
        paceTail: false,
      },
      {
        bucket: day('2026-12-03'),
        comparisonBucket: day('2026-11-03'),
        comparisonValue: 310,
        delta: null,
        deltaPercent: null,
        paceTail: true,
      },
    ],
  }

  const rawSeries: ExploreRawPoint[] = [
    { bucket: day('2026-12-01'), value: 95 },
    { bucket: day('2026-12-02'), value: 250 },
    { bucket: day('2026-12-03'), value: 180 },
  ]

  test('under Comparison shows Bucket | Metric | Comparison | Δ | Δ % with paired prior dates and lockstep sorting', () => {
    const grid = resultGrid({
      widget: dailyWidget,
      result: dailyResult,
      breakdown: null,
      grain: 'day',
      currency: 'USD',
      sort: [],
      comparisonData,
      calculation: { kind: 'cumulative' },
      rawSeries: null,
    })

    expect(grid.columns.map((column) => column.name)).toEqual([
      'Day',
      'Revenue',
      'Previous period',
      'Δ',
      'Δ %',
    ])
    expect(grid.columns[0]?.mono).toBe(true)
    expect(grid.columns[3]).toMatchObject({
      kind: 'number',
      signed: true,
      deltaTone: 'higher_good',
      emptyText: '—',
    })
    expect(grid.columns[4]).toMatchObject({
      kind: 'number',
      signed: true,
      deltaTone: 'higher_good',
      print: { format: 'percent' },
      emptyText: '—',
    })
    expect(grid.rows).toEqual([
      { Day: 'Dec 1', Revenue: 100, 'Previous period': 90, Δ: 10, 'Δ %': 10 / 90 },
      { Day: 'Dec 2', Revenue: 230, 'Previous period': 200, Δ: 30, 'Δ %': 0.15 },
      { Day: 'Dec 3', Revenue: null, 'Previous period': 310, Δ: null, 'Δ %': null },
    ])
    expect(grid.cellNotes['Previous period']).toEqual(['Nov 1', 'Nov 2', 'Nov 3'])
    expect(grid.rowIndices).toEqual([0, 1, 2])

    const byDeltaDesc = resultGrid({
      widget: dailyWidget,
      result: dailyResult,
      breakdown: null,
      grain: 'day',
      currency: 'USD',
      sort: sortedBy('Δ', true),
      comparisonData,
      calculation: { kind: 'cumulative' },
      rawSeries: null,
    })
    expect(byDeltaDesc.rows.map((row) => row.Day)).toEqual(['Dec 2', 'Dec 1', 'Dec 3'])
    expect(byDeltaDesc.cellNotes['Previous period']).toEqual(['Nov 2', 'Nov 1', 'Nov 3'])
    expect(byDeltaDesc.rowIndices).toEqual([1, 0, 2])
  })

  test('under Comparison on a percent metric formats Δ as percentage points and omits Δ %', () => {
    const rateWidget: WidgetDef = {
      ...dailyWidget,
      y: 'rate',
      format: 'percent',
      lowerIsBetter: true,
    }
    const rateResult: Result = {
      columns: [
        { name: 'day', type: 'DATE', kind: 'date' },
        { name: 'rate', type: 'DOUBLE', kind: 'number' },
      ],
      rows: [{ day: '2026-12-01', rate: 0.12 }],
    }
    const rateComparison: ExploreComparisonData = {
      kind: 'year_ago',
      period: { first: day('2025-12-01'), last: day('2025-12-01') },
      fullPeriod: null,
      paceTarget: null,
      points: [
        {
          bucket: day('2026-12-01'),
          comparisonBucket: day('2025-12-01'),
          comparisonValue: 0.1,
          delta: 0.02,
          deltaPercent: 0.2,
          paceTail: false,
        },
      ],
    }

    const grid = resultGrid({
      widget: rateWidget,
      result: rateResult,
      breakdown: null,
      grain: 'day',
      currency: 'USD',
      sort: [],
      comparisonData: rateComparison,
      calculation: null,
      rawSeries: null,
    })

    expect(grid.columns.map((column) => column.name)).toEqual(['Day', 'Rate', 'Last year', 'Δ'])
    expect(grid.columns[3]).toMatchObject({
      signed: true,
      points: true,
      deltaTone: 'lower_good',
    })
    expect(grid.cellNotes['Last year']).toEqual(['Dec 1, 2025'])
  })

  test('under Rolling average without Comparison includes the muted Raw column beside the smoothed column', () => {
    const grid = resultGrid({
      widget: dailyWidget,
      result: dailyResult,
      breakdown: null,
      grain: 'day',
      currency: 'USD',
      sort: [],
      comparisonData: null,
      calculation: { kind: 'rolling', window: 7 },
      rawSeries,
    })

    expect(grid.columns.map((column) => column.name)).toEqual(['Day', 'Revenue', 'Raw'])
    expect(grid.columns[2]).toMatchObject({
      kind: 'number',
      muted: true,
      print: { format: 'currency', currency: 'USD' },
      emptyText: '—',
    })
    expect(grid.rows).toEqual([
      { Day: 'Dec 1', Revenue: 100, Raw: 95 },
      { Day: 'Dec 2', Revenue: 230, Raw: 250 },
      { Day: 'Dec 3', Revenue: null, Raw: 180 },
    ])
  })

  test('under Rolling average with Comparison includes both Raw and Comparison delta columns', () => {
    const grid = resultGrid({
      widget: dailyWidget,
      result: dailyResult,
      breakdown: null,
      grain: 'day',
      currency: 'USD',
      sort: [],
      comparisonData,
      calculation: { kind: 'rolling', window: 7 },
      rawSeries,
    })

    expect(grid.columns.map((column) => column.name)).toEqual([
      'Day',
      'Revenue',
      'Raw',
      'Previous period',
      'Δ',
      'Δ %',
    ])
    expect(grid.columns[2]?.muted).toBe(true)
    expect(grid.rows[0]).toEqual({
      Day: 'Dec 1',
      Revenue: 100,
      Raw: 95,
      'Previous period': 90,
      Δ: 10,
      'Δ %': 10 / 90,
    })
  })

  test('infers omitted x and y on single-series time widgets for adapted Comparison and Rolling columns (SP2)', () => {
    const inferredWidget: WidgetDef = {
      id: 'inferred',
      title: 'Revenue',
      type: 'line',
      sql: 'select day, revenue from sales',
      format: 'currency',
    }
    const grid = resultGrid({
      widget: inferredWidget,
      result: dailyResult,
      breakdown: null,
      grain: 'day',
      currency: 'USD',
      sort: [],
      comparisonData,
      calculation: { kind: 'rolling', window: 7 },
      rawSeries,
    })

    expect(grid.columns.map((column) => column.name)).toEqual([
      'Day',
      'Revenue',
      'Raw',
      'Previous period',
      'Δ',
      'Δ %',
    ])
  })

  test('picks the numeric metric column when y is omitted and a non-numeric column precedes it', () => {
    const inferredWidget: WidgetDef = {
      id: 'inferred_with_label',
      title: 'Revenue',
      type: 'line',
      sql: 'select day, label, revenue from sales',
      format: 'currency',
    }
    const grid = resultGrid({
      widget: inferredWidget,
      result: {
        columns: [
          { name: 'day', type: 'DATE', kind: 'date' },
          { name: 'label', type: 'VARCHAR', kind: 'string' },
          { name: 'revenue', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { day: '2026-12-01', label: 'a', revenue: 100 },
          { day: '2026-12-02', label: 'b', revenue: 150 },
        ],
      },
      breakdown: null,
      grain: 'day',
      currency: 'USD',
      sort: [],
      comparisonData,
      calculation: null,
      rawSeries: null,
    })

    expect(grid.columns.map((column) => column.name)).toEqual([
      'Day',
      'Revenue',
      'Previous period',
      'Δ',
      'Δ %',
    ])
    expect(grid.rows[0]?.Revenue).toBe(100)
  })
})
