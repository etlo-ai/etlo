import { filterEntries, type KindFilter } from '~/features/history/timeline'
import type { HistoryEntry } from '~/lib/engine'
import { createStore } from '~/lib/store'

export interface HistoryState {
  filter: KindFilter
  chosenId: string | undefined
  split: boolean
}

const INITIAL_HISTORY: HistoryState = {
  filter: 'all',
  chosenId: undefined,
  split: false,
}

export function createHistoryStore() {
  return createStore(INITIAL_HISTORY, (read, publish) => ({
    setFilter: (filter: KindFilter) => {
      const current = read()
      if (current.filter === filter) return
      publish({ ...current, filter })
    },
    select: (id: string) => {
      const current = read()
      if (current.chosenId === id) return
      publish({ ...current, chosenId: id })
    },
    toggleSplit: () => {
      const current = read()
      publish({ ...current, split: !current.split })
    },
  }))
}

export const historyStore = createHistoryStore()

export function visibleHistory(entries: HistoryEntry[], state: HistoryState) {
  const shown = filterEntries(entries, state.filter)
  const selected = shown.find((entry) => entry.id === state.chosenId) ?? shown[0]
  return { shown, selected }
}
