import { expect, test } from 'bun:test'
import {
  buildColumnFilter,
  createColumnHeaderStore,
  createFilterFormStore,
  filterInputType,
  filterIsRange,
  filterNeedsValue,
  isFilterFormComplete,
  type GridColumn,
} from '~/components/data-grid/column-header-store'
import type { ColumnFilter } from '~/lib/engine'

const amountColumn: GridColumn = { name: 'amount', type: 'DOUBLE', kind: 'number' }
const nameColumn: GridColumn = { name: 'customer', type: 'VARCHAR', kind: 'string' }
const createdColumn: GridColumn = { name: 'created_at', type: 'TIMESTAMP', kind: 'timestamp' }
const activeColumn: GridColumn = { name: 'active', type: 'BOOLEAN', kind: 'boolean' }

test('derives input types and operator flags for column kinds', () => {
  expect(filterInputType('number')).toBe('number')
  expect(filterInputType('date')).toBe('date')
  expect(filterInputType('timestamp')).toBe('date')
  expect(filterInputType('string')).toBe('text')
  expect(filterInputType('other')).toBe('text')
  expect(filterNeedsValue('is_null')).toBe(false)
  expect(filterNeedsValue('is_true')).toBe(false)
  expect(filterNeedsValue('contains')).toBe(true)
  expect(filterIsRange('between')).toBe(true)
  expect(filterIsRange('date_between')).toBe(true)
  expect(filterIsRange('eq')).toBe(false)
})

test('filter form initializes from column defaults or existing filter', () => {
  const empty = createFilterFormStore(amountColumn, undefined)
  expect(empty.getSnapshot()).toEqual({ op: 'eq', value: '', to: '' })

  const existing = createFilterFormStore(amountColumn, {
    column: 'amount',
    op: 'between',
    value: 10,
    to: 50,
  })
  expect(existing.getSnapshot()).toEqual({ op: 'between', value: '10', to: '50' })
})

test('validates completeness and builds numeric, text, date range, and valueless filters', () => {
  expect(isFilterFormComplete({ op: 'contains', value: '', to: '' })).toBe(false)
  expect(isFilterFormComplete({ op: 'between', value: '1', to: '' })).toBe(false)
  expect(isFilterFormComplete({ op: 'between', value: '1', to: '5' })).toBe(true)
  expect(isFilterFormComplete({ op: 'is_null', value: '', to: '' })).toBe(true)

  expect(buildColumnFilter(amountColumn, { op: 'between', value: '10', to: '25.5' })).toEqual({
    column: 'amount',
    op: 'between',
    value: 10,
    to: 25.5,
  })
  expect(buildColumnFilter(nameColumn, { op: 'starts_with', value: 'Ac', to: '' })).toEqual({
    column: 'customer',
    op: 'starts_with',
    value: 'Ac',
  })
  expect(
    buildColumnFilter(createdColumn, { op: 'date_between', value: '2026-01-01', to: '2026-01-31' }),
  ).toEqual({
    column: 'created_at',
    op: 'date_between',
    value: '2026-01-01',
    to: '2026-01-31',
  })
  expect(buildColumnFilter(activeColumn, { op: 'is_true', value: 'ignored', to: '' })).toEqual({
    column: 'active',
    op: 'is_true',
  })
  expect(buildColumnFilter(amountColumn, { op: 'eq', value: '', to: '' })).toBeUndefined()
})

test('filter form store updates fields and applies only when complete', () => {
  const store = createFilterFormStore(amountColumn, undefined)
  const applied: (ColumnFilter | null)[] = []

  store.apply((next) => applied.push(next))
  expect(applied).toEqual([])

  store.setOp('between')
  store.setValue('5')
  store.apply((next) => applied.push(next))
  expect(applied).toEqual([])

  store.setTo('15')
  store.apply((next) => applied.push(next))
  expect(applied).toEqual([{ column: 'amount', op: 'between', value: 5, to: 15 }])
})

test('column header store toggles open state and closes after running an action', () => {
  const store = createColumnHeaderStore()
  const calls: (boolean | null)[] = []

  expect(store.getSnapshot()).toBe(false)
  store.setOpen(true)
  expect(store.getSnapshot()).toBe(true)

  store.runAndClose((desc: boolean | null) => calls.push(desc), true)
  expect(calls).toEqual([true])
  expect(store.getSnapshot()).toBe(false)
})
