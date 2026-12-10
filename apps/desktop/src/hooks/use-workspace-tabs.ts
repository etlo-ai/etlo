import {
  useEffect,
  useEffectEvent,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { MAX_WARM_TABS, nextWarmTabIds } from '~/app-root-store'
import {
  activeEntryOf,
  activePreviousView,
  activeTabOf,
  restoreTabs,
  sameWorkspaceView,
  serializeTabs,
  startOfTabs,
  tabsReducer,
  type TabsEvent,
  type TabsState,
} from '~/features/shell/tabs-reducer'
import type { ViewRules } from '~/hooks/view-history-reducer'
import type { WorkspaceView } from '~/hooks/workspace-view'
import { SCROLL_RESTORED_EVENT, scheduleTimeout } from '~/lib/browser'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { useKeymap } from '~/lib/keymap'
import { readStored, writeStored } from '~/lib/storage'
import { createStore } from '~/lib/store'

const STORAGE_KEY = 'etlo:workspace-tabs'
const PERSIST_DEBOUNCE_MS = 150
const RESTORE_MS = 2000
const INTERRUPTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

interface WorkspaceTabsOptions extends ViewRules<WorkspaceView> {
  scroller: RefObject<HTMLElement | null>
  start: () => WorkspaceView
  explicitUrl: boolean
  onViewChange?: (next: WorkspaceView | undefined, previous: WorkspaceView | undefined) => void
  scrollPaused?: (view: WorkspaceView) => boolean
}

function readInitialTabs(start: () => WorkspaceView, explicitUrl: boolean): TabsState {
  const initialView = start()
  const raw = readStored(STORAGE_KEY)
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw)
      const restored = restoreTabs(parsed, explicitUrl ? initialView : undefined)
      if (restored) return restored
    } catch {}
  }
  return startOfTabs(initialView)
}

function createPersister() {
  let cancelTimer: (() => void) | undefined
  let pending: { state: TabsState; toShow: ViewRules<WorkspaceView>['toShow'] } | undefined

  function flush() {
    cancelTimer?.()
    cancelTimer = undefined
    if (!pending) return
    const { state, toShow } = pending
    pending = undefined
    writeStored(STORAGE_KEY, JSON.stringify(serializeTabs(state, toShow)))
  }

  return {
    schedule: (state: TabsState, toShow: ViewRules<WorkspaceView>['toShow']) => {
      pending = { state, toShow }
      cancelTimer?.()
      cancelTimer = scheduleTimeout(flush, PERSIST_DEBOUNCE_MS)
    },
    flush,
  }
}

export function useWorkspaceTabs({
  scroller,
  start,
  explicitUrl,
  exists,
  toShow,
  onViewChange,
  scrollPaused,
}: WorkspaceTabsOptions) {
  const store = useLocalStore(() => {
    const persister = createPersister()
    const initial = readInitialTabs(start, explicitUrl)
    return createStore(
      { tabs: initial, warmIds: [initial.activeId] as readonly string[] },
      (read, publish) => ({
        report: (
          event: TabsEvent,
          rules: ViewRules<WorkspaceView>,
          notify?: (next: WorkspaceView | undefined, previous: WorkspaceView | undefined) => void,
        ) => {
          const snapshot = read()
          const current = snapshot.tabs
          const before = activeEntryOf(current, rules.toShow)?.view
          const next = tabsReducer(current, event, rules)
          if (next === current) return
          const warmIds = nextWarmTabIds(
            snapshot.warmIds,
            next.activeId,
            next.tabs.map((tab) => tab.id),
            MAX_WARM_TABS,
          )
          publish({ tabs: next, warmIds })
          persister.schedule(next, rules.toShow)
          const after = activeEntryOf(next, rules.toShow)?.view
          if (!sameWorkspaceView(after, before)) notify?.(after, before)
        },
        flushPersist: persister.flush,
      }),
    )
  })

  const { tabs: state, warmIds } = useStore(store)
  const activeTab = activeTabOf(state)
  const onScreen = activeEntryOf(state, toShow)
  const scrollTop = onScreen?.scrollTop
  const standsIn = onScreen !== undefined && onScreen !== activeTab.history.current
  const paused = onScreen !== undefined && (scrollPaused?.(onScreen.view) ?? false)

  const latest = useRef({ exists, toShow, onViewChange, paused, scrollTop, scroller })
  useInsertionEffect(() => {
    latest.current = { exists, toShow, onViewChange, paused, scrollTop, scroller }
  })

  const [actions] = useState(() => {
    const readScroll = () => {
      const { paused: isPaused, scrollTop: savedTop, scroller: pane } = latest.current
      return isPaused ? (savedTop ?? 0) : (pane.current?.scrollTop ?? 0)
    }
    const report = (event: TabsEvent) => {
      const { exists: checkExists, toShow: resolveShown, onViewChange: notify } = latest.current
      store.report(event, { exists: checkExists, toShow: resolveShown }, notify)
    }
    return {
      openTab: (view: WorkspaceView, inNewTab = false) =>
        report({ type: 'tab-opened', view, inNewTab, scrollTop: readScroll() }),
      navigate: (view: WorkspaceView) => report({ type: 'view-navigated', view, scrollTop: readScroll() }),
      activateTab: (id: string) => report({ type: 'tab-activated', id, scrollTop: readScroll() }),
      closeTab: (id: string) => report({ type: 'tab-closed', id, scrollTop: readScroll() }),
      closeOtherTabs: (keepId: string) =>
        report({ type: 'other-tabs-closed', keepId, scrollTop: readScroll() }),
      closeTabsToRight: (fromId: string) =>
        report({ type: 'tabs-to-right-closed', fromId, scrollTop: readScroll() }),
      reopenClosedTab: () => report({ type: 'closed-tab-reopened', scrollTop: readScroll() }),
      togglePinTab: (id: string) => report({ type: 'tab-pin-toggled', id }),
      duplicateTab: (id: string) => report({ type: 'tab-duplicated', id, scrollTop: readScroll() }),
      reorderTab: (fromId: string, toId: string) => report({ type: 'tab-reordered', fromId, toId }),
      cycleTab: (delta: 1 | -1) => report({ type: 'tab-cycled', delta, scrollTop: readScroll() }),
      jumpToTab: (position: number) => report({ type: 'tab-jumped', position, scrollTop: readScroll() }),
      back: () => report({ type: 'back-pressed', scrollTop: readScroll() }),
      forward: () => report({ type: 'forward-pressed', scrollTop: readScroll() }),
      readView: () => activeEntryOf(store.getSnapshot().tabs, latest.current.toShow)?.view,
      activeTab: () => activeTabOf(store.getSnapshot().tabs),
    }
  })

  useLayoutEffect(() => {
    const activeTabEl = document.querySelector<HTMLElement>(
      `[data-slot="tab-strip"] [data-tab-id="${CSS.escape(activeTab.id)}"]`,
    )
    activeTabEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTab.id])

  useLayoutEffect(() => {
    const element = scroller.current
    if (paused || !element || scrollTop === undefined) return
    return restoreScroll(element, scrollTop)
  }, [scroller, scrollTop, activeTab.id, activeTab.history.current, standsIn, paused])

  useKeymap('workspace', (event, context) => {
    if (context.popupOpen) return false
    return handleTabShortcut(event, actions) || handleHistoryShortcut(event, actions)
  })

  // Chromium: the back and forward mouse buttons navigate the page on mouseup unless that mouseup is prevented.
  const onMouseUp = useEffectEvent((event: MouseEvent) => {
    if (event.button === 3) {
      event.preventDefault()
      actions.back()
    } else if (event.button === 4) {
      event.preventDefault()
      actions.forward()
    }
  })
  useEffect(() => {
    const flush = () => store.flushPersist()
    window.addEventListener('mouseup', onMouseUp)
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('mouseup', onMouseUp)
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [store])

  return {
    tabs: state.tabs,
    activeId: state.activeId,
    warmTabIds: warmIds,
    canReopen: state.closed.length > 0,
    view: onScreen?.view,
    previous: activePreviousView(state, exists),
    ...actions,
  }
}

function restoreScroll(element: HTMLElement, top: number) {
  if (top <= 0) {
    if (element.scrollTop !== 0) element.scrollTop = 0
    element.dispatchEvent(new Event(SCROLL_RESTORED_EVENT))
    return undefined
  }
  let frame = 0
  function stop() {
    cancelAnimationFrame(frame)
    for (const type of INTERRUPTS) element.removeEventListener(type, stop)
  }
  const deadline = performance.now() + RESTORE_MS
  function attempt() {
    element.scrollTop = top
    element.dispatchEvent(new Event(SCROLL_RESTORED_EVENT))
    // Chromium: an assigned scrollTop is clamped to what the content allows.
    if (element.scrollTop >= top - 1 || performance.now() > deadline) return stop()
    frame = requestAnimationFrame(attempt)
  }
  for (const type of INTERRUPTS) element.addEventListener(type, stop, { passive: true })
  attempt()
  return stop
}

interface TabShortcutActions {
  openTab: (view: WorkspaceView, inNewTab?: boolean) => void
  reopenClosedTab: () => void
  closeTab: (id: string) => void
  activeTab: () => { id: string; pinned: boolean }
  cycleTab: (delta: 1 | -1) => void
  jumpToTab: (position: number) => void
  back: () => void
  forward: () => void
}

function handleModTabKey(event: KeyboardEvent, actions: TabShortcutActions): boolean {
  const key = event.key.toLowerCase()
  if (key === 't') {
    if (event.shiftKey) actions.reopenClosedTab()
    else actions.openTab({ kind: 'chat' }, true)
    return true
  }
  if (key === 'w' && !event.shiftKey) {
    const current = actions.activeTab()
    if (!current.pinned) actions.closeTab(current.id)
    return true
  }
  if (!event.shiftKey && event.key >= '1' && event.key <= '9') {
    actions.jumpToTab(Number(event.key))
    return true
  }
  return false
}

function handleTabShortcut(event: KeyboardEvent, actions: TabShortcutActions): boolean {
  if (event.altKey) return false
  if (event.ctrlKey && !event.metaKey && event.key === 'Tab') {
    actions.cycleTab(event.shiftKey ? -1 : 1)
    return true
  }
  if (!(event.metaKey || event.ctrlKey)) return false
  return handleModTabKey(event, actions)
}

function handleHistoryShortcut(event: KeyboardEvent, actions: TabShortcutActions): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false
  // CodeMirror: its defaultKeymap binds Mod-[ to indentLess and prevents the default on its contenteditable.
  if (event.target instanceof HTMLElement && event.target.isContentEditable) return false
  if (event.key === '[') {
    actions.back()
    return true
  }
  if (event.key === ']') {
    actions.forward()
    return true
  }
  return false
}
