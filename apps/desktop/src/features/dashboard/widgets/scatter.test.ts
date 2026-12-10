import { describe, expect, test } from 'bun:test'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import type { WidgetDef } from '~/lib/engine'
import {
  DOT_R,
  MAX_BUBBLE_R,
  MAX_POINT_LABELS,
  MIN_DOT_R,
  placePointLabels,
  scatterMeasures,
  scatterPick,
  scatterPlot,
  scatterTooltip,
  type DrawnPoint,
  type LabelRoom,
  type ScatterPoint,
} from './scatter'

const widget = (overrides: Partial<WidgetDef> = {}): WidgetDef => ({
  id: 'deal_scatter',
  title: 'Deal size against days to close',
  type: 'scatter',
  x: 'days_to_close',
  y: 'amount',
  sql: '',
  ...overrides,
})

function result(rows: Result['rows']): Result {
  return {
    columns: [
      { name: 'company', type: 'VARCHAR', kind: 'string' },
      { name: 'segment', type: 'VARCHAR', kind: 'string' },
      { name: 'days_to_close', type: 'DOUBLE', kind: 'number' },
      { name: 'amount', type: 'DOUBLE', kind: 'number' },
      { name: 'seats', type: 'BIGINT', kind: 'number' },
    ],
    rows,
  }
}

const deals = [
  { company: 'Acme', segment: 'Enterprise', days_to_close: 90, amount: 120_000, seats: 400 },
  { company: 'Birch', segment: 'SMB', days_to_close: 21, amount: 8000, seats: 25 },
  { company: 'Cobalt', segment: 'Enterprise', days_to_close: 64, amount: 75_000, seats: 100 },
  { company: 'Dune', segment: null, days_to_close: 30, amount: 12_000, seats: 0 },
]

const pointsOf = (plot: ReturnType<typeof scatterPlot>) => plot.series.flatMap((series) => series.points)

describe('scatterPlot', () => {
  test('without a split, every row is a dot of one series in the first palette color, in query order', () => {
    const plot = scatterPlot(widget(), result(deals))
    expect(plot.series).toHaveLength(1)
    const [series] = plot.series
    expect({
      key: series!.key,
      label: series!.label,
      color: series!.color,
      name: series!.name,
    }).toStrictEqual({
      key: 's0',
      label: 'Amount',
      color: 'var(--chart-1)',
      name: undefined,
    })
    expect(series!.points.map((point) => [point.row, point.x, point.y])).toEqual([
      [0, 90, 120_000],
      [1, 21, 8000],
      [2, 64, 75_000],
      [3, 30, 12_000],
    ])
    expect(series!.points.map((point) => point.radius)).toEqual([DOT_R, DOT_R, DOT_R, DOT_R])
    expect(plot.split).toBeNull()
    expect(plot.size).toBeNull()
  })

  test("the lone series takes the y column's color", () => {
    const colored = widget({ columns: { amount: { color: 'chart-3' } } })
    expect(scatterPlot(colored, result(deals)).series[0]!.color).toBe('var(--chart-3)')
  })

  test('a split groups rows by value in the order they first appear, each with its own label and color', () => {
    const split = widget({
      series: 'segment',
      columns: { Enterprise: { label: 'Large accounts' }, SMB: { color: 'chart-4' } },
    })
    const plot = scatterPlot(split, result(deals))
    expect(plot.series.map(({ key, label, color, name }) => ({ key, label, color, name }))).toEqual([
      { key: 's0', label: 'Large accounts', color: 'var(--chart-1)', name: 'Enterprise' },
      { key: 's1', label: 'SMB', color: 'var(--chart-4)', name: 'SMB' },
      { key: 's2', label: '(none)', color: 'var(--chart-3)', name: '(none)' },
    ])
    expect(plot.series.map((series) => series.points.map((point) => point.row))).toEqual([[0, 2], [1], [3]])
    expect(plot.split).toEqual({ column: 'segment', label: 'Segment' })
  })

  test('a row whose x or y is not a finite number is left out', () => {
    const plot = scatterPlot(
      widget(),
      result([
        { days_to_close: 10, amount: 100 },
        { days_to_close: null, amount: 100 },
        { days_to_close: 10, amount: null },
        { days_to_close: Number.NaN, amount: 100 },
        { days_to_close: 10, amount: Number.POSITIVE_INFINITY },
        { days_to_close: '10', amount: 100 },
        { days_to_close: 0, amount: 0 },
      ]),
    )
    expect(pointsOf(plot).map((point) => point.row)).toEqual([0, 6])
  })

  test('a split whose rows are all left out draws no series', () => {
    const plot = scatterPlot(widget({ series: 'segment' }), result([{ segment: 'SMB', amount: 1 }]))
    expect(plot.series).toEqual([])
  })

  test("a bubble's area follows its size: the radius grows with the square root, from the largest down", () => {
    const plot = scatterPlot(widget({ size: 'seats' }), result(deals))
    const radius = Object.fromEntries(pointsOf(plot).map((point) => [point.row, point.radius]))
    expect(radius[0]).toBe(MAX_BUBBLE_R)
    expect(radius[2]).toBe(MAX_BUBBLE_R / 2)
    expect(radius[1]).toBe(MAX_BUBBLE_R / 4)
    expect(radius[3]).toBe(MIN_DOT_R)
  })

  test('no bubble is smaller than the smallest dot, whatever its size', () => {
    const plot = scatterPlot(
      widget({ size: 'seats' }),
      result([
        { days_to_close: 1, amount: 1, seats: 10_000 },
        { days_to_close: 2, amount: 2, seats: 1 },
        { days_to_close: 3, amount: 3, seats: -50 },
      ]),
    )
    expect(pointsOf(plot).map((point) => point.radius)).toEqual([MAX_BUBBLE_R, MIN_DOT_R, MIN_DOT_R])
  })

  test('sizes that are all the same, or a point without one, draw the plain dot', () => {
    const same = scatterPlot(
      widget({ size: 'seats' }),
      result([
        { days_to_close: 1, amount: 1, seats: 50 },
        { days_to_close: 2, amount: 2, seats: 50 },
      ]),
    )
    expect(pointsOf(same).map((point) => point.radius)).toEqual([DOT_R, DOT_R])

    const missing = scatterPlot(
      widget({ size: 'seats' }),
      result([
        { days_to_close: 1, amount: 1, seats: 400 },
        { days_to_close: 2, amount: 2, seats: null },
        { days_to_close: 3, amount: 3, seats: 100 },
      ]),
    )
    expect(pointsOf(missing).map((point) => [point.row, point.size, point.radius])).toEqual([
      [0, 400, MAX_BUBBLE_R],
      [2, 100, MAX_BUBBLE_R / 2],
      [1, null, DOT_R],
    ])
  })

  test('larger bubbles are drawn first, so a small one is never hidden behind them', () => {
    const plot = scatterPlot(widget({ size: 'seats' }), result(deals))
    expect(plot.series[0]!.points.map((point) => point.row)).toEqual([0, 2, 1, 3])
  })

  test('each axis is titled by its column label, falling back to the column name', () => {
    const labelled = widget({ size: 'seats', columns: { days_to_close: { label: 'Sales cycle (days)' } } })
    const plot = scatterPlot(labelled, result(deals))
    expect([plot.x.label, plot.y.label, plot.size?.label]).toEqual(['Sales cycle (days)', 'Amount', 'Seats'])
    expect([plot.x.column, plot.y.column, plot.size?.column]).toEqual(['days_to_close', 'amount', 'seats'])
  })

  test("the widget's number format is the y axis's; x and size print plain unless they set their own", () => {
    const priced = widget({
      size: 'seats',
      format: 'currency',
      decimals: 0,
      columns: { seats: { unit: 'seats' }, amount: { compact: true } },
    })
    const plot = scatterPlot(priced, result(deals))
    expect(plot.y.print).toStrictEqual({ format: 'currency', decimals: 0, compact: true, unit: undefined })
    expect(plot.x.print).toStrictEqual({
      format: undefined,
      decimals: undefined,
      compact: undefined,
      unit: undefined,
    })
    expect(plot.size?.print).toStrictEqual({
      format: undefined,
      decimals: undefined,
      compact: undefined,
      unit: 'seats',
    })
  })

  test('a point carries the text of its label column, and none where the column is unset or empty', () => {
    expect(pointsOf(scatterPlot(widget(), result(deals))).map((point) => point.label)).toEqual([
      null,
      null,
      null,
      null,
    ])
    const named = scatterPlot(
      widget({ label: 'company' }),
      result([
        { company: 'Acme', days_to_close: 1, amount: 1 },
        { company: null, days_to_close: 2, amount: 2 },
        { company: 42, days_to_close: 3, amount: 3 },
      ]),
    )
    expect(pointsOf(named).map((point) => point.label)).toEqual(['Acme', null, '42'])
  })

  test('labels are printed only when asked for and a label column is set', () => {
    const printed = (overrides: Partial<WidgetDef>) =>
      pointsOf(scatterPlot(widget(overrides), result(deals))).map((point) => point.labelled)
    expect(printed({ label: 'company', labels: true })).toEqual([true, true, true, true])
    expect(printed({ label: 'company' })).toEqual([false, false, false, false])
    expect(printed({ labels: true })).toEqual([false, false, false, false])
  })

  test(`at most ${MAX_POINT_LABELS} points print their label: the first rows, or the largest bubbles`, () => {
    const many = Array.from({ length: MAX_POINT_LABELS + 5 }, (_, i) => ({
      company: `C${i}`,
      days_to_close: i,
      amount: i,
      seats: i + 1,
    }))
    const inOrder = scatterPlot(widget({ label: 'company', labels: true }), result(many))
    const labelledRows = (plot: ReturnType<typeof scatterPlot>) =>
      pointsOf(plot)
        .filter((point) => point.labelled)
        .map((point) => point.row)
        .sort((a, b) => a - b)
    expect(labelledRows(inOrder)).toEqual(Array.from({ length: MAX_POINT_LABELS }, (_, i) => i))

    const bySize = scatterPlot(widget({ label: 'company', labels: true, size: 'seats' }), result(many))
    expect(labelledRows(bySize)).toEqual(Array.from({ length: MAX_POINT_LABELS }, (_, i) => i + 5))
  })

  test('scatterPlot applies syncedColors for split and lone series with per-widget color taking precedence', () => {
    const synced = new Map<string, string>([
      ['Enterprise', 'chart-4'],
      ['SMB', 'chart-5'],
      ['amount', 'chart-3'],
    ])
    const split = scatterPlot(
      widget({ series: 'segment', columns: { Enterprise: { color: '#ef4444' } } }),
      result(deals),
      synced,
    )
    expect(split.series.map((s) => [s.name, s.color])).toEqual([
      ['Enterprise', '#ef4444'],
      ['SMB', 'var(--chart-5)'],
      ['(none)', 'var(--chart-3)'],
    ])

    const lone = scatterPlot(widget(), result(deals), synced)
    expect(lone.series[0]?.color).toBe('var(--chart-3)')
  })
})

describe('scatterMeasures', () => {
  test('a scatter measures its x axis, its y axis and, when set, its bubble size', () => {
    expect(scatterMeasures(widget())).toEqual(['days_to_close', 'amount'])
    expect(scatterMeasures(widget({ size: 'seats' }))).toEqual(['days_to_close', 'amount', 'seats'])
    expect(scatterMeasures(widget({ x: undefined, y: undefined }))).toEqual([])
  })
})

describe('placePointLabels', () => {
  const room: LabelRoom = {
    bounds: { x: 0, y: 0, width: 300, height: 200 },
    textWidthPx: (text) => text.length * 6,
    lineHeightPx: 12,
    gapPx: 4,
  }
  const drawn = (
    cx: number,
    cy: number,
    label: string | null,
    overrides: Partial<ScatterPoint> = {},
  ): DrawnPoint => ({
    cx,
    cy,
    point: { row: 0, x: 0, y: 0, size: null, radius: 5, label, labelled: label !== null, ...overrides },
  })
  const placed = (points: DrawnPoint[]) =>
    placePointLabels(points, room).map(({ point, x, y, anchor }) => ({ text: point.label, x, y, anchor }))

  test('a label sits to the right of its point, clear of the dot', () => {
    expect(placed([drawn(100, 100, 'Acme')])).toEqual([{ text: 'Acme', x: 109, y: 100, anchor: 'start' }])
  })

  test('a label with no room on the right goes to the left, then above, then below', () => {
    expect(placed([drawn(290, 100, 'Acme')])).toEqual([{ text: 'Acme', x: 281, y: 100, anchor: 'end' }])
    const boxedIn = [drawn(100, 100, 'Acme'), drawn(120, 100, null), drawn(80, 100, null)]
    expect(placed(boxedIn)).toEqual([{ text: 'Acme', x: 100, y: 85, anchor: 'middle' }])
    const underTheTop = [drawn(100, 10, 'Acme'), drawn(120, 10, null), drawn(80, 10, null)]
    expect(placed(underTheTop)).toEqual([{ text: 'Acme', x: 100, y: 25, anchor: 'middle' }])
  })

  test('a label never covers another point or another label', () => {
    const neighbours = [drawn(100, 100, 'Acme'), drawn(102, 104, 'Birch')]
    expect(placed(neighbours)).toEqual([
      { text: 'Acme', x: 109, y: 100, anchor: 'start' },
      { text: 'Birch', x: 93, y: 104, anchor: 'end' },
    ])
  })

  test('a point with no clear side keeps its label for the tooltip', () => {
    const crowd = [
      drawn(100, 100, 'Acme'),
      drawn(120, 100, null),
      drawn(80, 100, null),
      drawn(100, 85, null),
      drawn(100, 115, null),
    ]
    expect(placed(crowd)).toEqual([])
  })

  test('the largest bubbles are placed first; a point that prints no label only stands in the way', () => {
    const points = [
      drawn(100, 100, 'Small', { radius: 5 }),
      drawn(104, 100, 'Large', { radius: 12 }),
      drawn(200, 50, 'Quiet', { labelled: false }),
    ]
    expect(placed(points).map((label) => label.text)).toEqual(['Large', 'Small'])
  })
})

describe('scatterTooltip', () => {
  const sized = widget({ series: 'segment', size: 'seats', label: 'company', format: 'currency' })

  test('a labelled point is headed by its label, then its x, y, size and the series it belongs to', () => {
    const plot = scatterPlot(sized, result(deals))
    const series = plot.series[0]!
    expect(scatterTooltip(plot, series, series.points[0]!, 'EUR')).toEqual({
      header: 'Acme',
      color: 'var(--chart-1)',
      rows: [
        { label: 'Days to close', valueText: '90' },
        { label: 'Amount', valueText: '€120,000' },
        { label: 'Seats', valueText: '400' },
        { label: 'Segment', valueText: 'Enterprise' },
      ],
    })
  })

  test('without a label the series heads the tooltip, and is not repeated as a row', () => {
    const plot = scatterPlot({ ...sized, label: undefined }, result(deals))
    const series = plot.series[1]!
    expect(scatterTooltip(plot, series, series.points[0]!)).toEqual({
      header: 'SMB',
      color: 'var(--chart-2)',
      rows: [
        { label: 'Days to close', valueText: '21' },
        { label: 'Amount', valueText: '$8,000' },
        { label: 'Seats', valueText: '25' },
      ],
    })
  })

  test('a plain scatter has no header and no size row; a point without a size leaves the row out', () => {
    const plain = scatterPlot(widget(), result(deals))
    expect(scatterTooltip(plain, plain.series[0]!, plain.series[0]!.points[1]!)).toEqual({
      header: null,
      color: 'var(--chart-1)',
      rows: [
        { label: 'Days to close', valueText: '21' },
        { label: 'Amount', valueText: '8,000' },
      ],
    })
    const unsized = scatterPlot(
      widget({ size: 'seats' }),
      result([{ days_to_close: 1, amount: 2, seats: null }]),
    )
    expect(
      scatterTooltip(unsized, unsized.series[0]!, unsized.series[0]!.points[0]!).rows.map((row) => row.label),
    ).toEqual(['Days to close', 'Amount'])
  })
})

describe('scatterPick', () => {
  test('a point picks its label and its series, each by the column it came from', () => {
    const picked = widget({ series: 'segment', label: 'company' })
    const plot = scatterPlot(picked, result(deals))
    expect(scatterPick(plot, result(deals), plot.series[1]!, plot.series[1]!.points[0]!)).toStrictEqual({
      x: { column: 'company', value: 'Birch' },
      series: { column: 'segment', value: 'SMB' },
    })
  })

  test('a point picks only what the widget names; with neither a label nor a split there is nothing to pick', () => {
    const onlySplit = scatterPlot(widget({ series: 'segment' }), result(deals))
    expect(
      scatterPick(onlySplit, result(deals), onlySplit.series[0]!, onlySplit.series[0]!.points[0]!),
    ).toStrictEqual({ x: undefined, series: { column: 'segment', value: 'Enterprise' } })

    const onlyLabel = scatterPlot(widget({ label: 'company' }), result(deals))
    expect(
      scatterPick(onlyLabel, result(deals), onlyLabel.series[0]!, onlyLabel.series[0]!.points[2]!),
    ).toStrictEqual({ x: { column: 'company', value: 'Cobalt' }, series: undefined })

    const plain = scatterPlot(widget(), result(deals))
    expect(scatterPick(plain, result(deals), plain.series[0]!, plain.series[0]!.points[0]!)).toBeNull()
  })

  test('a series with no value picks null, as a chart series does, not the name it is drawn under', () => {
    const plot = scatterPlot(widget({ series: 'segment' }), result(deals))
    const unnamed = plot.series[2]!
    expect(unnamed.name).toBe('(none)')
    expect(scatterPick(plot, result(deals), unnamed, unnamed.points[0]!)).toStrictEqual({
      x: undefined,
      series: { column: 'segment', value: null },
    })
  })
})
