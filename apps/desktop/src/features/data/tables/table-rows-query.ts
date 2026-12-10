import type { TableViewState } from '~/features/data/tables/table-view-reducer'
import { readTableView } from '~/features/data/tables/table-view-store'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

export function tableRowsQuery(table: string, state: TableViewState) {
  const { sort, page } = state.grid
  const { filters } = state
  return {
    queryKey: queryKeys.tableRows.page(table, sort, filters, page),
    queryFn: () =>
      client.tableRows(table, {
        sort,
        filters,
        offset: page.pageIndex * page.pageSize,
        limit: page.pageSize,
      }),
  }
}

export function tableRowsAhead(table: string) {
  return tableRowsQuery(table, readTableView(table))
}
