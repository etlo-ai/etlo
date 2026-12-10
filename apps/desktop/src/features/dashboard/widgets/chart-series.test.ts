import { expect, test } from 'bun:test'
import type { WidgetDef } from '~/lib/engine'
import { chartSeries, leftAxisFloor, valueDomain, withSeriesInEffect, type Result } from './chart-series'

const result: Result = {
  columns: [
    { name: 'month', type: 'VARCHAR', kind: 'string' },
    { name: 'revenue', type: 'DOUBLE', kind: 'number' },
    { name: 'rate', type: 'DOUBLE', kind: 'number' },
  ],
  rows: [
    { month: '2026-01', revenue: 1200, rate: 0.31 },
    { month: '2026-02', revenue: 900, rate: 0.4 },
  ],
}

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'bar',
  sql: '',
  x: 'month',
  y: ['revenue', 'rate'],
  format: 'currency',
  ...overrides,
})

test('every series takes the widget type as its mark and the left axis', () => {
  const { series, axes } = chartSeries(widget({}), result, null)
  expect(series.map((s) => [s.key, s.mark, s.axis])).toEqual([
    ['s0', 'bar', 'left'],
    ['s1', 'bar', 'left'],
  ])
  expect(axes).toEqual({ left: { format: 'currency' }, right: null })
})

test('a column with a mark and a right axis is drawn as that mark on the right axis, in its own format', () => {
  const { series, axes, data } = chartSeries(
    widget({ columns: { rate: { mark: 'line', axis: 'right', format: 'percent', label: 'Win rate' } } }),
    result,
    null,
  )
  expect(series[1]).toMatchObject({
    key: 's1',
    label: 'Win rate',
    mark: 'line',
    axis: 'right',
    print: { format: 'percent' },
  })
  expect(axes).toEqual({ left: { format: 'currency' }, right: { format: 'percent' } })
  expect(data).toEqual([
    { month: '2026-01', s0: 1200, s1: 0.31 },
    { month: '2026-02', s0: 900, s1: 0.4 },
  ])
})

test('a line widget draws a bar-marked column as bars', () => {
  const { series } = chartSeries(
    widget({ type: 'line', columns: { revenue: { mark: 'bar' } } }),
    result,
    null,
  )
  expect(series.map((s) => s.mark)).toEqual(['bar', 'line'])
})

test('the left axis formats by the first series it carries', () => {
  const { axes } = chartSeries(
    widget({ columns: { revenue: { axis: 'right' }, rate: { format: 'percent' } } }),
    result,
    null,
  )
  expect(axes).toEqual({ left: { format: 'percent' }, right: { format: 'currency' } })
})

test('a stacked percent chart formats its left axis as percent whatever the series format', () => {
  const { axes } = chartSeries(widget({ stacked: 'percent' }), result, null)
  expect(axes.left).toEqual({ format: 'percent' })
})

test('a single-series stacked percent chart keeps the series format on its left axis', () => {
  const { axes } = chartSeries(widget({ y: 'revenue', stacked: 'percent' }), result, null)
  expect(axes.left).toEqual({ format: 'currency' })
})

test('long-format series all share the widget mark and the left axis', () => {
  const long: Result = {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'owner', type: 'VARCHAR', kind: 'string' },
      { name: 'won', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { month: '2026-01', owner: 'Ada', won: 1 },
      { month: '2026-01', owner: 'Bob', won: 2 },
    ],
  }
  const { series, axes } = chartSeries(widget({ type: 'line', y: 'won', series: 'owner' }), long, null)
  expect(series.map((s) => [s.name, s.mark, s.axis])).toEqual([
    ['Ada', 'line', 'left'],
    ['Bob', 'line', 'left'],
  ])
  expect(axes.right).toBeNull()
})

test('a series value sets its own format; the rest of how it prints is the y column’s', () => {
  const long: Result = {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'owner', type: 'VARCHAR', kind: 'string' },
      { name: 'won', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [{ month: '2026-01', owner: 'Ada', won: 1 }],
  }
  const priced = widget({ y: 'won', series: 'owner', decimals: 1, columns: { Ada: { format: 'percent' } } })
  expect(chartSeries(priced, long, null).series[0]!.print).toEqual({
    format: 'percent',
    decimals: 1,
    compact: undefined,
    unit: undefined,
  })
})

test('a value axis keeps a bound that was set, a max alone starting at the floor', () => {
  expect(valueDomain(undefined, 0)).toBeUndefined()
  expect(valueDomain({ max: 3_000_000 }, 0)).toEqual([0, 3_000_000])
  expect(valueDomain({ max: 100 }, -25)).toEqual([-25, 100])
  expect(valueDomain({ min: 10 }, -25)).toEqual([10, 'auto'])
  expect(valueDomain({ min: 0, max: 1 }, 0)).toEqual([0, 1])
})

test('a value axis that fits its data leaves the bound that was not set to the data', () => {
  expect(valueDomain(undefined, 'auto')).toBeUndefined()
  expect(valueDomain({ max: 100 }, 'auto')).toEqual(['auto', 100])
  expect(valueDomain({ min: 10 }, 'auto')).toEqual([10, 'auto'])
})

test("the left axis's floor is its lowest value, a stack's lowest sum below zero, and leaves the right axis out", () => {
  const lowRows = [
    { month: '2026-01', revenue: -40, rate: -300 },
    { month: '2026-02', revenue: 900, rate: 0.4 },
  ]
  const chart = chartSeries(
    widget({ columns: { rate: { axis: 'right' } } }),
    { ...result, rows: lowRows },
    null,
  )
  expect(leftAxisFloor(chart.data, chart.series, false)).toBe(-40)
  const stackRows = [{ month: '2026-01', revenue: -5, rate: -5 }]
  const stack = chartSeries(widget({}), { ...result, rows: stackRows }, null)
  expect(leftAxisFloor(stack.data, stack.series, true)).toBe(-10)
  expect(leftAxisFloor(stack.data, stack.series, false)).toBe(-5)
  const positive = chartSeries(widget({}), result, null)
  expect(leftAxisFloor(positive.data, positive.series, false)).toBe(0)
})

test('a column given a CSS color is drawn in exactly that color, and one given a palette color follows the theme', () => {
  const colored = (color: string) =>
    chartSeries(widget({ y: ['revenue'], columns: { revenue: { color } } }), result, null).series[0]?.color

  expect(colored('#ffeeaa')).toBe('#ffeeaa')
  expect(colored('hsl(200 50% 40%)')).toBe('hsl(200 50% 40%)')
  expect(colored('teal')).toBe('teal')
  expect(colored('chart-2')).toBe('var(--chart-2)')
})

test('a widget with breakdowns and no breakdown in effect draws as one series named for y, never "(none)"', () => {
  const unsplit: Result = {
    columns: [
      { name: 'bucket', type: 'TIMESTAMP', kind: 'timestamp' },
      { name: 'split', type: 'VARCHAR', kind: 'string' },
      { name: 'net_revenue', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { bucket: '2026-01-01', split: null, net_revenue: 300 },
      { bucket: '2026-02-01', split: null, net_revenue: 450 },
    ],
  }
  const declared = widget({
    type: 'bar',
    x: 'bucket',
    y: 'net_revenue',
    series: 'split',
    breakdowns: [{ column: 'plan' }, { column: 'region' }],
  })
  const { series, data } = chartSeries(declared, unsplit, null)
  expect(series).toHaveLength(1)
  expect(series[0]).toMatchObject({ key: 's0', label: 'Net revenue' })
  expect(series[0]!.name).toBeUndefined()
  expect(data).toEqual([
    { bucket: '2026-01-01', s0: 300 },
    { bucket: '2026-02-01', s0: 450 },
  ])

  const customLabel = chartSeries(
    { ...declared, columns: { net_revenue: { label: 'Revenue' } } },
    unsplit,
    null,
  )
  expect(customLabel.series[0]!.label).toBe('Revenue')
})

test('an active breakdown keeps null values as "(none)" with raw value null, distinct from literal "(none)"', () => {
  const withNullAndLiteral: Result = {
    columns: [
      { name: 'bucket', type: 'VARCHAR', kind: 'string' },
      { name: 'split', type: 'VARCHAR', kind: 'string' },
      { name: 'revenue', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { bucket: '2026-01', split: null, revenue: 100 },
      { bucket: '2026-01', split: '(none)', revenue: 200 },
      { bucket: '2026-01', split: 'web', revenue: 300 },
    ],
  }
  const declared = widget({
    type: 'bar',
    x: 'bucket',
    y: 'revenue',
    series: 'split',
    breakdowns: [{ column: 'channel' }],
    breakdown: 'channel',
  })
  const { series, data } = chartSeries(declared, withNullAndLiteral, 'channel')
  expect(series.map((s) => [s.label, s.value])).toEqual([
    ['(none)', null],
    ['(none)', '(none)'],
    ['web', 'web'],
  ])
  expect(data).toEqual([{ bucket: '2026-01', s0: 100, s1: 200, s2: 300 }])
})

test('a widget without breakdowns still splits by series even when breakdown is null', () => {
  const long: Result = {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'owner', type: 'VARCHAR', kind: 'string' },
      { name: 'won', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { month: '2026-01', owner: 'Ada', won: 1 },
      { month: '2026-01', owner: 'Bob', won: 2 },
    ],
  }
  const { series } = chartSeries(widget({ type: 'line', y: 'won', series: 'owner' }), long, null)
  expect(series.map((s) => [s.label, s.value])).toEqual([
    ['Ada', 'Ada'],
    ['Bob', 'Bob'],
  ])
})

test('a renderer that reads series off the widget is handed none while no declared breakdown is in effect', () => {
  const declared = widget({ y: 'won', series: 'split', breakdowns: [{ column: 'owner' }] })
  expect(withSeriesInEffect(declared, null).series).toBeUndefined()
  expect(withSeriesInEffect(declared, 'owner')).toBe(declared)
  const plain = widget({ y: 'won', series: 'owner' })
  expect(withSeriesInEffect(plain, null)).toBe(plain)
})

test('chartSeries applies syncedColors with per-widget columns.<key>.color taking precedence', () => {
  const synced = new Map<string, string>([
    ['Ada', 'chart-4'],
    ['Bob', '#123456'],
    ['revenue', 'chart-3'],
    ['cost', 'chart-5'],
  ])
  const long: Result = {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'owner', type: 'VARCHAR', kind: 'string' },
      { name: 'won', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { month: '2026-01', owner: 'Ada', won: 1 },
      { month: '2026-01', owner: 'Bob', won: 2 },
      { month: '2026-01', owner: 'Cy', won: 3 },
    ],
  }
  const longOut = chartSeries(
    widget({ type: 'line', y: 'won', series: 'owner', columns: { Ada: { color: 'chart-2' } } }),
    long,
    null,
    synced,
  )
  expect(longOut.series.map((s) => s.color)).toEqual(['var(--chart-2)', '#123456', 'var(--chart-3)'])

  const wideOut = chartSeries(
    widget({ y: ['revenue', 'cost'], columns: { cost: { color: 'teal' } } }),
    result,
    null,
    synced,
  )
  expect(wideOut.series.map((s) => s.color)).toEqual(['var(--chart-3)', 'teal'])
})

test('carries dashed from column config on wide and long series', () => {
  const wide = chartSeries(widget({ type: 'line', columns: { rate: { dashed: true } } }), result, null)
  expect(wide.series.map((s) => s.dashed)).toEqual([undefined, true])

  const long: Result = {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'owner', type: 'VARCHAR', kind: 'string' },
      { name: 'won', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { month: '2026-01', owner: 'Ada', won: 1 },
      { month: '2026-01', owner: 'Bob', won: 2 },
    ],
  }
  const split = chartSeries(
    widget({ type: 'area', y: 'won', series: 'owner', columns: { Bob: { dashed: true } } }),
    long,
    null,
  )
  expect(split.series.map((s) => [s.name, s.dashed])).toEqual([
    ['Ada', undefined],
    ['Bob', true],
  ])
})

test('missing: zero replaces null and undefined series cells with 0 on line and area charts only', () => {
  const sparse: Result = {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'revenue', type: 'DOUBLE', kind: 'number' },
      { name: 'rate', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { month: '2026-01', revenue: 100, rate: null },
      { month: '2026-02', revenue: null, rate: 0.4 },
    ],
  }
  const lineZero = chartSeries(widget({ type: 'line', missing: 'zero' }), sparse, null)
  expect(lineZero.data).toEqual([
    { month: '2026-01', s0: 100, s1: 0 },
    { month: '2026-02', s0: 0, s1: 0.4 },
  ])

  const barUnchanged = chartSeries(widget({ type: 'bar', missing: 'zero' }), sparse, null)
  expect(barUnchanged.data).toEqual([
    { month: '2026-01', s0: 100, s1: null },
    { month: '2026-02', s0: null, s1: 0.4 },
  ])

  const longSparse: Result = {
    columns: [
      { name: 'month', type: 'VARCHAR', kind: 'string' },
      { name: 'owner', type: 'VARCHAR', kind: 'string' },
      { name: 'won', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { month: '2026-01', owner: 'Ada', won: 10 },
      { month: '2026-02', owner: 'Bob', won: 20 },
    ],
  }
  const areaZero = chartSeries(
    widget({ type: 'area', y: 'won', series: 'owner', missing: 'zero' }),
    longSparse,
    null,
  )
  expect(areaZero.data).toEqual([
    { month: '2026-01', s0: 10, s1: 0 },
    { month: '2026-02', s0: 0, s1: 20 },
  ])
})
