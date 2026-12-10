import type { QueryClient } from '@tanstack/react-query'
import { chatSubjectStore } from '~/features/chat/chat-subject-store'
import { dashboardSwitchStore } from '~/features/dashboard/dashboard-switch-store'
import type { View } from '~/features/shell/app-sidebar'
import { dashboardOf, type WorkspaceView } from '~/hooks/workspace-view'
import type { Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { createStore } from '~/lib/store'

export interface WorkspaceSlots {
  header: HTMLElement | null
  settings: HTMLElement | null
  composer: HTMLElement | null
}

const EMPTY_SLOTS: WorkspaceSlots = { header: null, settings: null, composer: null }

export function createWorkspaceSlotsStore() {
  return createStore<
    WorkspaceSlots,
    {
      setHeader: (element: HTMLElement | null) => void
      setSettings: (element: HTMLElement | null) => void
      setComposer: (element: HTMLElement | null) => void
      clear: () => void
    }
  >(
    EMPTY_SLOTS,
    (read, publish) => ({
      setHeader: (header) => publish({ ...read(), header }),
      setSettings: (settings) => publish({ ...read(), settings }),
      setComposer: (composer) => publish({ ...read(), composer }),
      clear: () => publish(EMPTY_SLOTS),
    }),
    (before, after) =>
      before.header === after.header &&
      before.settings === after.settings &&
      before.composer === after.composer,
  )
}

export const workspaceSlotsStore = createWorkspaceSlotsStore()

export const SIDECAR_INVALIDATED_KEYS = [
  queryKeys.engine,
  queryKeys.version,
  queryKeys.me,
  queryKeys.sharing,
  queryKeys.localMcpServer,
  queryKeys.limits,
  queryKeys.overview,
] as const

export interface SidecarRestartActions {
  reloadEngine: () => void
  clearUnauthorized: () => void
  clearSyncProgress: () => void
  invalidateQuery: (queryKey: readonly unknown[]) => void
}

export function handleSidecarRestart(actions: SidecarRestartActions) {
  actions.reloadEngine()
  actions.clearUnauthorized()
  actions.clearSyncProgress()
  for (const queryKey of SIDECAR_INVALIDATED_KEYS) actions.invalidateQuery(queryKey)
}

function semverParts(version: string) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  return match ? ([Number(match[1]), Number(match[2]), Number(match[3])] as const) : null
}

export function engineIsNewer(engineVersion: string | undefined, appVersion: string) {
  if (!engineVersion) return false
  const engine = semverParts(engineVersion)
  const app = semverParts(appVersion)
  if (!engine || !app) return false
  if (engine[0] !== app[0]) return engine[0] > app[0]
  if (engine[1] !== app[1]) return engine[1] > app[1]
  return engine[2] > app[2]
}

export function createDismissedVersionStore() {
  return createStore<string | null, { dismiss: (version: string) => void }>(null, (_read, publish) => ({
    dismiss: (version) => publish(version),
  }))
}

export const dismissedVersionStore = createDismissedVersionStore()

export type WorkspaceShortcutAction = 'settings' | 'search' | 'new-chat' | 'toggle-agent'

export interface ShortcutKeyEvent {
  defaultPrevented: boolean
  metaKey: boolean
  ctrlKey: boolean
  key: string
}

export function workspaceShortcutAction(event: ShortcutKeyEvent): WorkspaceShortcutAction | undefined {
  if (event.defaultPrevented || !(event.metaKey || event.ctrlKey)) return undefined
  if (event.key === ',') return 'settings'
  if (event.key === 'k') return 'search'
  if (event.key === 'n') return 'new-chat'
  if (event.key.toLowerCase() === 'j') return 'toggle-agent'
  return undefined
}

export function workspacePanelPlacement({
  panelOverlays,
  columnShown,
  chatPage,
  floating,
}: {
  panelOverlays: boolean
  columnShown: boolean
  chatPage: boolean
  floating: boolean
}): string {
  if (floating) return 'contents'
  if (panelOverlays && columnShown) return 'absolute inset-x-0 top-12 bottom-0 z-10 flex'
  if (chatPage || columnShown) return 'contents'
  return 'hidden'
}

interface ToastClearanceFlags {
  columnShown: boolean
  panelOverlays: boolean
  chatPage: boolean
  floating: boolean
}

function hasToastClearance({ columnShown, panelOverlays, chatPage, floating }: ToastClearanceFlags) {
  return columnShown && !panelOverlays && !chatPage && !floating
}

function applyToastClearance(node: HTMLElement | null) {
  if (node) document.documentElement.style.setProperty('--toast-clearance', 'var(--panel-width, 0px)')
}

function clearToastClearance(node: HTMLElement | null) {
  if (node) document.documentElement.style.setProperty('--toast-clearance', '0px')
}

export function toastClearanceRef(flags: ToastClearanceFlags) {
  return hasToastClearance(flags) ? applyToastClearance : clearToastClearance
}

export function viewExists(view: WorkspaceView, overview: Overview | undefined) {
  if (!overview) return true
  const dashboardId = dashboardOf(view)
  if (dashboardId !== undefined) return overview.dashboards.some((dashboard) => dashboard.id === dashboardId)
  if (view.kind !== 'table') return true
  if (view.table.startsWith('models.')) {
    return overview.models.some((model) => `models.${model.name}` === view.table)
  }
  return overview.sources.some((source) => source.tables.some((table) => table.name === view.table))
}

const dashboardTitle = (id: string, overview: Overview | undefined) =>
  overview?.dashboards.find((dashboard) => dashboard.id === id)?.title

export function viewBehind(view: WorkspaceView | undefined): WorkspaceView {
  if (view?.kind === 'explore-metric') return { kind: 'metrics' }
  return view?.kind === 'explore' ? { kind: 'dashboard', id: view.dashboardId } : { kind: 'data' }
}

export function sidebarView(view: WorkspaceView | undefined): View | undefined {
  if (view?.kind === 'explore-metric') return { kind: 'metrics' }
  if (view?.kind === 'sql') return { kind: 'data' }
  return view?.kind === 'explore' ? { kind: 'dashboard', id: view.dashboardId } : view
}

export function viewLabel(view: WorkspaceView, overview: Overview | undefined) {
  switch (view.kind) {
    case 'dashboard':
      return dashboardTitle(view.id, overview) ?? 'dashboard'
    case 'explore':
      return dashboardTitle(view.dashboardId, overview) ?? 'dashboard'
    case 'explore-metric':
      return view.metricId
    case 'chat':
      return 'Agent'
    case 'data':
      return 'Data'
    case 'metrics':
      return 'Metrics'
    case 'connectors':
      return 'Connectors'
    case 'community':
      return 'Community'
    case 'history':
      return 'History'
    case 'table':
      return view.table
    case 'sql':
      return 'SQL editor'
  }
}

const dashboardIdOf = (view: WorkspaceView | undefined) => (view?.kind === 'dashboard' ? view.id : undefined)

export const MAX_WARM_TABS = 3

export function keepsWarmDom(view: WorkspaceView): boolean {
  return view.kind !== 'dashboard'
}

export function nextWarmTabIds(
  current: readonly string[],
  activeId: string,
  openIds: readonly string[],
  limit = MAX_WARM_TABS,
): readonly string[] {
  const open = new Set(openIds)
  const kept: string[] = open.has(activeId) ? [activeId] : []
  for (const id of current) {
    if (kept.length >= limit) break
    if (id !== activeId && open.has(id)) kept.push(id)
  }
  return kept
}

export function syncWorkspaceView(
  next: WorkspaceView | undefined,
  previous: WorkspaceView | undefined,
  queryClient: QueryClient,
) {
  const prevId = dashboardIdOf(previous)
  const nextId = dashboardIdOf(next)
  chatSubjectStore.viewShown(dashboardOf(previous))
  chatSubjectStore.viewShown(dashboardOf(next))
  dashboardSwitchStore.viewChanged(nextId ?? null, prevId ?? null, queryClient)
}
