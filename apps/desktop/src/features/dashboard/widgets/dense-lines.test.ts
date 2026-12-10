import { expect, test } from 'bun:test'
import type { AxisSide, Series } from './chart-series'
import {
  linePath,
  linePoints,
  lineSegments,
  lineValueLabels,
  nearestLineRow,
  type LinePoint,
} from './dense-lines'

const plot = { x: 10, y: 0, width: 100, height: 100 }
const yOf = (value: number) => 100 - value

const lineSeries = (key: string, axis: AxisSide = 'left'): Series => ({
  key,
  label: key,
  color: 'var(--chart-1)',
  print: {},
  mark: 'line',
  axis,
})

test('linePoints places points across point and banded x coordinates and skips non-finite values', () => {
  const rows = [{ s0: 10 }, { s0: null }, { s0: 50 }]
  const pointScale = linePoints(rows, 's0', plot, yOf, { banded: false })
  expect(pointScale).toEqual([
    { row: 0, x: 10, y: 90, value: 10 },
    null,
    { row: 2, x: 110, y: 50, value: 50 },
  ])

  const banded = linePoints(rows, 's0', plot, yOf, { banded: true })
  expect(banded[0]).toEqual({ row: 0, x: expect.closeTo(10 + 100 / 6), y: 90, value: 10 })
  expect(banded[2]).toEqual({ row: 2, x: expect.closeTo(10 + (5 * 100) / 6), y: 50, value: 50 })

  const single = linePoints([{ s0: 25 }], 's0', plot, yOf, { banded: false })
  expect(single).toEqual([{ row: 0, x: 60, y: 75, value: 25 }])
})

test('lineSegments breaks runs at null gaps and splits the trailing open-bucket segment', () => {
  const points: (LinePoint | null)[] = [
    { row: 0, x: 0, y: 80, value: 20 },
    { row: 1, x: 25, y: 60, value: 40 },
    null,
    { row: 3, x: 75, y: 50, value: 50 },
    { row: 4, x: 100, y: 30, value: 70 },
  ]
  const whole = lineSegments(points, -1)
  expect(whole.doneRuns).toEqual([
    [points[0]!, points[1]!],
    [points[3]!, points[4]!],
  ])
  expect(whole.openRuns).toEqual([])

  const split = lineSegments(points, 4)
  expect(split.doneRuns).toEqual([[points[0]!, points[1]!]])
  expect(split.openRuns).toEqual([[points[3]!, points[4]!]])

  const connected = lineSegments(points, -1, true)
  expect(connected.doneRuns).toEqual([[points[0]!, points[1]!, points[3]!, points[4]!]])
  expect(connected.openRuns).toEqual([])

  const connectedOpenWithGap = lineSegments([points[0]!, null, null, null, points[4]!], 4, true)
  expect(connectedOpenWithGap.doneRuns).toEqual([])
  expect(connectedOpenWithGap.openRuns).toEqual([[points[0]!, points[4]!]])
})

test('linePath emits linear segments, monotone cubic curves, and midpoint steps', () => {
  const run: LinePoint[] = [
    { row: 0, x: 0, y: 100, value: 0 },
    { row: 1, x: 50, y: 40, value: 60 },
    { row: 2, x: 100, y: 70, value: 30 },
  ]
  expect(linePath([run], 'linear')).toBe('M0,100L50,40L100,70')
  expect(linePath([run], 'step')).toBe('M0,100L25,100L25,40L75,40L75,70L100,70')
  const smooth = linePath([run], 'smooth')
  expect(smooth.startsWith('M0,100C')).toBe(true)
  expect(smooth).toContain('50,40C')
  expect(smooth.endsWith('100,70')).toBe(true)

  expect(linePath([[run[0]!]], 'linear')).toBe('')
  expect(linePath([[run[0]!, run[1]!]], 'smooth')).toBe('M0,100L50,40')
})

test('nearestLineRow snaps clicks to the closest row for point and band layouts', () => {
  expect(nearestLineRow(10, plot, 3, false)).toBe(0)
  expect(nearestLineRow(34, plot, 3, false)).toBe(0)
  expect(nearestLineRow(36, plot, 3, false)).toBe(1)
  expect(nearestLineRow(120, plot, 3, false)).toBe(2)

  expect(nearestLineRow(10, plot, 4, true)).toBe(0)
  expect(nearestLineRow(35, plot, 4, true)).toBe(1)
  expect(nearestLineRow(110, plot, 4, true)).toBe(3)
})

test('lineValueLabels formats sparse points and omits overlapping labels on dense lines', () => {
  const s0 = lineSeries('s0')
  const sparse = lineValueLabels(
    [
      {
        series: s0,
        points: [
          { row: 0, x: 20, y: 60, value: 40 },
          { row: 1, x: 100, y: 30, value: 70 },
        ],
      },
    ],
    plot,
  )
  expect(sparse.map((label) => label.text)).toEqual(['40', '70'])

  const crowded = lineValueLabels(
    [
      {
        series: s0,
        points: Array.from({ length: 30 }, (_, i) => ({
          row: i,
          x: 10 + i * 3,
          y: 50,
          value: 10000,
        })),
      },
    ],
    plot,
  )
  expect(crowded.length).toBeLessThan(10)
})
