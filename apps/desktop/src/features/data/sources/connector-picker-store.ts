import type { BrowseFilter } from '~/features/data/sources/connector-browse'
import { createStore } from '~/lib/store'

export interface ConnectorPickerState {
  search: string
  category: BrowseFilter['category']
}

export function createConnectorPickerStore() {
  return createStore<
    ConnectorPickerState,
    {
      editSearch: (search: string) => void
      pickCategory: (category: BrowseFilter['category']) => void
    }
  >({ search: '', category: null }, (read, publish) => ({
    editSearch: (search) => {
      const current = read()
      if (current.search === search) return
      publish({ ...current, search })
    },
    pickCategory: (category) => {
      const current = read()
      if (current.category === category) return
      publish({ ...current, category })
    },
  }))
}
