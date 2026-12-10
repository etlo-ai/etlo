import { expect, test } from 'bun:test'
import type { GridColumn } from '~/components/data-grid/column-header'
import {
  byColumn,
  columnSizes,
  columnsSignature,
  EMPTY_WIDTHS,
  resizedWidthsReducer,
  sizingReported,
  type ColumnWidths,
  type ColumnWidthsEvent,
  type Widths,
} from '~/components/data-grid/column-widths-reducer'

const orders: GridColumn[] = [
  { name: 'id', type: 'BIGINT', kind: 'number' },
  { name: 'customer', type: 'VARCHAR', kind: 'string' },
]
const ORDERS = columnsSignature(orders)

const resized = (column: string, width: number): ColumnWidthsEvent => ({
  type: 'column-resized',
  column,
  width,
})
const after = (events: ColumnWidthsEvent[]) => events.reduce(resizedWidthsReducer, EMPTY_WIDTHS)

test('a column whose kind changes produces a distinct signature', () => {
  expect(columnsSignature([{ name: 'id', type: 'VARCHAR', kind: 'string' }, orders[1]!])).not.toBe(ORDERS)
})

test('resized widths update and reset individually', () => {
  const state = after([
    resized('customer', 420),
    resized('id', 90),
    { type: 'column-size-reset', column: 'customer' },
  ])
  expect(state).toEqual({ id: 90 })
})

test('resetting the last resized column returns EMPTY_WIDTHS and no-op updates keep reference identity', () => {
  const once = resizedWidthsReducer(EMPTY_WIDTHS, resized('customer', 200))
  expect(resizedWidthsReducer(once, resized('customer', 200))).toBe(once)
  expect(resizedWidthsReducer(once, { type: 'column-size-reset', column: 'id' })).toBe(once)
  expect(resizedWidthsReducer(once, { type: 'column-size-reset', column: 'customer' })).toBe(EMPTY_WIDTHS)
})

const layout = { columns: orders, hidden: [], available: 0, rowNumberWidth: 48 }

test('before any page with rows, a column is as wide as its kind', () => {
  expect(columnSizes({ fitted: undefined, resized: EMPTY_WIDTHS }, layout)).toEqual({
    id: 120,
    customer: 200,
  })
})

test('fitted columns stretch to fill the grid, never shrink below their fit', () => {
  const widths: ColumnWidths = {
    fitted: byColumn([
      ['id', 60],
      ['customer', 180],
    ]),
    resized: EMPTY_WIDTHS,
  }
  expect(columnSizes(widths, layout)).toEqual({ id: 60, customer: 180 })
  expect(columnSizes(widths, { ...layout, available: 48 + 480 })).toEqual({ id: 120, customer: 360 })
})

test('a dragged column keeps its width and the others stretch into what is left', () => {
  const widths: ColumnWidths = {
    fitted: byColumn([
      ['id', 60],
      ['customer', 180],
    ]),
    resized: after([resized('customer', 300)]),
  }
  expect(columnSizes(widths, { ...layout, available: 48 + 300 + 120 }).id).toBe(120)
})

test('a hidden column keeps its fit and leaves its width to the visible ones', () => {
  const fitted = byColumn([
    ['id', 60],
    ['customer', 180],
  ])
  const sizes = columnSizes(
    { fitted, resized: EMPTY_WIDTHS },
    { ...layout, hidden: ['customer'], available: 48 + 240 },
  )
  expect(sizes.id).toBe(240)
  expect(fitted.customer).toBe(180)
})

const pinned = (resizedWidths: Record<string, number>) =>
  after(Object.entries(resizedWidths).map(([c, w]) => resized(c, w)))

type Update = (widths: Widths) => Widths
const dragTo =
  (column: string, width: number): Update =>
  (old) =>
    Object.assign(Object.create(null), old, { [column]: width })
const resetSize =
  (column: string): Update =>
  (old) =>
    Object.fromEntries(Object.entries(old).filter(([name]) => name !== column))
const inOneBatch = (before: Widths, updates: Update[], columns = ['id', 'customer']) =>
  updates.flatMap((update) => sizingReported(before, columns, update)).reduce(resizedWidthsReducer, before)

test('a drag ends at the width of its last move, though its moves land before the grid renders again', () => {
  expect(inOneBatch(pinned({ customer: 200 }), [dragTo('customer', 220), dragTo('customer', 200)])).toEqual({
    customer: 200,
  })
})

test('a double-click on the handle lets the column stretch again, though its drag has not rendered yet', () => {
  expect(inOneBatch(pinned({}), [dragTo('customer', 220), resetSize('customer')])).toEqual({})
})

test('dragging one column leaves another one reset in the same batch reset', () => {
  expect(inOneBatch(pinned({ customer: 200 }), [resetSize('customer'), dragTo('id', 90)])).toEqual({ id: 90 })
})

test('a drag reports the dragged column only, however many columns were dragged before', () => {
  const names = Array.from({ length: 500 }, (_, i) => `c${i}`)
  const before = after(names.map((name) => resized(name, 100)))
  expect(sizingReported(before, names, dragTo('c7', 300))).toEqual([resized('c7', 300)])
})

test('a sizing table TanStack hands over whole (a reset of all) resets what it leaves out', () => {
  expect(inOneBatch(pinned({ customer: 200, id: 90 }), [() => ({})])).toEqual({})
})

test('a column named like a property of every object (constructor) is sized like any other', () => {
  const columns: GridColumn[] = [
    { name: 'constructor', type: 'VARCHAR', kind: 'string' },
    { name: 'label', type: 'VARCHAR', kind: 'string' },
  ]
  const at = { columns, hidden: [], available: 48 + 800, rowNumberWidth: 48 }
  const fittedOther = byColumn([['name', 150]])
  const fittedSame = byColumn([
    ['constructor', 100],
    ['label', 100],
  ])
  const reset = after([resized('constructor', 300), { type: 'column-size-reset', column: 'constructor' }])
  expect(columnSizes({ fitted: undefined, resized: EMPTY_WIDTHS }, at)).toEqual({
    constructor: 400,
    label: 400,
  })
  expect(columnSizes({ fitted: fittedOther, resized: EMPTY_WIDTHS }, at)).toEqual({
    constructor: 400,
    label: 400,
  })
  expect(columnSizes({ fitted: fittedSame, resized: reset }, at)).toEqual({ constructor: 400, label: 400 })
})

test('a drag that ends once other columns show (an empty result) keeps its width for its columns', () => {
  expect(inOneBatch(pinned({}), [dragTo('customer', 240)], ['label'])).toEqual({ customer: 240 })
})

test('a reset of all resets the dragged widths of columns not shown', () => {
  expect(inOneBatch(pinned({ customer: 200 }), [() => ({})], ['label'])).toEqual({})
})
