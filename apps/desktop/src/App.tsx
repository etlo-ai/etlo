import { lazy, Suspense, useRef, type CSSProperties } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { ServerCrashIcon } from 'lucide-react'
import {
  handleSidecarRestart,
  sidebarView,
  syncWorkspaceView,
  toastClearanceRef,
  viewBehind,
  viewExists,
  viewLabel,
  workspacePanelPlacement,
  workspaceShortcutAction,
  workspaceSlotsStore,
} from '~/app-root-store'
import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { SidebarInset, SidebarProvider } from '~/components/ui/sidebar'
import { SidebarPane } from '~/components/ui/sidebar-pane'
import { forgetInvitationInUrl, invitationInUrl } from '~/features/auth/invitation'
import { useAgentPage } from '~/features/chat/agent-page'
import {
  askAgent,
  askFromEditor,
  askInNewChat,
  prefillFromEditor,
  prefillInNewChat,
} from '~/features/chat/ask-agent'
import type { ChatPage } from '~/features/chat/chat-panel'
import { FloatingAgentTrigger } from '~/features/chat/floating-chat-chrome'
import { useAgentPanel } from '~/features/chat/setup-status'
import { panelRowRef, usePanelRoomToEdit } from '~/features/chat/use-panel-width'
import { dashboardInUrl } from '~/features/dashboard/dashboard-data'
import { dashboardSwitchStore, usePendingDashboardSwitch } from '~/features/dashboard/use-dashboard-switch'
import { metricInUrl, widgetInUrl } from '~/features/explore/explore-state'
import { preloadWorkspaceView, WorkspaceTabPanels } from '~/workspace-content'
import type { SettingsSection } from '~/features/settings/settings-nav'
import { AgentPageActions, AgentToggle, AppHeader, SidebarToggle } from '~/features/shell/app-header'
import { AppSidebar } from '~/features/shell/app-sidebar'
import { DisconnectAction, EmbeddedDragStrip } from '~/features/shell/embedded-bar'
import { editorRequestStore } from '~/features/shell/editor-request-store'
import { LoadingScreen, useBootHandOff, useFirstShowing } from '~/features/shell/loading-screen'
import { NewerEngineBanner } from '~/features/shell/newer-engine-banner'
import type { TabBarProps } from '~/features/shell/tab-bar'
import { hasExplicitUrlView, tabViewOf } from '~/features/shell/tabs-reducer'
import { attachSidebarWidth, readSidebarWidthState } from '~/features/shell/use-sidebar-width'
import { reportToShell, useShell } from '~/features/shell/shell'
import {
  agentPanelOpened,
  agentPanelState,
  columnOpen,
  displayedSettingsSection,
  editorTabShown,
  openedForEdit,
  searchOpen,
  settingsSection,
} from '~/features/shell/shell-reducer'
import { useEngineEvents } from '~/hooks/use-engine-events'
import { useIsMobile } from '~/hooks/use-mobile'
import { clearSyncProgress } from '~/hooks/use-sync-progress'
import { useWorkspaceTabs } from '~/hooks/use-workspace-tabs'
import {
  dashboardOf,
  startingView,
  tableInUrl,
  viewInUrl,
  viewToShow,
  type WorkspaceView,
} from '~/hooks/workspace-view'
import { served, useMe, useVersion } from '~/lib/auth'
import { deferredComponent } from '~/lib/deferred-component'
import { desktop } from '~/lib/desktop'
import { useMount, useStore } from '~/lib/effect-store'
import { useFormatting } from '~/lib/formatting'
import { client, EngineError, reloadEngine } from '~/lib/engine'
import { useKeymap } from '~/lib/keymap'
import { queryKeys } from '~/lib/query-keys'
import { clearUnauthorized, useUnauthorized } from '~/lib/session'
import { useSetupOpen } from '~/lib/setup-flow'
import { cn } from '~/lib/cn'

const SettingsDialog = deferredComponent(() =>
  import('~/features/settings/settings-dialog').then((m) => m.SettingsDialog),
)
const SearchDialog = deferredComponent(() =>
  import('~/features/shell/search-dialog').then((m) => m.SearchDialog),
)
const ChatPanel = deferredComponent(() => import('~/features/chat/chat-panel').then((m) => m.ChatPanel))
const AcceptInvitationScreen = lazy(() =>
  import('~/features/auth/accept-invitation-screen').then((m) => ({ default: m.AcceptInvitationScreen })),
)
const SetupScreen = lazy(() =>
  import('~/features/auth/setup-screen').then((m) => ({ default: m.SetupScreen })),
)
const SignInScreen = lazy(() =>
  import('~/features/auth/sign-in-screen').then((m) => ({ default: m.SignInScreen })),
)
const NoAccessScreen = lazy(() =>
  import('~/features/auth/sign-in-screen').then((m) => ({ default: m.NoAccessScreen })),
)

interface Retry {
  run: () => void
  pending: boolean
}

function EngineUnreachable({ message, retry }: { message: string; retry?: Retry }) {
  return (
    <div className="relative flex h-svh flex-col items-center justify-center gap-4 p-6">
      <EmbeddedDragStrip />
      <Empty className="flex-none">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ServerCrashIcon />
          </EmptyMedia>
          <EmptyTitle>Can't reach the data engine</EmptyTitle>
          <EmptyDescription>{message}</EmptyDescription>
        </EmptyHeader>
        {retry && (
          <EmptyContent>
            <Button variant="outline" pending={retry.pending} onClick={retry.run}>
              Retry
            </Button>
          </EmptyContent>
        )}
      </Empty>
      <DisconnectAction />
    </div>
  )
}

const statusOf = (error: Error | null) => (error instanceof EngineError ? error.status : undefined)

function useSidecarRestarts() {
  const queryClient = useQueryClient()
  useMount(() =>
    desktop?.onEngineChanged(() =>
      handleSidecarRestart({
        reloadEngine,
        clearUnauthorized,
        clearSyncProgress,
        invalidateQuery: (queryKey) => void queryClient.invalidateQueries({ queryKey }),
      }),
    ),
  )
}

async function stopSharing() {
  await desktop?.sharing.set({ enabled: false })
}

function SignedOutScreen({ auth }: { auth: string | undefined }) {
  if (auth !== 'session' || !served) {
    return <EngineUnreachable message="The engine refused this app's credential. Restart the app." />
  }
  const invitation = invitationInUrl()
  return (
    <Suspense fallback={<LoadingScreen />}>
      {invitation ? <AcceptInvitationScreen invitationId={invitation} /> : <SignInScreen />}
    </Suspense>
  )
}

export function App() {
  useBootHandOff()
  useSidecarRestarts()
  const version = useVersion()
  const me = useMe()
  const unauthorized = useUnauthorized()
  const setupOpen = useSetupOpen()

  if (version.error) {
    return (
      <EngineUnreachable
        message={version.error.message}
        retry={{ run: () => void version.refetch(), pending: version.isFetching }}
      />
    )
  }
  if (!version.data) return <LoadingScreen />
  if (version.data.setup) {
    if (served) {
      return (
        <Suspense fallback={<LoadingScreen />}>
          <SetupScreen />
        </Suspense>
      )
    }
    if (setupOpen) {
      return (
        <Suspense fallback={<LoadingScreen />}>
          <SetupScreen onSkip={stopSharing} />
        </Suspense>
      )
    }
  }
  if (unauthorized || statusOf(me.error) === 401) return <SignedOutScreen auth={version.data.auth} />
  if (statusOf(me.error) === 403 && me.error) {
    return (
      <Suspense fallback={<LoadingScreen />}>
        <NoAccessScreen message={me.error.message} />
      </Suspense>
    )
  }
  if (me.error) {
    return (
      <EngineUnreachable
        message={me.error.message}
        retry={{ run: () => void me.refetch(), pending: me.isFetching }}
      />
    )
  }
  if (me.isPending) return <LoadingScreen />
  return <Workspace />
}

const openSettings = (section: SettingsSection = 'general') =>
  reportToShell({ type: 'settings-opened', section })
const openAgentSettings = () => openSettings('agent')

function useWorkspaceLifecycle(startNewChat: () => void, floatingOpen: boolean, chatPage: boolean) {
  useMount(() => {
    forgetInvitationInUrl()
    return () => {
      reportToShell({ type: 'workspace-closed' })
      editorRequestStore.close()
      workspaceSlotsStore.clear()
      dashboardSwitchStore.dispose()
    }
  })
  useKeymap('workspace', (event, context) => {
    if (event.key === 'Escape' && floatingOpen && !context.popupOpen) {
      reportToShell({ type: 'agent-closed' })
      return true
    }
    const action = workspaceShortcutAction(event)
    if (!action) return false
    switch (action) {
      case 'settings':
        reportToShell({ type: 'settings-shortcut-pressed' })
        break
      case 'search':
        reportToShell({ type: 'search-shortcut-pressed' })
        break
      case 'new-chat':
        startNewChat()
        break
      case 'toggle-agent':
        if (chatPage || context.popupOpen) return false
        reportToShell({ type: 'column-toggled' })
        break
    }
    return true
  })
}

function OverviewError({ message, retry }: { message: string; retry: Retry }) {
  return (
    <Empty className="h-full">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ServerCrashIcon />
        </EmptyMedia>
        <EmptyTitle>Can't reach the data engine</EmptyTitle>
        <EmptyDescription>{message}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" pending={retry.pending} onClick={retry.run}>
          Retry
        </Button>
      </EmptyContent>
    </Empty>
  )
}

function mountDevProofBridge(options: {
  queryClient: QueryClient
  navigate: (next: WorkspaceView) => void
  readView: () => WorkspaceView | undefined
}) {
  if (!import.meta.env.DEV && import.meta.env.VITE_PROOF_BRIDGE !== '1') return undefined
  let cancelled = false
  let cleanup: (() => void) | undefined
  async function attach() {
    const { installDevProofBridge, settingsSectionInUrl } = await import('~/features/shell/dev-proof-bridge')
    if (cancelled) return
    const initialSettings = settingsSectionInUrl()
    if (initialSettings) openSettings(initialSettings)
    cleanup = installDevProofBridge(options)
  }
  void attach()
  return () => {
    cancelled = true
    cleanup?.()
  }
}

function Workspace() {
  useEngineEvents()
  useFormatting()
  const queryClient = useQueryClient()
  const roomToEdit = usePanelRoomToEdit()
  const slots = useStore(workspaceSlotsStore)
  const columnShown = useShell(columnOpen)
  const narrowWindow = useIsMobile()
  const switchPendingId = usePendingDashboardSwitch()
  const overview = useQuery({ queryKey: queryKeys.overview, queryFn: () => client.overview() })
  const scroller = useRef<HTMLElement>(null)
  const resolveView = (candidate: WorkspaceView) =>
    viewToShow(candidate, overview.data?.dashboards, (table) =>
      viewExists({ kind: 'table', table }, overview.data),
    )
  const tabsState = useWorkspaceTabs({
    scroller,
    start: () => startingView(dashboardInUrl(), widgetInUrl(), viewInUrl(), tableInUrl(), metricInUrl()),
    explicitUrl: hasExplicitUrlView(dashboardInUrl(), viewInUrl(), tableInUrl(), metricInUrl()),
    exists: (candidate) => viewExists(candidate, overview.data),
    toShow: resolveView,
    scrollPaused: (candidate) => candidate.kind === 'dashboard' && candidate.id === switchPendingId,
    onViewChange: (next, previous) => syncWorkspaceView(next, previous, queryClient),
  })
  const view = tabsState.view
  const { navigate, openTab, readView } = tabsState
  useMount(() =>
    mountDevProofBridge({
      queryClient,
      navigate: (next) => openTab(next, false),
      readView,
    }),
  )
  const chatPage = view?.kind === 'chat'
  const openDashboard = dashboardOf(view)
  const showAgentPage = () => {
    if (chatPage) return
    const existing = tabsState.tabs.find((tab) => tabViewOf(tab, resolveView).kind === 'chat')
    if (existing) tabsState.activateTab(existing.id)
    else openTab({ kind: 'chat' }, true)
  }
  const agentPage = useAgentPage({
    showing: chatPage,
    openDashboard,
    dashboards: overview.data?.dashboards,
    show: showAgentPage,
  })
  const panelState = useShell(agentPanelState)
  const panelOpened = useShell(agentPanelOpened)
  const editorActive = useShell((state) => editorTabShown(state, chatPage) !== undefined)
  const floatingChat = !chatPage && !editorActive
  const mountChat = chatPage || editorActive || panelOpened || panelState !== 'closed'
  const { startNewChat } = agentPage
  useWorkspaceLifecycle(startNewChat, floatingChat && panelState === 'open', chatPage)

  const shownSettingsSection = useShell(settingsSection)
  const shownSettingsContent = useShell(displayedSettingsSection)
  const shownSearch = useShell(searchOpen)
  const agentPanel = useAgentPanel()
  const { loaded, entering } = useFirstShowing(overview.data, agentPanel.settled)
  const behind = tabsState.previous ?? viewBehind(view)
  const backTo = viewLabel(behind, overview.data)
  const goBack = tabsState.previous ? tabsState.back : () => navigate(behind)
  const tabBar: TabBarProps = {
    tabs: tabsState.tabs.map((tab) => {
      const shown = tabViewOf(tab, resolveView)
      return {
        id: tab.id,
        kind: shown.kind,
        title: viewLabel(shown, overview.data),
        pinned: tab.pinned,
        dashboardId: dashboardOf(shown),
      }
    }),
    activeId: tabsState.activeId,
    canReopen: tabsState.canReopen,
    actions: {
      onActivate: tabsState.activateTab,
      onClose: tabsState.closeTab,
      onCloseOthers: tabsState.closeOtherTabs,
      onCloseRight: tabsState.closeTabsToRight,
      onReopenClosed: tabsState.reopenClosedTab,
      onTogglePin: tabsState.togglePinTab,
      onDuplicate: tabsState.duplicateTab,
      onReorder: tabsState.reorderTab,
      onNewTab: () => openTab({ kind: 'chat' }, true),
      onPreloadView: preloadWorkspaceView,
    },
  }

  const columnSlot = {
    settings: slots.settings,
    prefillAgent: prefillFromEditor,
    composer: slots.composer,
    askAgent: askFromEditor,
    askInNewChat,
    prefillInNewChat,
    roomToEdit: !narrowWindow && roomToEdit,
  }
  const page: ChatPage | undefined = chatPage
    ? {
        cardOpen: agentPage.cardOpen,
        onPickDashboard: agentPage.pickDashboard,
        onOpenHistory: () => openTab({ kind: 'history' }),
        onManageEngines: () => openSettings('sharing'),
      }
    : undefined
  const panelOverlays = narrowWindow && !chatPage && editorActive
  const panelPlacement = workspacePanelPlacement({
    panelOverlays,
    columnShown,
    chatPage,
    floating: floatingChat,
  })
  const offsetForEdit = useShell(openedForEdit) && !panelOverlays
  const activeDashboardTitle = agentPage.dashboardId
    ? overview.data?.dashboards.find((dashboard) => dashboard.id === agentPage.dashboardId)?.title
    : undefined

  const overviewData = overview.data
  if (!overview.error && (!loaded || !overviewData || !view)) return <LoadingScreen />
  const content =
    overview.error || !overviewData || !view ? (
      <OverviewError
        message={overview.error?.message ?? 'Workspace overview could not be loaded.'}
        retry={{ run: () => void overview.refetch(), pending: overview.isFetching }}
      />
    ) : (
      <WorkspaceTabPanels
        tabs={tabsState.tabs}
        activeId={tabsState.activeId}
        activeView={view}
        warmTabIds={tabsState.warmTabIds}
        resolveView={resolveView}
        headerSlot={slots.header}
        columnSlot={columnSlot}
        overview={overviewData}
        backTo={backTo}
        onBack={goBack}
        onNavigate={navigate}
        onOpenTab={openTab}
        onPrefillInNewChat={prefillInNewChat}
      />
    )

  const initialSidebar = readSidebarWidthState()
  return (
    <SidebarProvider
      ref={attachSidebarWidth}
      className="h-svh"
      style={{ '--sidebar-width': `${initialSidebar.width}px` } as CSSProperties}
      data-entering={entering || undefined}
      data-sidebar-resizing={initialSidebar.dragging || undefined}
    >
      <AppSidebar
        overview={overview.data}
        view={sidebarView(view)}
        onNavigate={(next, inNewTab) => openTab(next, inNewTab)}
        onNavigateInCurrentTab={(next) => navigate(next)}
        onPreload={{
          view: (next) => preloadWorkspaceView(next.kind),
          search: () => void SearchDialog.preload(),
          chat: () => void ChatPanel.preload(),
          settings: () => void SettingsDialog.preload(),
        }}
        onOpenSettings={() => openSettings()}
        onSearch={() => reportToShell({ type: 'search-opened' })}
        onNewChat={startNewChat}
      />
      {shownSearch && (
        <SearchDialog
          open
          onOpenChange={(next) => reportToShell({ type: next ? 'search-opened' : 'search-closed' })}
          overview={overview.data}
          onNavigate={(next) => openTab(next)}
          onOpenSettings={() => openSettings()}
          onPreloadSettings={() => void SettingsDialog.preload()}
          onAsk={askAgent}
        />
      )}
      {shownSettingsSection !== undefined && (
        <SettingsDialog
          open
          section={shownSettingsContent}
          onSelectSection={(section) => reportToShell({ type: 'settings-section-picked', section })}
          onClose={() => reportToShell({ type: 'settings-closed' })}
          workspacePath={overview.data?.workspace}
        />
      )}
      <SidebarInset
        ref={panelRowRef}
        className={cn('relative min-h-0 overflow-hidden', chatPage ? 'flex-col' : 'flex-row')}
      >
        <div
          ref={toastClearanceRef({
            columnShown,
            panelOverlays,
            chatPage,
            floating: floatingChat,
          })}
          className={cn('flex min-w-0 flex-col', chatPage ? 'shrink-0' : 'flex-1')}
        >
          <AppHeader tabBar={tabBar} actionsRef={chatPage ? undefined : workspaceSlotsStore.setHeader}>
            {chatPage ? (
              <AgentPageActions
                cardOpen={agentPage.cardOpen}
                onToggleCard={agentPage.toggleCard}
                onOpenSettings={openAgentSettings}
              />
            ) : editorActive ? (
              <AgentToggle open={columnShown} onToggle={() => reportToShell({ type: 'column-toggled' })} />
            ) : (
              <FloatingAgentTrigger
                panelState={panelState}
                onToggle={() => reportToShell({ type: 'column-toggled' })}
              />
            )}
          </AppHeader>
          <SidebarPane className={chatPage ? 'hidden' : undefined}>
            <NewerEngineBanner />
            <main
              ref={scroller}
              style={
                { '--edit-column-offset': offsetForEdit ? 'var(--panel-width, 0px)' : '0px' } as CSSProperties
              }
              data-scroll-pane=""
              className="enter-stagger flex-1 overflow-auto"
            >
              {content}
            </main>
          </SidebarPane>
        </div>
        <div className={panelPlacement}>
          {mountChat && (
            <ChatPanel
              page={page}
              floatingState={floatingChat ? panelState : undefined}
              overlay={panelOverlays}
              dashboardId={agentPage.dashboardId}
              dashboardTitle={activeDashboardTitle}
              onOpenDashboard={(id) => {
                reportToShell({ type: 'dashboard-opened-from-chat' })
                openTab({ kind: 'dashboard', id })
              }}
              onOpenSettings={openAgentSettings}
              onOpenFullPage={showAgentPage}
              editor={{
                settingsSlot: workspaceSlotsStore.setSettings,
                composerSlot: workspaceSlotsStore.setComposer,
              }}
            />
          )}
        </div>
      </SidebarInset>
      {/* Electron: drag regions resolve in document order, not by stacking, so a no-drag element must come
          after the drag region it covers. */}
      <SidebarToggle />
    </SidebarProvider>
  )
}
