import { expect, test } from 'bun:test'
import { createHistoryStore, visibleHistory } from '~/features/history/history-store'
import type { HistoryEntry } from '~/lib/engine'

type File = HistoryEntry['files'][number]

function entry(id: string, kinds: File['kind'][]): HistoryEntry {
  return {
    id,
    title: id,
    at: '2026-10-28T14:00:00.000Z',
    author: 'Ada',
    turnId: null,
    undoneBy: null,
    undoes: null,
    files: kinds.map((kind, index) => ({
      path: `${kind}s/item-${index}`,
      kind,
      name: kind === 'project' ? null : `item-${index}`,
      change: 'modified',
    })),
  }
}

test('history starts unfiltered, inline and pointing at the newest entry', () => {
  const store = createHistoryStore()
  const entries = [entry('newest', ['dashboard']), entry('older', ['model'])]

  expect(store.getSnapshot()).toEqual({ filter: 'all', chosenId: undefined, split: false })
  expect(visibleHistory(entries, store.getSnapshot())).toEqual({
    shown: entries,
    selected: entries[0],
  })
})

test('selecting an entry keeps it selected while the filter includes it, and falls back to the first match when filtered out', () => {
  const store = createHistoryStore()
  const dashboard = entry('dash', ['dashboard'])
  const model = entry('mod', ['model'])
  const entries = [dashboard, model]

  store.select('mod')
  expect(visibleHistory(entries, store.getSnapshot()).selected).toBe(model)

  store.setFilter('dashboard')
  expect(visibleHistory(entries, store.getSnapshot())).toEqual({
    shown: [dashboard],
    selected: dashboard,
  })

  store.setFilter('all')
  expect(visibleHistory(entries, store.getSnapshot()).selected).toBe(model)
})

test('no entry is selected when the filter matches nothing', () => {
  const store = createHistoryStore()
  const entries = [entry('dash', ['dashboard'])]

  store.setFilter('connector')
  expect(visibleHistory(entries, store.getSnapshot())).toEqual({
    shown: [],
    selected: undefined,
  })
})

test('toggling split alternates between inline and side-by-side diffs', () => {
  const store = createHistoryStore()

  store.toggleSplit()
  expect(store.getSnapshot().split).toBe(true)

  store.toggleSplit()
  expect(store.getSnapshot().split).toBe(false)
})

test('repeating the current filter or selection does not notify subscribers', () => {
  const store = createHistoryStore()
  let notifications = 0
  const unsubscribe = store.subscribe(() => {
    notifications += 1
  })

  store.setFilter('all')
  store.select('a')
  store.select('a')
  store.setFilter('model')
  store.setFilter('model')
  store.toggleSplit()
  unsubscribe()
  store.toggleSplit()

  expect(notifications).toBe(3)
})
