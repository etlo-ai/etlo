import { nextSorts, type TableColumn, type TableSort } from '~/features/dashboard/widgets/table'
import { createStore } from '~/lib/store'

export interface TableWidgetState {
  defaultSortKey: string
  sorts: TableSort[]
  pageNumber: number
  searchOpen: boolean
  searchQuery: string
}

export type TableWidgetStore = ReturnType<typeof createTableWidgetStore>

function sortKey(sort: TableSort | null): string {
  return sort ? `${sort.column}:${sort.direction}` : ''
}

export function resolveTableState(state: TableWidgetState, defaultSort: TableSort | null): TableWidgetState {
  const nextKey = sortKey(defaultSort)
  if (state.defaultSortKey === nextKey) return state
  return {
    ...state,
    defaultSortKey: nextKey,
    sorts: defaultSort ? [defaultSort] : [],
    pageNumber: 1,
  }
}

export function createTableWidgetStore(initialSort: TableSort | null) {
  const initial: TableWidgetState = {
    defaultSortKey: sortKey(initialSort),
    sorts: initialSort ? [initialSort] : [],
    pageNumber: 1,
    searchOpen: false,
    searchQuery: '',
  }
  return createStore(initial, (read, publish) => ({
    sortBy: (column: Pick<TableColumn, 'name' | 'kind'>, multi = false, defaultSort?: TableSort | null) => {
      const current = defaultSort === undefined ? read() : resolveTableState(read(), defaultSort)
      publish({
        ...current,
        sorts: nextSorts(current.sorts, column.name, column.kind, multi),
        pageNumber: 1,
      })
    },
    setPage: (pageNumber: number) => {
      const current = read()
      if (current.pageNumber === pageNumber) return
      publish({ ...current, pageNumber })
    },
    openSearch: () => {
      const current = read()
      if (current.searchOpen) return
      publish({ ...current, searchOpen: true })
    },
    closeSearch: () => {
      const current = read()
      if (!current.searchOpen && current.searchQuery === '') return
      publish({ ...current, searchOpen: false, searchQuery: '', pageNumber: 1 })
    },
    toggleSearch: () => {
      const current = read()
      if (current.searchOpen) {
        publish({ ...current, searchOpen: false, searchQuery: '', pageNumber: 1 })
      } else {
        publish({ ...current, searchOpen: true })
      }
    },
    setSearchQuery: (searchQuery: string) => {
      const current = read()
      if (current.searchQuery === searchQuery) return
      publish({ ...current, searchQuery, pageNumber: 1 })
    },
  }))
}
