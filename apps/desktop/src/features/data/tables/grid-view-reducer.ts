import type { Page } from '~/components/data-grid/pagination'
import type { SortSpec } from '~/lib/engine'

export type GridView = { sort: SortSpec[]; page: Page; hidden: string[] }

export type GridViewEvent =
  | { type: 'sort-changed'; sort: SortSpec[] }
  | { type: 'page-changed'; page: Page }
  | { type: 'columns-hidden'; hidden: string[] }

export const gridView = (hidden: string[]): GridView => ({
  sort: [],
  page: { pageIndex: 0, pageSize: 50 },
  hidden,
})

export function gridViewReducer(view: GridView, event: GridViewEvent): GridView {
  switch (event.type) {
    case 'sort-changed':
      return onFirstPage({ ...view, sort: event.sort })
    case 'page-changed':
      return { ...view, page: event.page }
    case 'columns-hidden':
      return { ...view, hidden: event.hidden }
  }
}

export const onFirstPage = (view: GridView): GridView => ({ ...view, page: { ...view.page, pageIndex: 0 } })

export const viewOfNewResult = (view: GridView): GridView => onFirstPage({ ...view, sort: [], hidden: [] })
