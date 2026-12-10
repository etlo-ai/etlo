import { expect, test } from 'bun:test'
import type { AxisSide, Series } from './chart-series'
import {
  BAR_CATEGORY_GAP,
  BAR_GAP,
  barBaselineY,
  barBoxes,
  barLanes,
  barPath,
  barValueLabels,
  endRounding,
  rowAt,
  valueSpans,
  type BarBox,
  type Stacking,
} from './dense-bars'

const plot = { x: 10, y: 0, width: 100, height: 100 }
const yOf = (value: number) => 100 - value

test('a stack takes its category but a tenth on each side', () => {
  expect(barLanes(10, 1)).toEqual([{ offset: 1, width: 8 }])
})

test('bars side by side share what the gap between them leaves, in whole pixels', () => {
  expect(barLanes(30, 2)).toEqual([
    { offset: 3, width: 10 },
    { offset: 17, width: 10 },
  ])
  expect(barLanes(30, 3)).toEqual([
    { offset: 3, width: 5 },
    { offset: 12, width: 5 },
    { offset: 21, width: 5 },
  ])
})

test('dense bars keep uniform lanes inside the category margin with BAR_GAP when room allows', () => {
  for (const band of [0.5, 1, 3, 10, 30, 57.3, 200]) {
    for (const count of [1, 2, 3, 5]) {
      const lanes = barLanes(band, count)
      expect(lanes).toHaveLength(count)
      const margin = band * BAR_CATEGORY_GAP
      const room = band - 2 * margin
      const expectedGap = room - (count - 1) * BAR_GAP > 0 ? BAR_GAP : 0
      expect(lanes[0]?.offset).toBeCloseTo(margin, 6)
      for (let i = 0; i < count; i += 1) {
        const lane = lanes[i]!
        expect(lane.width).toBeGreaterThan(0)
        expect(lane.offset + lane.width).toBeLessThanOrEqual(band - margin + count * 0.5 + 1e-6)
        if (i > 0) {
          const prev = lanes[i - 1]!
          expect(lane.offset - (prev.offset + prev.width)).toBeCloseTo(expectedGap, 6)
        }
      }
    }
  }
})

test('bars too thin for the gap lose it, and bars under a pixel keep their exact width', () => {
  const [first, second] = barLanes(3, 2)
  expect(first).toEqual({ offset: expect.closeTo(0.3), width: 1 })
  expect(second).toEqual({ offset: expect.closeTo(1.3), width: 1 })
  expect(barLanes(1, 2)[1]).toEqual({ offset: expect.closeTo(0.5), width: expect.closeTo(0.4) })
})

const rows = [
  { year: '2024', s0: 10, s1: 30 },
  { year: '2025', s0: 5, s1: null },
  { year: '2026', s1: 0 },
]

test('unstacked, every bar runs from zero; an empty cell is a bar of nothing', () => {
  expect([...valueSpans(rows, ['s0', 's1'], 'none').values()]).toEqual([
    [
      [0, 10],
      [0, 5],
      [0, 0],
    ],
    [
      [0, 30],
      [0, 0],
      [0, 0],
    ],
  ])
})

test('stacked, a bar starts where the series before it ends', () => {
  expect(valueSpans(rows, ['s0', 's1'], 'stacked').get('s1')).toEqual([
    [10, 40],
    [5, 5],
    [0, 0],
  ])
})

test('at 100%, a row is divided by its sum, and a row summing to zero stays empty', () => {
  expect([...valueSpans(rows, ['s0', 's1'], 'percent').values()]).toEqual([
    [
      [0, 0.25],
      [0, 1],
      [0, 0],
    ],
    [
      [0.25, 1],
      [1, 1],
      [0, 0],
    ],
  ])
})

test('a cell holding two values is a bar between them, and one missing an end is no bar, as in recharts', () => {
  const ranges = [{ s0: [10, 20] }, { s0: [-5, 5] }, { s0: ['a', 3] }, { s0: [null, 20] }]
  expect(valueSpans(ranges, ['s0'], 'none').get('s0')).toEqual([
    [10, 20],
    [-5, 5],
    [0, 0],
    [0, 0],
  ])
})

test('stacked or at 100%, a pair is still its own bar, and counts as nothing towards the stack', () => {
  const rows = [{ s0: [10, 20], s1: 5 }]
  for (const stacking of ['stacked', 'percent'] as const) {
    const spans = valueSpans(rows, ['s0', 's1'], stacking)
    expect(spans.get('s0')).toEqual([[10, 20]])
    expect(spans.get('s1')).toEqual([[0, stacking === 'percent' ? 1 : 5]])
  }
})

const barSeries = (key: string, axis: AxisSide = 'left'): Series => ({
  key,
  label: key,
  color: 'red',
  print: {},
  mark: 'bar',
  axis,
})

function roundedKeys(rows: Record<string, unknown>[], series: Series[], stacking: Stacking) {
  const rounds = endRounding(rows, series, stacking)
  return rows.map((_, row) => series.filter((s) => rounds(s, row)).map((s) => s.key))
}

test('a stack rounds the last series with a bar in its row, though a series after it is empty there', () => {
  const series = [barSeries('s0'), barSeries('s1')]
  const months = [{ s0: 5, s1: 2 }, { s0: 5, s1: null }, { s0: 0, s1: 0 }, {}]
  expect(roundedKeys(months, series, 'stacked')).toEqual([['s1'], ['s0'], [], []])
  expect(roundedKeys(months, series, 'percent')).toEqual([['s1'], ['s0'], [], []])
})

test('the stacks on the left and right axes each end on their own', () => {
  const series = [barSeries('s0'), barSeries('s1'), barSeries('r0', 'right'), barSeries('r1', 'right')]
  expect(roundedKeys([{ s0: 5, s1: 0, r0: 1, r1: 3 }], series, 'stacked')).toEqual([['s0', 'r1']])
})

test('a bar on its own always rounds its outer end', () => {
  const series = [barSeries('s0'), barSeries('s1')]
  expect(roundedKeys([{ s0: 5, s1: 2 }], series, 'none')).toEqual([['s0', 's1']])
})

test('a bar sits in its lane of its row, from its base to its value', () => {
  const boxes = barBoxes(
    [
      [0, 50],
      [20, 30],
    ],
    { offset: 5, width: 40 },
    plot,
    yOf,
  )
  expect(boxes).toEqual([
    { row: 0, x: 15, width: 40, base: 100, end: 50 },
    { row: 1, x: 65, width: 40, base: 80, end: 70 },
  ])
})

test('a bar ends at the edge of the plot, and one left without height is left out', () => {
  const lane = { offset: 0, width: 25 }
  const boxes = barBoxes(
    [
      [0, 150],
      [0, 0],
      [-20, 30],
      [120, 150],
    ],
    lane,
    plot,
    yOf,
  )
  expect(boxes).toEqual([
    { row: 0, x: 10, width: 25, base: 100, end: 0 },
    { row: 2, x: 60, width: 25, base: 100, end: 70 },
  ])
})

test('a bar the scale cannot place is left out', () => {
  expect(barBoxes([[0, 5]], { offset: 0, width: 10 }, plot, () => undefined)).toEqual([])
})

const box: BarBox = { row: 0, x: 0, width: 10, base: 100, end: 50 }

test('a square bar is four corners', () => {
  expect(barPath([box], () => ({ base: 0, end: 0 }))).toBe('M0,50L10,50L10,100L0,100Z')
})

test("a stack's outer end is rounded and its base is square", () => {
  expect(barPath([box], () => ({ base: 0, end: 4 }))).toBe(
    'M0,54A4,4,0,0,1,4,50L6,50A4,4,0,0,1,10,54L10,100L0,100Z',
  )
})

test('a corner is rounded by no more than half the width and half the length of its bar', () => {
  const thin = barPath([{ ...box, width: 2 }], () => ({ base: 4, end: 4 }))
  expect(thin).toBe('M0,51A1,1,0,0,1,1,50L1,50A1,1,0,0,1,2,51L2,99A1,1,0,0,1,1,100L1,100A1,1,0,0,1,0,99Z')
  const short = barPath([{ ...box, end: 97 }], () => ({ base: 0, end: 4 }))
  expect(short).toBe('M0,98.5A1.5,1.5,0,0,1,1.5,97L8.5,97A1.5,1.5,0,0,1,10,98.5L10,100L0,100Z')
})

test('a bar below its base is rounded at its lower end, turning the other way', () => {
  expect(barPath([{ ...box, base: 50, end: 80 }], () => ({ base: 0, end: 4 }))).toBe(
    'M0,76A4,4,0,0,0,4,80L6,80A4,4,0,0,0,10,76L10,50L0,50Z',
  )
})

test('the bars of a series are one path, a closed shape each, printed to hundredths of a pixel', () => {
  const path = barPath([box, { ...box, x: 12.3456, width: 1.004 }], () => ({ base: 0, end: 0 }))
  expect(path).toBe('M0,50L10,50L10,100L0,100ZM12.35,50L13.35,50L13.35,100L12.35,100Z')
})

test("each bar of a series is rounded by its own row's radius", () => {
  const path = barPath([box, { ...box, row: 1, x: 20 }], (row) => ({ base: 0, end: row === 1 ? 4 : 0 }))
  expect(path).toBe('M0,50L10,50L10,100L0,100ZM20,54A4,4,0,0,1,24,50L26,50A4,4,0,0,1,30,54L30,100L20,100Z')
})

test('a click falls in the row whose category holds it, and at the edge of the plot in the nearest', () => {
  expect(rowAt(10, plot, 4)).toBe(0)
  expect(rowAt(34.9, plot, 4)).toBe(0)
  expect(rowAt(35, plot, 4)).toBe(1)
  expect(rowAt(110, plot, 4)).toBe(3)
  expect(rowAt(9.5, plot, 4)).toBe(0)
})

test('barBaselineY clamps the zero line inside the plot and falls back to the plot bottom', () => {
  expect(barBaselineY(plot, (value) => 80 - value)).toBe(80)
  expect(barBaselineY(plot, (value) => 150 - value)).toBe(100)
  expect(barBaselineY(plot, (value) => -20 - value)).toBe(0)
  expect(barBaselineY(plot, () => undefined)).toBe(100)
})

test('barValueLabels formats non-zero unstacked bars and auto-hides crowded or overlapping labels', () => {
  const s0 = barSeries('s0')
  const sparseRows = [{ s0: 120 }, { s0: 0 }, { s0: -40 }]
  const sparseBoxes: BarBox[] = [
    { row: 0, x: 20, width: 40, base: 70, end: 20 },
    { row: 2, x: 140, width: 40, base: 70, end: 90 },
  ]
  const sparse = barValueLabels([{ series: s0, boxes: sparseBoxes }], sparseRows, 'none')
  expect(sparse.map((label) => ({ row: label.row, text: label.text, stacked: label.stacked }))).toEqual([
    { row: 0, text: '120', stacked: false },
    { row: 2, text: '-40', stacked: false },
  ])
  expect(sparse[0]!.y).toBeLessThan(20)
  expect(sparse[1]!.y).toBeGreaterThan(90)

  const denseRows = Array.from({ length: 40 }, () => ({ s0: 123456 }))
  const denseBoxes: BarBox[] = denseRows.map((_, row) => ({
    row,
    x: 10 + row * 4,
    width: 3,
    base: 100,
    end: 30,
  }))
  expect(barValueLabels([{ series: s0, boxes: denseBoxes }], denseRows, 'none')).toEqual([])
})

test('barValueLabels centers stacked labels inside segments with room and omits cramped segments', () => {
  const s0 = barSeries('s0')
  const s1 = barSeries('s1')
  const stackedRows = [{ s0: 80, s1: 5 }]
  const placed = barValueLabels(
    [
      { series: s0, boxes: [{ row: 0, x: 20, width: 40, base: 100, end: 40 }] },
      { series: s1, boxes: [{ row: 0, x: 20, width: 40, base: 40, end: 34 }] },
    ],
    stackedRows,
    'stacked',
  )
  expect(placed).toHaveLength(1)
  expect(placed[0]!.seriesKey).toBe('s0')
  expect(placed[0]!.text).toBe('80')
  expect(placed[0]!.y).toBe(70)
  expect(placed[0]!.stacked).toBe(true)
})
