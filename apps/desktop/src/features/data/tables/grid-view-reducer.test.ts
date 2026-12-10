import { expect, test } from 'bun:test'
import {
  gridView,
  gridViewReducer,
  onFirstPage,
  viewOfNewResult,
  type GridViewEvent,
} from '~/features/data/tables/grid-view-reducer'

const after = (events: GridViewEvent[]) => events.reduce(gridViewReducer, gridView(['_synced_at']))
const thirdPage: GridViewEvent = { type: 'page-changed', page: { pageIndex: 2, pageSize: 100 } }
const byName: GridViewEvent = { type: 'sort-changed', sort: [{ column: 'name', desc: false }] }

test('a grid starts unsorted on the first page of 50, with the columns it was given hidden', () => {
  expect(after([])).toEqual({ sort: [], page: { pageIndex: 0, pageSize: 50 }, hidden: ['_synced_at'] })
})

test('a new sort goes back to the first page and keeps the page size', () => {
  expect(after([thirdPage, byName]).page).toEqual({ pageIndex: 0, pageSize: 100 })
})

test('turning a sort off goes back to the first page too', () => {
  expect(after([byName, thirdPage, { type: 'sort-changed', sort: [] }])).toMatchObject({
    sort: [],
    page: { pageIndex: 0 },
  })
})

test('hiding columns keeps the sort and the page', () => {
  const view = after([byName, thirdPage, { type: 'columns-hidden', hidden: ['_synced_at', 'name'] }])
  expect(view.sort).toEqual([{ column: 'name', desc: false }])
  expect(view.page.pageIndex).toBe(2)
})

test('hiding the sorted column leaves the rows sorted by it', () => {
  expect(after([byName, { type: 'columns-hidden', hidden: ['name'] }]).sort).toEqual([
    { column: 'name', desc: false },
  ])
})

test('the page the grid reports is the page it shows, size and all', () => {
  expect(after([byName, thirdPage]).page).toEqual({ pageIndex: 2, pageSize: 100 })
})

test('a change elsewhere that goes back to the first page keeps the sort, the hidden columns and the page size', () => {
  expect(onFirstPage(after([byName, thirdPage]))).toEqual({
    sort: [{ column: 'name', desc: false }],
    page: { pageIndex: 0, pageSize: 100 },
    hidden: ['_synced_at'],
  })
})

test('a new result shows unsorted, with every column, from the first page, at the same page size', () => {
  expect(viewOfNewResult(after([byName, thirdPage]))).toEqual({
    sort: [],
    page: { pageIndex: 0, pageSize: 100 },
    hidden: [],
  })
})
