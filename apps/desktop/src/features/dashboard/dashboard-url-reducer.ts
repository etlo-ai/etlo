import { filterParam } from '~/features/dashboard/dashboard-data'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { encodeSelectValue } from '~/features/dashboard/filters/filter-reading'
import { urlWithoutExplore } from '~/features/explore/explore-state'
import type { EffectStore, Exec } from '~/lib/effect-store'
import type { DashboardFilter, FilterValue, SelectItemValue } from '~/lib/engine'
import type { ReadableStore } from '~/lib/store'

const EDIT_PARAM = 'edit'

export function readEditMode(search: string) {
  return new URLSearchParams(search).has(EDIT_PARAM)
}

export function urlWithDashboardState(href: string, id: string, filters: FilterState, editing: boolean) {
  const url = urlWithoutExplore(href)
  url.searchParams.set('dashboard', id)
  if (Object.keys(filters).length > 0) url.searchParams.set(filterParam(id), JSON.stringify(filters))
  else url.searchParams.delete(filterParam(id))
  if (editing) url.searchParams.set(EDIT_PARAM, '')
  else url.searchParams.delete(EDIT_PARAM)
  return url
}

export function urlWithoutDashboard(href: string) {
  const url = new URL(href)
  url.searchParams.delete('dashboard')
  url.searchParams.delete(EDIT_PARAM)
  return url
}

export interface DashboardUrlState {
  id: string
  filters: FilterState
  editing: boolean
}

export type DashboardUrlEvent =
  | { type: 'filters-replaced'; filters: FilterState }
  | { type: 'filter-applied'; filterId: string; value: FilterValue }
  | { type: 'filter-cleared'; filterId: string }
  | { type: 'filters-drilled'; values: FilterState }
  | { type: 'url-popped'; filters: FilterState }
  | { type: 'edit-mode-changed'; editing: boolean }

export type DashboardUrlEffect =
  | { type: 'watch-url'; id: string }
  | { type: 'replace-url'; id: string; filters: FilterState; editing: boolean }
  | { type: 'push-url'; id: string; filters: FilterState; editing: boolean }

export function startDashboardUrl(
  id: string,
  filters: FilterState,
  editing: boolean,
  exec: Exec<DashboardUrlEffect>,
): DashboardUrlState {
  exec({ type: 'watch-url', id })
  return { id, filters, editing }
}

export function dashboardUrlReducer(
  state: DashboardUrlState,
  event: DashboardUrlEvent,
  exec: Exec<DashboardUrlEffect>,
): DashboardUrlState {
  switch (event.type) {
    case 'filters-replaced': {
      const next = { ...state, filters: event.filters }
      exec({ type: 'replace-url', id: next.id, filters: next.filters, editing: next.editing })
      return next
    }
    case 'filter-applied': {
      const next = { ...state, filters: { ...state.filters, [event.filterId]: event.value } }
      exec({ type: 'replace-url', id: next.id, filters: next.filters, editing: next.editing })
      return next
    }
    case 'filter-cleared': {
      if (!(event.filterId in state.filters)) return state
      const { [event.filterId]: _, ...rest } = state.filters
      const next = { ...state, filters: rest }
      exec({ type: 'replace-url', id: next.id, filters: next.filters, editing: next.editing })
      return next
    }
    case 'filters-drilled': {
      const next = { ...state, filters: { ...state.filters, ...event.values } }
      exec({ type: 'push-url', id: next.id, filters: next.filters, editing: next.editing })
      return next
    }
    case 'url-popped':
      return { ...state, filters: event.filters }
    case 'edit-mode-changed': {
      if (state.editing === event.editing) return state
      const next = { ...state, editing: event.editing }
      exec({ type: 'replace-url', id: next.id, filters: next.filters, editing: next.editing })
      return next
    }
  }
}

function subscribeFilters(store: ReadableStore<DashboardUrlState>, listener: () => void) {
  let previous = store.getSnapshot().filters
  return store.subscribe(() => {
    const current = store.getSnapshot().filters
    if (Object.is(previous, current)) return
    previous = current
    listener()
  })
}

export function createDashboardUrlActions(store: EffectStore<DashboardUrlState, DashboardUrlEvent>) {
  const filterStateStore: ReadableStore<FilterState> = {
    getSnapshot: () => store.getSnapshot().filters,
    subscribe: (listener) => subscribeFilters(store, listener),
  }
  return {
    filterStateStore,
    replaceFilters: (filters: FilterState) => store.dispatch({ type: 'filters-replaced', filters }),
    applyFilter: (filter: DashboardFilter, value: SelectItemValue) =>
      store.dispatch({
        type: 'filter-applied',
        filterId: filter.id,
        value: encodeSelectValue('include', [value], Boolean(filter.multiple)),
      }),
    clearFilter: (filterId: string) => store.dispatch({ type: 'filter-cleared', filterId }),
    drillInto: (values: FilterState) => store.dispatch({ type: 'filters-drilled', values }),
    setEditMode: (editing: boolean) => store.dispatch({ type: 'edit-mode-changed', editing }),
  }
}
