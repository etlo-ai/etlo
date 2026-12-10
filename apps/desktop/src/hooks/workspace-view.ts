import type { DrillTarget } from '~/features/dashboard/drill/drill-actions'
import type { View } from '~/features/shell/app-sidebar'

export type WorkspaceView = Exclude<View, { kind: 'table' }> | DrillTarget

const SIMPLE_VIEW_KINDS = ['chat', 'data', 'metrics', 'connectors', 'community', 'history'] as const
type SimpleViewKind = (typeof SIMPLE_VIEW_KINDS)[number]
const SIMPLE_VIEWS = new Set<string>(SIMPLE_VIEW_KINDS)

export const viewInUrl = () => new URLSearchParams(window.location.search).get('view')

export const tableInUrl = () => new URLSearchParams(window.location.search).get('table')

function dashboardOrMetricView(
  urlDashboard: string | null,
  urlWidget: string | null,
  urlMetric: string | null,
): WorkspaceView | null {
  if (urlDashboard !== null) {
    return urlWidget === null
      ? { kind: 'dashboard', id: urlDashboard }
      : { kind: 'explore', dashboardId: urlDashboard, widgetId: urlWidget }
  }
  if (urlMetric !== null) return { kind: 'explore-metric', metricId: urlMetric }
  return null
}

export function startingView(
  urlDashboard: string | null,
  urlWidget: string | null = null,
  urlView: string | null = null,
  urlTable: string | null = null,
  urlMetric: string | null = null,
): WorkspaceView {
  const direct = dashboardOrMetricView(urlDashboard, urlWidget, urlMetric)
  if (direct) return direct
  if (urlTable) return { kind: 'table', table: urlTable }
  if (urlView && SIMPLE_VIEWS.has(urlView)) {
    return { kind: urlView as SimpleViewKind }
  }
  return { kind: 'chat' }
}

export function dashboardOf(view: WorkspaceView | undefined): string | undefined {
  if (view?.kind === 'dashboard') return view.id
  return view?.kind === 'explore' ? view.dashboardId : undefined
}

export function viewToShow(
  view: WorkspaceView,
  dashboards: readonly { id: string }[] | undefined,
  tableExists?: (table: string) => boolean,
): WorkspaceView | undefined {
  if (!dashboards) return undefined
  const id = dashboardOf(view)
  const gone =
    (id !== undefined && !dashboards.some((dashboard) => dashboard.id === id)) ||
    (view.kind === 'table' && tableExists !== undefined && !tableExists(view.table))
  return gone ? { kind: 'chat' } : view
}
