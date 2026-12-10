import { pivotDisplayLabel, type PivotDisplayMode } from '~/features/dashboard/widgets/pivot'
import type { WidgetDef } from '~/lib/engine'
import { createStore } from '~/lib/store'

export interface WidgetViewState {
  viewAsTable: boolean
  pivotDisplay: PivotDisplayMode
}

export type ActiveModePill = { kind: 'table'; label: string } | { kind: 'pivot-display'; label: string }

export function canViewAsTable(type: WidgetDef['type']): boolean {
  switch (type) {
    case 'bar':
    case 'line':
    case 'area':
    case 'pie':
    case 'funnel':
    case 'waterfall':
    case 'scatter':
      return true
    case 'table':
    case 'pivot':
    case 'kpi':
    case 'cohort':
      return false
  }
}

export function resolveWidgetView(
  state: WidgetViewState,
  type: WidgetDef['type'],
  inEditor: boolean,
): WidgetViewState {
  if (inEditor) return { viewAsTable: false, pivotDisplay: 'values' }
  return {
    viewAsTable: canViewAsTable(type) && state.viewAsTable,
    pivotDisplay: type === 'pivot' ? state.pivotDisplay : 'values',
  }
}

export function activeModePill(
  type: WidgetDef['type'],
  state: WidgetViewState,
  inEditor: boolean,
): ActiveModePill | null {
  const resolved = resolveWidgetView(state, type, inEditor)
  if (resolved.viewAsTable) return { kind: 'table', label: 'Table' }
  if (resolved.pivotDisplay !== 'values') {
    return { kind: 'pivot-display', label: pivotDisplayLabel(resolved.pivotDisplay) }
  }
  return null
}

const INITIAL_VIEW: WidgetViewState = { viewAsTable: false, pivotDisplay: 'values' }

export function createWidgetViewStore() {
  return createStore(INITIAL_VIEW, (read, publish) => ({
    toggleViewAsTable: () => {
      const current = read()
      publish({ ...current, viewAsTable: !current.viewAsTable })
    },
    exitViewAsTable: () => {
      const current = read()
      if (!current.viewAsTable) return
      publish({ ...current, viewAsTable: false })
    },
    setPivotDisplay: (pivotDisplay: PivotDisplayMode) => {
      const current = read()
      if (current.pivotDisplay === pivotDisplay) return
      publish({ ...current, pivotDisplay })
    },
    resetPivotDisplay: () => {
      const current = read()
      if (current.pivotDisplay === 'values') return
      publish({ ...current, pivotDisplay: 'values' })
    },
  }))
}
