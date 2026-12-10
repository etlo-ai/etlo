import { memo } from 'react'
import { EditorColumnSlot, type EditorColumnSlotValue } from '~/features/shell/editor-column'
import { HeaderActionsSlot } from '~/features/shell/header-actions'
import { TabErrorBoundary } from '~/features/shell/tab-error-boundary'
import { tabViewOf, type WorkspaceTab } from '~/features/shell/tabs-reducer'
import type { WorkspaceView } from '~/hooks/workspace-view'
import { deferredComponent } from '~/lib/deferred-component'
import type { Overview } from '~/lib/engine'
import { keepsWarmDom } from '~/app-root-store'
import { TabActiveContext } from '~/lib/tab-active'

const DashboardView = deferredComponent(() =>
  import('~/features/dashboard/dashboard-view').then((m) => m.DashboardView),
)
const AddFromCommunity = deferredComponent(() =>
  import('~/features/community/add-from-community').then((m) => m.AddFromCommunity),
)
const CommunityView = deferredComponent(() => {
  void AddFromCommunity.preload()
  return import('~/features/community/community-view').then((m) => m.CommunityView)
})
const ConnectorsView = deferredComponent(() =>
  import('~/features/connectors/connectors-view').then((m) => m.ConnectorsView),
)
const DataView = deferredComponent(() => import('~/features/data/data-view').then((m) => m.DataView))
const MetricsView = deferredComponent(() =>
  import('~/features/metrics/metrics-view').then((m) => m.MetricsView),
)
const SqlView = deferredComponent(() => import('~/features/data/sql/sql-view').then((m) => m.SqlView))
const TableView = deferredComponent(() =>
  import('~/features/data/tables/table-view').then((m) => m.TableView),
)
const ExploreView = deferredComponent(() =>
  import('~/features/explore/explore-view').then((m) => m.ExploreView),
)
const MetricExploreView = deferredComponent(() =>
  import('~/features/explore/explore-view').then((m) => m.MetricExploreView),
)
const HistoryView = deferredComponent(() =>
  import('~/features/history/history-view').then((m) => {
    void import('~/features/history/diff-workers').then((w) => w.warmDiffHighlighter())
    return m.HistoryView
  }),
)

export function preloadWorkspaceView(kind: WorkspaceView['kind']) {
  switch (kind) {
    case 'data':
      void DataView.preload()
      return
    case 'metrics':
      void MetricsView.preload()
      return
    case 'table':
      void TableView.preload()
      return
    case 'sql':
      void SqlView.preload()
      return
    case 'connectors':
      void ConnectorsView.preload()
      return
    case 'community':
      void CommunityView.preload()
      void AddFromCommunity.preload()
      return
    case 'history':
      void HistoryView.preload()
      return
    case 'explore':
      void ExploreView.preload()
      return
    case 'explore-metric':
      void MetricExploreView.preload()
      return
    case 'dashboard':
      void DashboardView.preload()
      return
    case 'chat':
      return
  }
}

function WorkspaceContent({
  view,
  overview,
  backTo,
  onBack,
  onNavigate,
  onOpenTab,
  onPrefillInNewChat,
}: {
  view: WorkspaceView
  overview: Overview
  backTo: string
  onBack: () => void
  onNavigate: (view: WorkspaceView) => void
  onOpenTab: (view: WorkspaceView, inNewTab?: boolean) => void
  onPrefillInNewChat: (text: string) => void
}) {
  switch (view.kind) {
    case 'chat':
      return null
    case 'dashboard':
      return (
        <DashboardView
          id={view.id}
          title={overview.dashboards.find((dashboard) => dashboard.id === view.id)?.title}
          onNavigate={onNavigate}
          onOpenDashboard={(id) => onOpenTab({ kind: 'dashboard', id }, false)}
        />
      )
    case 'data':
      return (
        <DataView
          overview={overview}
          onOpenTable={(table) => onNavigate({ kind: 'table', table })}
          onBrowseCommunity={() => onOpenTab({ kind: 'community' })}
        />
      )
    case 'metrics':
      return (
        <MetricsView
          overview={overview}
          onExploreMetric={(metricId) => onNavigate({ kind: 'explore-metric', metricId })}
          onPrefillInNewChat={onPrefillInNewChat}
          onOpenTable={(table) => onNavigate({ kind: 'table', table })}
          onOpenDashboard={(id) => onNavigate({ kind: 'dashboard', id })}
        />
      )
    case 'table':
      return (
        <TableView
          key={view.table}
          table={view.table}
          backTo={backTo}
          onBack={onBack}
          onNavigate={onNavigate}
        />
      )
    case 'sql':
      return <SqlView key={view.sql} sql={view.sql} backTo={backTo} onBack={onBack} />
    case 'connectors':
      return (
        <ConnectorsView
          onStartInNewChat={onPrefillInNewChat}
          onBrowseCommunity={() => onOpenTab({ kind: 'community' })}
        />
      )
    case 'community':
      return <CommunityView actions={(connector) => <AddFromCommunity connector={connector} />} />
    case 'history':
      return <HistoryView onOpenDashboard={(id) => onOpenTab({ kind: 'dashboard', id })} />
    case 'explore':
      return (
        <ExploreView
          key={`${view.dashboardId}:${view.widgetId}`}
          dashboardId={view.dashboardId}
          widgetId={view.widgetId}
          openingPoint={view.point}
          backTo={backTo}
          onBack={onBack}
          onNavigate={onNavigate}
        />
      )
    case 'explore-metric':
      return (
        <MetricExploreView
          key={`metric:${view.metricId}`}
          metricId={view.metricId}
          openingPoint={view.point}
          backTo={backTo}
          onBack={onBack}
          onNavigate={onNavigate}
        />
      )
  }
}

interface WorkspaceTabPanelsProps {
  tabs: readonly WorkspaceTab[]
  activeId: string
  activeView: WorkspaceView
  warmTabIds: readonly string[]
  resolveView: (candidate: WorkspaceView) => WorkspaceView | undefined
  headerSlot: HTMLElement | null
  columnSlot: EditorColumnSlotValue
  overview: Overview
  backTo: string
  onBack: () => void
  onNavigate: (view: WorkspaceView) => void
  onOpenTab: (view: WorkspaceView, inNewTab?: boolean) => void
  onPrefillInNewChat: (text: string) => void
}

interface WorkspaceTabPanelProps {
  isActive: boolean
  view: WorkspaceView
  headerSlot: HTMLElement | null
  columnSlot: EditorColumnSlotValue
  overview: Overview
  backTo: string
  onBack: () => void
  onNavigate: (view: WorkspaceView) => void
  onOpenTab: (view: WorkspaceView, inNewTab?: boolean) => void
  onPrefillInNewChat: (text: string) => void
}

// oxlint-disable-next-line etlo/no-manual-memo -- skips re-rendering hidden warm tabs while switching between tabs
const WorkspaceTabPanel = memo(
  function WorkspaceTabPanel({
    isActive,
    view,
    headerSlot,
    columnSlot,
    overview,
    backTo,
    onBack,
    onNavigate,
    onOpenTab,
    onPrefillInNewChat,
  }: WorkspaceTabPanelProps) {
    return (
      <TabActiveContext.Provider value={isActive}>
        <div className={isActive ? 'contents' : 'hidden'} aria-hidden={!isActive || undefined}>
          <HeaderActionsSlot.Provider value={isActive ? headerSlot : null}>
            <EditorColumnSlot.Provider value={columnSlot}>
              <TabErrorBoundary resetKey={JSON.stringify(view)}>
                <WorkspaceContent
                  view={view}
                  overview={overview}
                  backTo={backTo}
                  onBack={onBack}
                  onNavigate={onNavigate}
                  onOpenTab={onOpenTab}
                  onPrefillInNewChat={onPrefillInNewChat}
                />
              </TabErrorBoundary>
            </EditorColumnSlot.Provider>
          </HeaderActionsSlot.Provider>
        </div>
      </TabActiveContext.Provider>
    )
  },
  (prev, next) => {
    if (!prev.isActive && !next.isActive) return true
    return (
      prev.isActive === next.isActive &&
      prev.view === next.view &&
      prev.overview === next.overview &&
      prev.headerSlot === next.headerSlot &&
      prev.backTo === next.backTo &&
      prev.columnSlot.settings === next.columnSlot.settings &&
      prev.columnSlot.composer === next.columnSlot.composer &&
      prev.columnSlot.roomToEdit === next.columnSlot.roomToEdit
    )
  },
)

export function WorkspaceTabPanels({
  tabs,
  activeId,
  activeView,
  warmTabIds,
  resolveView,
  headerSlot,
  columnSlot,
  overview,
  backTo,
  onBack,
  onNavigate,
  onOpenTab,
  onPrefillInNewChat,
}: WorkspaceTabPanelsProps) {
  const warmTabSet = new Set(warmTabIds)
  const inactiveColumnSlot: EditorColumnSlotValue = { ...columnSlot, settings: null, composer: null }
  return tabs.map((tab) => {
    const isActive = tab.id === activeId
    if (!isActive && !warmTabSet.has(tab.id)) return null
    const tabView = isActive ? activeView : tabViewOf(tab, resolveView)
    if (tabView.kind === 'chat') return null
    if (!isActive && !keepsWarmDom(tabView)) return null
    return (
      <WorkspaceTabPanel
        key={tab.id}
        isActive={isActive}
        view={tabView}
        headerSlot={headerSlot}
        columnSlot={isActive ? columnSlot : inactiveColumnSlot}
        overview={overview}
        backTo={backTo}
        onBack={onBack}
        onNavigate={onNavigate}
        onOpenTab={onOpenTab}
        onPrefillInNewChat={onPrefillInNewChat}
      />
    )
  })
}
