import {
  gridView,
  gridViewReducer,
  onFirstPage,
  type GridView,
  type GridViewEvent,
} from '~/features/data/tables/grid-view-reducer'
import type { ColumnFilter } from '~/lib/engine'
import { createStore } from '~/lib/store'

export interface RowsBehindTableState {
  grid: GridView
  filters: ColumnFilter[]
}

export interface RowsBehindView extends RowsBehindTableState {
  scopeKey: string
  activeLeg: string | null
  byLeg: Record<string, RowsBehindTableState>
}

const EMPTY_TABLE_STATE: RowsBehindTableState = { grid: gridView([]), filters: [] }

export function legViewOf(state: RowsBehindView, legId: string): RowsBehindTableState {
  return state.byLeg[legId] ?? EMPTY_TABLE_STATE
}

export function resolveRowsBehindView(state: RowsBehindView, scopeKey: string): RowsBehindView {
  if (state.scopeKey === scopeKey) return state
  return {
    scopeKey,
    grid: gridView([]),
    filters: [],
    activeLeg: state.activeLeg,
    byLeg: {},
  }
}

export function createRowsBehindStore(initialLeg: string | null = null, initialScopeKey = '') {
  const start: RowsBehindView = {
    scopeKey: initialScopeKey,
    grid: gridView([]),
    filters: [],
    activeLeg: initialLeg,
    byLeg: {},
  }
  const currentFor = (read: () => RowsBehindView, scopeKey?: string) =>
    scopeKey === undefined ? read() : resolveRowsBehindView(read(), scopeKey)
  return createStore(start, (read, publish) => ({
    report: (event: GridViewEvent, scopeKey?: string) => {
      const current = currentFor(read, scopeKey)
      publish({ ...current, grid: gridViewReducer(current.grid, event) })
    },
    filter: (filters: ColumnFilter[], scopeKey?: string) => {
      const current = currentFor(read, scopeKey)
      publish({ ...current, grid: onFirstPage(current.grid), filters })
    },
    selectLeg: (legId: string, scopeKey?: string) => {
      const current = currentFor(read, scopeKey)
      publish({ ...current, activeLeg: legId })
    },
    reportFor: (legId: string, event: GridViewEvent, scopeKey?: string) => {
      const current = currentFor(read, scopeKey)
      const leg = legViewOf(current, legId)
      publish({
        ...current,
        byLeg: { ...current.byLeg, [legId]: { ...leg, grid: gridViewReducer(leg.grid, event) } },
      })
    },
    filterFor: (legId: string, filters: ColumnFilter[], scopeKey?: string) => {
      const current = currentFor(read, scopeKey)
      const leg = legViewOf(current, legId)
      publish({
        ...current,
        byLeg: { ...current.byLeg, [legId]: { grid: onFirstPage(leg.grid), filters } },
      })
    },
  }))
}
