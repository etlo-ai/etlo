import {
  entryOnScreen,
  previousView,
  startOfHistory,
  viewHistoryReducer,
  type ViewEntry,
  type ViewHistory,
  type ViewRules,
} from '~/hooks/view-history-reducer'
import type { WorkspaceView } from '~/hooks/workspace-view'

const MAX_CLOSED = 20
const MAX_RESTORED_TABS = 30
const STORAGE_VERSION = 1

export interface WorkspaceTab {
  id: string
  pinned: boolean
  history: ViewHistory<WorkspaceView>
}

interface ClosedTab {
  view: WorkspaceView
  pinned: boolean
  index: number
}

export interface TabsState {
  tabs: WorkspaceTab[]
  activeId: string
  closed: ClosedTab[]
  nextId: number
}

interface PersistedTab {
  view: WorkspaceView
  pinned: boolean
}

export interface PersistedTabs {
  version: number
  tabs: PersistedTab[]
  activeIndex: number
}

export type TabsEvent =
  | { type: 'tab-opened'; view: WorkspaceView; inNewTab?: boolean; scrollTop: number }
  | { type: 'view-navigated'; view: WorkspaceView; scrollTop: number }
  | { type: 'tab-activated'; id: string; scrollTop: number }
  | { type: 'tab-closed'; id: string; scrollTop: number }
  | { type: 'other-tabs-closed'; keepId: string; scrollTop: number }
  | { type: 'tabs-to-right-closed'; fromId: string; scrollTop: number }
  | { type: 'closed-tab-reopened'; scrollTop: number }
  | { type: 'tab-pin-toggled'; id: string }
  | { type: 'tab-duplicated'; id: string; scrollTop: number }
  | { type: 'tab-reordered'; fromId: string; toId: string }
  | { type: 'tab-cycled'; delta: 1 | -1; scrollTop: number }
  | { type: 'tab-jumped'; position: number; scrollTop: number }
  | { type: 'back-pressed'; scrollTop: number }
  | { type: 'forward-pressed'; scrollTop: number }

const DEFAULT_VIEW: WorkspaceView = { kind: 'chat' }

function makeTab(id: number, view: WorkspaceView, pinned = false): WorkspaceTab {
  return {
    id: `tab-${id}`,
    pinned,
    history: startOfHistory(view),
  }
}

export function startOfTabs(initialView: WorkspaceView): TabsState {
  const first = makeTab(1, initialView)
  return {
    tabs: [first],
    activeId: first.id,
    closed: [],
    nextId: 2,
  }
}

function singletonKey(view: WorkspaceView): string | undefined {
  switch (view.kind) {
    case 'dashboard':
      return `dashboard:${view.id}`
    case 'explore':
      return `dashboard:${view.dashboardId}`
    case 'explore-metric':
      return `metric:${view.metricId}`
    case 'table':
      return `table:${view.table}`
    case 'data':
      return 'data'
    case 'metrics':
      return 'metrics'
    case 'connectors':
      return 'connectors'
    case 'community':
      return 'community'
    case 'history':
      return 'history'
    case 'chat':
    case 'sql':
      return undefined
  }
}

export function activeTabOf(state: TabsState): WorkspaceTab {
  const active = state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0]
  if (!active) throw new Error('Workspace tabs invariant violated: expected at least one open tab.')
  return active
}

function tabEntry(
  tab: WorkspaceTab,
  toShow: ViewRules<WorkspaceView>['toShow'],
): ViewEntry<WorkspaceView> | undefined {
  return entryOnScreen(tab.history, toShow)
}

export function tabViewOf(tab: WorkspaceTab, toShow: ViewRules<WorkspaceView>['toShow']): WorkspaceView {
  return tabEntry(tab, toShow)?.view ?? tab.history.current.view
}

export function activeEntryOf(
  state: TabsState,
  toShow: ViewRules<WorkspaceView>['toShow'],
): ViewEntry<WorkspaceView> | undefined {
  return tabEntry(activeTabOf(state), toShow)
}

export function activePreviousView(
  state: TabsState,
  exists: ViewRules<WorkspaceView>['exists'],
): WorkspaceView | undefined {
  return previousView(activeTabOf(state).history, exists)
}

function pinnedCountOf(tabs: readonly WorkspaceTab[]): number {
  let count = 0
  for (const tab of tabs) {
    if (tab.pinned) count += 1
  }
  return count
}

function withActiveScroll(state: TabsState, scrollTop: number): WorkspaceTab[] {
  return state.tabs.map((tab) =>
    tab.id === state.activeId
      ? { ...tab, history: { ...tab.history, current: { ...tab.history.current, scrollTop } } }
      : tab,
  )
}

function findMatchingTab(
  tabs: readonly WorkspaceTab[],
  view: WorkspaceView,
  rules: ViewRules<WorkspaceView>,
): WorkspaceTab | undefined {
  const key = singletonKey(view)
  if (key === undefined) return undefined
  return tabs.find((tab) => singletonKey(tabViewOf(tab, rules.toShow)) === key)
}

function viewKey(view: WorkspaceView): string {
  switch (view.kind) {
    case 'dashboard':
      return `dashboard:${view.id}`
    case 'table':
      return `table:${view.table}`
    case 'sql':
      return `sql:${view.sql}`
    case 'explore':
      return `explore:${view.dashboardId}:${view.widgetId}`
    case 'explore-metric':
      return `explore-metric:${view.metricId}`
    case 'chat':
    case 'data':
    case 'metrics':
    case 'connectors':
    case 'community':
    case 'history':
      return view.kind
  }
}

export function sameWorkspaceView(a: WorkspaceView | undefined, b: WorkspaceView | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return viewKey(a) === viewKey(b)
}

function openTab(
  state: TabsState,
  view: WorkspaceView,
  inNewTab: boolean,
  scrollTop: number,
  rules: ViewRules<WorkspaceView>,
): TabsState {
  if (!inNewTab) {
    const match = findMatchingTab(state.tabs, view, rules)
    if (match) {
      const updated = withActiveScroll(state, scrollTop)
      const currentMatchView = tabViewOf(match, rules.toShow)
      if (match.id === state.activeId && sameWorkspaceView(currentMatchView, view)) {
        return state
      }
      const tabs = updated.map((tab) =>
        tab.id === match.id && !sameWorkspaceView(currentMatchView, view)
          ? {
              ...tab,
              history: viewHistoryReducer(
                tab.history,
                { type: 'view-picked', view, scrollTop: tab.history.current.scrollTop },
                rules,
              ),
            }
          : tab,
      )
      return { ...state, tabs, activeId: match.id }
    }
  }
  const tabs = withActiveScroll(state, scrollTop)
  const fresh = makeTab(state.nextId, view)
  return {
    ...state,
    tabs: [...tabs, fresh],
    activeId: fresh.id,
    nextId: state.nextId + 1,
  }
}

function activateTab(state: TabsState, id: string, scrollTop: number): TabsState {
  if (id === state.activeId || !state.tabs.some((tab) => tab.id === id)) return state
  return { ...state, tabs: withActiveScroll(state, scrollTop), activeId: id }
}

function cycleTab(state: TabsState, delta: 1 | -1, scrollTop: number): TabsState {
  if (state.tabs.length <= 1) return state
  const currentIndex = state.tabs.findIndex((tab) => tab.id === state.activeId)
  const nextIndex = (currentIndex + delta + state.tabs.length) % state.tabs.length
  const nextTab = state.tabs[nextIndex]
  if (!nextTab) return state
  return { ...state, tabs: withActiveScroll(state, scrollTop), activeId: nextTab.id }
}

function jumpToTab(state: TabsState, position: number, scrollTop: number): TabsState {
  if (position < 1 || state.tabs.length === 0) return state
  const index = position === 9 ? state.tabs.length - 1 : position - 1
  const target = state.tabs[index]
  if (!target || target.id === state.activeId) return state
  return { ...state, tabs: withActiveScroll(state, scrollTop), activeId: target.id }
}

function navigateActive(
  state: TabsState,
  event:
    | { type: 'view-picked'; view: WorkspaceView; scrollTop: number }
    | { type: 'back-pressed'; scrollTop: number }
    | { type: 'forward-pressed'; scrollTop: number },
  rules: ViewRules<WorkspaceView>,
): TabsState {
  const current = activeTabOf(state)
  const nextHistory = viewHistoryReducer(current.history, event, rules)
  if (nextHistory === current.history) return state
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.id === current.id ? { ...tab, history: nextHistory } : tab)),
  }
}

function pushClosed(closed: readonly ClosedTab[], additions: readonly ClosedTab[]): ClosedTab[] {
  return [...closed, ...additions].slice(-MAX_CLOSED)
}

function closeSingleTab(
  state: TabsState,
  id: string,
  scrollTop: number,
  rules: ViewRules<WorkspaceView>,
): TabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id)
  const target = state.tabs[index]
  if (!target) return state
  const targetView = tabViewOf(target, rules.toShow)
  const isOnlyDefaultChat = state.tabs.length === 1 && targetView.kind === 'chat' && !target.pinned
  if (isOnlyDefaultChat) return state

  const nextClosed = pushClosed(state.closed, [{ view: targetView, pinned: target.pinned, index }])
  if (state.tabs.length === 1) {
    const replacement = makeTab(state.nextId, DEFAULT_VIEW)
    return {
      tabs: [replacement],
      activeId: replacement.id,
      closed: nextClosed,
      nextId: state.nextId + 1,
    }
  }

  const saved = withActiveScroll(state, scrollTop)
  const remaining = saved.filter((tab) => tab.id !== id)
  const neighbor = remaining[Math.min(index, remaining.length - 1)]
  const nextActiveId = state.activeId === id && neighbor ? neighbor.id : state.activeId
  return {
    ...state,
    tabs: remaining,
    activeId: nextActiveId,
    closed: nextClosed,
  }
}

function closeManyTabs(
  state: TabsState,
  shouldClose: (tab: WorkspaceTab, index: number) => boolean,
  fallbackActiveId: string,
  scrollTop: number,
  rules: ViewRules<WorkspaceView>,
): TabsState {
  const saved = withActiveScroll(state, scrollTop)
  const removed: ClosedTab[] = []
  const remaining: WorkspaceTab[] = []
  saved.forEach((tab, index) => {
    if (!tab.pinned && shouldClose(tab, index)) {
      removed.push({ view: tabViewOf(tab, rules.toShow), pinned: false, index })
    } else {
      remaining.push(tab)
    }
  })
  if (removed.length === 0 || remaining.length === 0) return state
  const activeStillOpen = remaining.some((tab) => tab.id === state.activeId)
  return {
    ...state,
    tabs: remaining,
    activeId: activeStillOpen ? state.activeId : fallbackActiveId,
    closed: pushClosed(state.closed, removed),
  }
}

function closeTabsToRight(
  state: TabsState,
  fromId: string,
  scrollTop: number,
  rules: ViewRules<WorkspaceView>,
): TabsState {
  const fromIndex = state.tabs.findIndex((tab) => tab.id === fromId)
  if (fromIndex < 0) return state
  return closeManyTabs(state, (_tab, index) => index > fromIndex, fromId, scrollTop, rules)
}

function reopenClosed(state: TabsState, scrollTop: number, rules: ViewRules<WorkspaceView>): TabsState {
  const remainingClosed = [...state.closed]
  let restored: ClosedTab | undefined
  while (remainingClosed.length > 0) {
    const candidate = remainingClosed.pop()
    if (candidate && rules.exists(candidate.view)) {
      restored = candidate
      break
    }
  }
  if (!restored) {
    return remainingClosed.length === state.closed.length ? state : { ...state, closed: remainingClosed }
  }
  const saved = withActiveScroll(state, scrollTop)
  const fresh = makeTab(state.nextId, restored.view, restored.pinned)
  const pinnedCount = pinnedCountOf(saved)
  const minIndex = restored.pinned ? 0 : pinnedCount
  const maxIndex = restored.pinned ? pinnedCount : saved.length
  const insertAt = Math.min(maxIndex, Math.max(minIndex, restored.index))
  const tabs = [...saved]
  tabs.splice(insertAt, 0, fresh)
  return {
    tabs,
    activeId: fresh.id,
    closed: remainingClosed,
    nextId: state.nextId + 1,
  }
}

function togglePin(state: TabsState, id: string): TabsState {
  const target = state.tabs.find((tab) => tab.id === id)
  if (!target) return state
  const without = state.tabs.filter((tab) => tab.id !== id)
  const pinnedCount = pinnedCountOf(without)
  const updated: WorkspaceTab = { ...target, pinned: !target.pinned }
  const tabs = [...without]
  tabs.splice(pinnedCount, 0, updated)
  return { ...state, tabs }
}

function duplicateTab(
  state: TabsState,
  id: string,
  scrollTop: number,
  rules: ViewRules<WorkspaceView>,
): TabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id)
  const source = state.tabs[index]
  if (!source) return state
  const saved = withActiveScroll(state, scrollTop)
  const fresh = makeTab(state.nextId, tabViewOf(source, rules.toShow), false)
  const pinnedCount = pinnedCountOf(saved)
  const insertAt = source.pinned ? pinnedCount : index + 1
  const tabs = [...saved]
  tabs.splice(insertAt, 0, fresh)
  return {
    ...state,
    tabs,
    activeId: fresh.id,
    nextId: state.nextId + 1,
  }
}

function reorderTab(state: TabsState, fromId: string, toId: string): TabsState {
  if (fromId === toId) return state
  const fromIndex = state.tabs.findIndex((tab) => tab.id === fromId)
  const toIndex = state.tabs.findIndex((tab) => tab.id === toId)
  const moving = state.tabs[fromIndex]
  const target = state.tabs[toIndex]
  if (!moving || !target || moving.pinned !== target.pinned) return state
  const tabs = [...state.tabs]
  tabs.splice(fromIndex, 1)
  tabs.splice(toIndex, 0, moving)
  return { ...state, tabs }
}

export function tabsReducer(state: TabsState, event: TabsEvent, rules: ViewRules<WorkspaceView>): TabsState {
  switch (event.type) {
    case 'tab-opened':
      return openTab(state, event.view, event.inNewTab === true, event.scrollTop, rules)
    case 'view-navigated':
      return navigateActive(
        state,
        { type: 'view-picked', view: event.view, scrollTop: event.scrollTop },
        rules,
      )
    case 'tab-activated':
      return activateTab(state, event.id, event.scrollTop)
    case 'tab-closed':
      return closeSingleTab(state, event.id, event.scrollTop, rules)
    case 'other-tabs-closed':
      return closeManyTabs(state, (tab) => tab.id !== event.keepId, event.keepId, event.scrollTop, rules)
    case 'tabs-to-right-closed':
      return closeTabsToRight(state, event.fromId, event.scrollTop, rules)
    case 'closed-tab-reopened':
      return reopenClosed(state, event.scrollTop, rules)
    case 'tab-pin-toggled':
      return togglePin(state, event.id)
    case 'tab-duplicated':
      return duplicateTab(state, event.id, event.scrollTop, rules)
    case 'tab-reordered':
      return reorderTab(state, event.fromId, event.toId)
    case 'tab-cycled':
      return cycleTab(state, event.delta, event.scrollTop)
    case 'tab-jumped':
      return jumpToTab(state, event.position, event.scrollTop)
    case 'back-pressed':
    case 'forward-pressed':
      return navigateActive(state, event, rules)
  }
}

export function serializeTabs(state: TabsState, toShow: ViewRules<WorkspaceView>['toShow']): PersistedTabs {
  const activeIndex = Math.max(
    0,
    state.tabs.findIndex((tab) => tab.id === state.activeId),
  )
  return {
    version: STORAGE_VERSION,
    tabs: state.tabs.map((tab) => ({
      view: tabViewOf(tab, toShow),
      pinned: tab.pinned,
    })),
    activeIndex,
  }
}

const SIMPLE_VIEW_KINDS = new Set(['chat', 'data', 'metrics', 'connectors', 'community', 'history'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseComplexView(record: Record<string, unknown>, kind: string): WorkspaceView | undefined {
  switch (kind) {
    case 'dashboard': {
      const id = nonEmptyString(record.id)
      return id ? { kind: 'dashboard', id } : undefined
    }
    case 'table': {
      const table = nonEmptyString(record.table)
      return table ? { kind: 'table', table } : undefined
    }
    case 'sql':
      return typeof record.sql === 'string' ? { kind: 'sql', sql: record.sql } : undefined
    case 'explore': {
      const dashboardId = nonEmptyString(record.dashboardId)
      const widgetId = nonEmptyString(record.widgetId)
      return dashboardId && widgetId ? { kind: 'explore', dashboardId, widgetId } : undefined
    }
    case 'explore-metric': {
      const metricId = nonEmptyString(record.metricId)
      return metricId ? { kind: 'explore-metric', metricId } : undefined
    }
    default:
      return undefined
  }
}

function parseWorkspaceView(raw: unknown): WorkspaceView | undefined {
  if (!isRecord(raw) || typeof raw.kind !== 'string') return undefined
  if (SIMPLE_VIEW_KINDS.has(raw.kind)) {
    return { kind: raw.kind as 'chat' | 'data' | 'metrics' | 'connectors' | 'community' | 'history' }
  }
  return parseComplexView(raw, raw.kind)
}

function parsePersistedTab(raw: unknown): PersistedTab | undefined {
  if (!isRecord(raw)) return undefined
  const view = parseWorkspaceView(raw.view)
  return view ? { view, pinned: raw.pinned === true } : undefined
}

function clampedIndex(raw: unknown, length: number): number {
  const index = typeof raw === 'number' && Number.isInteger(raw) ? raw : 0
  return Math.min(length - 1, Math.max(0, index))
}

export function restoreTabs(raw: unknown, explicitUrlView?: WorkspaceView): TabsState | undefined {
  if (!isRecord(raw) || raw.version !== STORAGE_VERSION || !Array.isArray(raw.tabs)) return undefined
  const parsed = raw.tabs
    .slice(0, MAX_RESTORED_TABS)
    .map(parsePersistedTab)
    .filter((entry): entry is PersistedTab => entry !== undefined)
  if (parsed.length === 0) return undefined

  const ordered = [...parsed.filter((tab) => tab.pinned), ...parsed.filter((tab) => !tab.pinned)]
  const tabs = ordered.map((tab, index) => makeTab(index + 1, tab.view, tab.pinned))
  const activeTab = tabs[clampedIndex(raw.activeIndex, tabs.length)]
  if (!activeTab) return undefined

  const restored: TabsState = {
    tabs,
    activeId: activeTab.id,
    closed: [],
    nextId: tabs.length + 1,
  }
  if (!explicitUrlView) return restored
  return openTab(restored, explicitUrlView, false, 0, { exists: () => true, toShow: (view) => view })
}

export function hasExplicitUrlView(
  urlDashboard: string | null,
  urlView: string | null,
  urlTable: string | null,
  urlMetric: string | null = null,
): boolean {
  return urlDashboard !== null || urlView !== null || urlTable !== null || urlMetric !== null
}
