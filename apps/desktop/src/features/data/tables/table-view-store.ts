import {
  tableViewReducer,
  tableViewState,
  type TableViewEvent,
  type TableViewState,
} from '~/features/data/tables/table-view-reducer'
import { useSelector } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

type TableViewsState = Readonly<Record<string, TableViewState>>

function createTableViewsStore() {
  return createStore<
    TableViewsState,
    {
      dispatch: (table: string, event: TableViewEvent) => void
      read: (table: string) => TableViewState
    }
  >({}, (read, publish) => ({
    dispatch: (table, event) => {
      const all = read()
      const current = all[table] ?? tableViewState()
      const next = tableViewReducer(current, event)
      if (next === current) return
      publish({ ...all, [table]: next })
    },
    read: (table) => read()[table] ?? tableViewState(),
  }))
}

const tableViewsStore = createTableViewsStore()

export function useTableView(table: string): TableViewState {
  return useSelector(tableViewsStore, (views) => views[table]) ?? tableViewState()
}

export function readTableView(table: string): TableViewState {
  return tableViewsStore.read(table)
}

export function dispatchTableView(table: string, event: TableViewEvent) {
  tableViewsStore.dispatch(table, event)
}
