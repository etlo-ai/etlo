import { expect, test } from 'bun:test'
import { clampedActiveIndex, createSearchDialogStore } from '~/features/shell/search-dialog-store'

test('starts empty on the first item and resets active index when the query changes', () => {
  const search = createSearchDialogStore()
  expect(search.getSnapshot()).toEqual({ query: '', activeIndex: 0 })

  search.highlight(3)
  expect(search.getSnapshot()).toEqual({ query: '', activeIndex: 3 })

  search.setQuery('rev')
  expect(search.getSnapshot()).toEqual({ query: 'rev', activeIndex: 0 })
})

test('moves up and down with wrap-around and clamps when the list shrinks', () => {
  const search = createSearchDialogStore()

  expect(search.move(1, 3)).toBe(1)
  expect(search.getSnapshot().activeIndex).toBe(1)

  expect(search.move(1, 3)).toBe(2)
  expect(search.getSnapshot().activeIndex).toBe(2)

  expect(search.move(1, 3)).toBe(0)
  expect(search.getSnapshot().activeIndex).toBe(0)

  expect(search.move(-1, 3)).toBe(2)
  expect(search.getSnapshot().activeIndex).toBe(2)

  search.highlight(5)
  expect(clampedActiveIndex(search.getSnapshot().activeIndex, 3)).toBe(2)
  expect(search.move(1, 3)).toBe(0)
  expect(search.getSnapshot().activeIndex).toBe(0)

  search.highlight(5)
  expect(search.move(-1, 3)).toBe(1)
  expect(search.getSnapshot().activeIndex).toBe(1)
})

test('ignores movement when there are no results and resets to initial state', () => {
  const search = createSearchDialogStore()
  search.setQuery('orders')
  search.highlight(2)

  let notifications = 0
  search.subscribe(() => {
    notifications += 1
  })

  expect(search.move(1, 0)).toBe(-1)
  expect(search.getSnapshot()).toEqual({ query: 'orders', activeIndex: 2 })
  expect(notifications).toBe(0)

  search.highlight(2)
  expect(notifications).toBe(0)

  search.reset()
  expect(search.getSnapshot()).toEqual({ query: '', activeIndex: 0 })
  expect(notifications).toBe(1)

  search.reset()
  expect(notifications).toBe(1)
})

test('attachOpen preserves query while closing and resets on mid-fade reopen', () => {
  const search = createSearchDialogStore()
  const node = {} as HTMLElement

  search.attachOpen(true)(node)
  search.setQuery('sales')
  search.highlight(2)
  search.attachOpen(false)(node)
  expect(search.getSnapshot()).toEqual({ query: 'sales', activeIndex: 2 })

  search.attachOpen(true)(node)
  expect(search.getSnapshot()).toEqual({ query: '', activeIndex: 0 })
})
