import type { FilterValues } from '../dashboards/filters.ts'
import type { DashboardDef } from '../shared/types.ts'

export interface DraftScope {
  dashboardId: string
  turnId: string
  filterValues?: FilterValues
}

export interface EditorContext {
  selected?: string
  filterValues?: FilterValues
  draft?: DashboardDef
}

export function draftScopeOf(
  context: { dashboardId?: string; editor?: EditorContext },
  turnId: string,
): DraftScope | undefined {
  if (!context.editor || !context.dashboardId) return undefined
  return { dashboardId: context.dashboardId, turnId, filterValues: context.editor.filterValues }
}
