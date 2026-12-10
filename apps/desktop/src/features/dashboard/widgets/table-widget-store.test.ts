import { expect, test } from 'bun:test'
import { createTableWidgetStore, resolveTableState } from '~/features/dashboard/widgets/table-widget-store'

test('starts at page 1 with the initial sort and closed search', () => {
  const store = createTableWidgetStore({ column: 'revenue', direction: 'desc' })
  expect(store.getSnapshot()).toEqual({
    defaultSortKey: 'revenue:desc',
    sorts: [{ column: 'revenue', direction: 'desc' }],
    pageNumber: 1,
    searchOpen: false,
    searchQuery: '',
  })
})

test('changing pages updates pageNumber and ignores no-op updates', () => {
  const store = createTableWidgetStore(null)
  let calls = 0
  store.subscribe(() => {
    calls++
  })

  store.setPage(1)
  expect(calls).toBe(0)

  store.setPage(3)
  expect(store.getSnapshot().pageNumber).toBe(3)
  expect(calls).toBe(1)
})

test('sorting cycles the column sort, supports multi-sort, and resets back to page 1', () => {
  const store = createTableWidgetStore(null)
  store.setPage(4)

  store.sortBy({ name: 'revenue', kind: 'number' })
  expect(store.getSnapshot().sorts).toEqual([{ column: 'revenue', direction: 'desc' }])
  expect(store.getSnapshot().pageNumber).toBe(1)

  store.setPage(2)
  store.sortBy({ name: 'region', kind: 'string' }, true)
  expect(store.getSnapshot().sorts).toEqual([
    { column: 'revenue', direction: 'desc' },
    { column: 'region', direction: 'asc' },
  ])
  expect(store.getSnapshot().pageNumber).toBe(1)

  store.sortBy({ name: 'revenue', kind: 'number' })
  expect(store.getSnapshot().sorts).toEqual([{ column: 'revenue', direction: 'desc' }])

  store.sortBy({ name: 'revenue', kind: 'number' })
  expect(store.getSnapshot().sorts).toEqual([{ column: 'revenue', direction: 'asc' }])

  store.sortBy({ name: 'revenue', kind: 'number' })
  expect(store.getSnapshot().sorts).toEqual([])
})

test('search opens, filters from page 1, and closing clears the query', () => {
  const store = createTableWidgetStore(null)
  store.setPage(3)

  store.openSearch()
  expect(store.getSnapshot().searchOpen).toBe(true)

  store.setSearchQuery('acme')
  expect(store.getSnapshot().searchQuery).toBe('acme')
  expect(store.getSnapshot().pageNumber).toBe(1)

  store.closeSearch()
  expect(store.getSnapshot().searchOpen).toBe(false)
  expect(store.getSnapshot().searchQuery).toBe('')

  store.toggleSearch()
  expect(store.getSnapshot().searchOpen).toBe(true)
  store.setSearchQuery('beta')
  store.toggleSearch()
  expect(store.getSnapshot().searchOpen).toBe(false)
  expect(store.getSnapshot().searchQuery).toBe('')
})

test('resolveTableState resets sorts and page when saved default sort changes, and keeps interactive state on equivalent reloads', () => {
  const store = createTableWidgetStore({ column: 'revenue', direction: 'desc' })
  store.sortBy({ name: 'region', kind: 'string' })
  store.setPage(3)

  const unchanged = resolveTableState(store.getSnapshot(), { column: 'revenue', direction: 'desc' })
  expect(unchanged.sorts).toEqual([{ column: 'region', direction: 'asc' }])
  expect(unchanged.pageNumber).toBe(3)

  const updated = resolveTableState(store.getSnapshot(), { column: 'created_at', direction: 'asc' })
  expect(updated.sorts).toEqual([{ column: 'created_at', direction: 'asc' }])
  expect(updated.pageNumber).toBe(1)

  store.sortBy({ name: 'created_at', kind: 'date' }, false, { column: 'created_at', direction: 'asc' })
  expect(store.getSnapshot().defaultSortKey).toBe('created_at:asc')
  expect(store.getSnapshot().sorts).toEqual([{ column: 'created_at', direction: 'desc' }])

  store.sortBy({ name: 'created_at', kind: 'date' }, false, { column: 'created_at', direction: 'asc' })
  expect(store.getSnapshot().sorts).toEqual([])

  store.sortBy({ name: 'region', kind: 'string' }, false, { column: 'created_at', direction: 'asc' })
  expect(store.getSnapshot().sorts).toEqual([{ column: 'region', direction: 'asc' }])

  const cleared = resolveTableState(store.getSnapshot(), null)
  expect(cleared.sorts).toEqual([])
  expect(cleared.pageNumber).toBe(1)
})
