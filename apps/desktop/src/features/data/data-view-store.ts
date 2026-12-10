import { createStore } from '~/lib/store'

export type DataFilter = 'all' | 'attention'

interface DataViewState {
  filter: DataFilter
  search: string
}

const INITIAL: DataViewState = { filter: 'all', search: '' }

export function createDataViewStore() {
  return createStore(INITIAL, (read, publish) => ({
    setFilter: (filter: DataFilter) => {
      const current = read()
      if (current.filter !== filter) publish({ ...current, filter })
    },
    setSearch: (search: string) => {
      const current = read()
      if (current.search !== search) publish({ ...current, search })
    },
    clear: () => publish(INITIAL),
  }))
}
