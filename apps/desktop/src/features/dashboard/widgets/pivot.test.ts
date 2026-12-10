import { describe, expect, test } from 'bun:test'
import type { WidgetData, WidgetDef } from '~/lib/engine'
import { nextPivotSort, pivotDisplayGrid, pivotDisplayLabel, pivotGrid, sortPivotRows } from './pivot'

type Result = NonNullable<WidgetData['result']>

const widget: WidgetDef = {
  id: 'points',
  title: 'Points by driver and round',
  type: 'pivot',
  x: 'driver',
  series: 'round',
  y: 'points',
  sql: '',
}

function result(rows: Result['rows']): Result {
  return {
    columns: [
      { name: 'driver', type: 'VARCHAR', kind: 'string' },
      { name: 'round', type: 'BIGINT', kind: 'number' },
      { name: 'points', type: 'DOUBLE', kind: 'number' },
    ],
    rows,
  }
}

const rows = [
  { driver: 'Norris', round: 1, points: 25 },
  { driver: 'Norris', round: 2, points: 18 },
  { driver: 'Piastri', round: 2, points: 25 },
  { driver: 'Piastri', round: 1, points: 15 },
  { driver: 'Hamilton', round: 3, points: null },
  { driver: 'Norris', round: 3, points: 12 },
]

describe('pivotGrid', () => {
  test('rows keep the query order and columns their order of first appearance', () => {
    const grid = pivotGrid(widget, result(rows))
    expect(grid.rows.map((row) => row.label)).toEqual(['Norris', 'Piastri', 'Hamilton'])
    expect(grid.columns.map((column) => column.label)).toEqual(['1', '2', '3'])
  })

  test('a cell the query has no row for, or a null, is empty and left out of the totals', () => {
    const grid = pivotGrid(widget, result(rows))
    expect(grid.rows.map((row) => row.cells)).toEqual([
      [25, 18, 12],
      [15, 25, undefined],
      [undefined, undefined, undefined],
    ])
    expect(grid.rows.map((row) => row.total)).toEqual([55, 40, null])
    expect(grid.totals).toEqual({ columns: [40, 43, 12], grand: 95 })
  })

  test('a sparse row still has one entry per column, so every column renders its own cell', () => {
    const grid = pivotGrid(widget, result(rows))
    for (const row of grid.rows) {
      const entries = row.cells.map((cell) => (cell === undefined ? 'blank' : cell))
      expect(entries).toHaveLength(grid.columns.length)
      expect(entries.every((entry) => entry !== undefined)).toBe(true)
    }
    expect(grid.rows[1]!.cells.map((cell) => (cell === undefined ? 'blank' : cell))).toEqual([
      15,
      25,
      'blank',
    ])
  })

  test('totals: false drops the totals', () => {
    const grid = pivotGrid({ ...widget, totals: false }, result(rows))
    expect(grid.totals).toBeNull()
    expect(grid.rows[0]!.total).toBeNull()
  })

  test('a column label takes the series value’s configured label; a null series value reads "(none)"', () => {
    const labelled = { ...widget, columns: { '1': { label: 'Bahrain' } } }
    const grid = pivotGrid(labelled, result([...rows, { driver: 'Norris', round: null, points: 1 }]))
    expect(grid.columns.map((column) => column.label)).toEqual(['Bahrain', '2', '3', '(none)'])
    expect(grid.columns.map((column) => column.value)).toEqual([1, 2, 3, null])
  })

  test('cells format by y’s column format, else the widget format', () => {
    expect(pivotGrid({ ...widget, format: 'currency' }, result(rows)).print.format).toBe('currency')
    expect(
      pivotGrid({ ...widget, format: 'currency', columns: { points: { format: 'percent' } } }, result(rows))
        .print.format,
    ).toBe('percent')
  })

  test('the heat scale runs over the whole grid, and is absent when no cell is a number', () => {
    expect(pivotGrid(widget, result(rows)).range).toEqual({ min: 12, max: 25 })
    expect(pivotGrid(widget, result([{ driver: 'Norris', round: 1, points: null }])).range).toBeNull()
  })
  test('a pivot the engine would refuse, without x, series or y, is an error naming the widget', () => {
    expect(() => pivotGrid({ ...widget, x: undefined }, result(rows))).toThrow(
      'pivot widget "points" needs x and y',
    )
    expect(() => pivotGrid({ ...widget, series: undefined }, result(rows))).toThrow(
      'pivot widget "points" needs series',
    )
  })
})

describe('pivot sorting', () => {
  test('nextPivotSort cycles desc, asc, then original order and resets when switching columns', () => {
    const col1 = { kind: 'column', column: '1' } as const
    const total = { kind: 'total' } as const
    expect(nextPivotSort(null, col1)).toEqual({ target: col1, direction: 'desc' })
    expect(nextPivotSort({ target: col1, direction: 'desc' }, col1)).toEqual({
      target: col1,
      direction: 'asc',
    })
    expect(nextPivotSort({ target: col1, direction: 'asc' }, col1)).toBeNull()
    expect(nextPivotSort({ target: col1, direction: 'desc' }, total)).toEqual({
      target: total,
      direction: 'desc',
    })
  })

  test('sortPivotRows sorts by a column or Total with missing values always last', () => {
    const grid = pivotGrid(widget, result(rows))
    const byRound2Desc = sortPivotRows(grid.rows, grid.columns, {
      target: { kind: 'column', column: '2' },
      direction: 'desc',
    })
    expect(byRound2Desc.map((row) => row.label)).toEqual(['Piastri', 'Norris', 'Hamilton'])

    const byRound2Asc = sortPivotRows(grid.rows, grid.columns, {
      target: { kind: 'column', column: '2' },
      direction: 'asc',
    })
    expect(byRound2Asc.map((row) => row.label)).toEqual(['Norris', 'Piastri', 'Hamilton'])

    const byTotalAsc = sortPivotRows(grid.rows, grid.columns, {
      target: { kind: 'total' },
      direction: 'asc',
    })
    expect(byTotalAsc.map((row) => row.label)).toEqual(['Piastri', 'Norris', 'Hamilton'])

    expect(sortPivotRows(grid.rows, grid.columns, null).map((row) => row.label)).toEqual([
      'Norris',
      'Piastri',
      'Hamilton',
    ])
  })

  test('sortPivotRows sorts Total by raw numeric totals in % of row mode while keeping % cell values', () => {
    const base = pivotGrid(widget, result(rows))
    const byRow = pivotDisplayGrid(base, 'row-percent')

    const totalAsc = sortPivotRows(
      byRow.rows,
      byRow.columns,
      { target: { kind: 'total' }, direction: 'asc' },
      base.rows,
    )
    expect(totalAsc.map((row) => row.label)).toEqual(['Piastri', 'Norris', 'Hamilton'])
    expect(totalAsc[0]!.total).toBe(1)

    const totalDesc = sortPivotRows(
      byRow.rows,
      byRow.columns,
      { target: { kind: 'total' }, direction: 'desc' },
      base.rows,
    )
    expect(totalDesc.map((row) => row.label)).toEqual(['Norris', 'Piastri', 'Hamilton'])
  })
})

describe('pivotDisplayGrid', () => {
  test('labels each display mode clearly', () => {
    expect(pivotDisplayLabel('values')).toBe('Values')
    expect(pivotDisplayLabel('row-percent')).toBe('% of row')
    expect(pivotDisplayLabel('column-percent')).toBe('% of column')
    expect(pivotDisplayLabel('total-percent')).toBe('% of total')
  })

  test('computes % of row, % of column, and % of total and recalculates heat range', () => {
    const simple = pivotGrid(
      widget,
      result([
        { driver: 'A', round: 1, points: 20 },
        { driver: 'A', round: 2, points: 80 },
        { driver: 'B', round: 1, points: 60 },
        { driver: 'B', round: 2, points: 40 },
      ]),
    )

    const byRow = pivotDisplayGrid(simple, 'row-percent')
    expect(byRow.print.format).toBe('percent')
    expect(byRow.rows[0]!.cells).toEqual([0.2, 0.8])
    expect(byRow.rows[1]!.cells).toEqual([0.6, 0.4])
    expect(byRow.rows[0]!.total).toBe(1)
    expect(byRow.totals).toEqual({ columns: [0.4, 0.6], grand: 1 })
    expect(byRow.range).toEqual({ min: 0.2, max: 0.8 })

    const byCol = pivotDisplayGrid(simple, 'column-percent')
    expect(byCol.rows[0]!.cells).toEqual([0.25, 80 / 120])
    expect(byCol.rows[1]!.cells).toEqual([0.75, 40 / 120])
    expect(byCol.rows[0]!.total).toBe(0.5)
    expect(byCol.totals).toEqual({ columns: [1, 1], grand: 1 })
    expect(byCol.range).toEqual({ min: 0.25, max: 0.75 })

    const byTotal = pivotDisplayGrid(simple, 'total-percent')
    expect(byTotal.rows[0]!.cells).toEqual([0.1, 0.4])
    expect(byTotal.rows[1]!.cells).toEqual([0.3, 0.2])
    expect(byTotal.rows[0]!.total).toBe(0.5)
    expect(byTotal.totals).toEqual({ columns: [0.4, 0.6], grand: 1 })
    expect(byTotal.range).toEqual({ min: 0.1, max: 0.4 })
  })

  test('handles zero totals and negative values without NaN or Infinity', () => {
    const signed = pivotGrid(
      widget,
      result([
        { driver: 'NetZero', round: 1, points: -10 },
        { driver: 'NetZero', round: 2, points: 10 },
        { driver: 'Positive', round: 1, points: -10 },
        { driver: 'Positive', round: 2, points: 30 },
      ]),
    )
    const byRow = pivotDisplayGrid(signed, 'row-percent')
    expect(byRow.rows[0]!.cells).toEqual([null, null])
    expect(byRow.rows[0]!.total).toBeNull()
    expect(byRow.rows[1]!.cells).toEqual([-0.5, 1.5])
    expect(byRow.rows[1]!.total).toBe(1)
  })
})
