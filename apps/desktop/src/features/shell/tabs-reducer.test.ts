import { describe, expect, test } from 'bun:test'
import {
  activeEntryOf,
  activePreviousView,
  activeTabOf,
  restoreTabs,
  serializeTabs,
  startOfTabs,
  tabsReducer,
  tabViewOf,
  type TabsState,
} from '~/features/shell/tabs-reducer'
import type { ViewRules } from '~/hooks/view-history-reducer'
import type { WorkspaceView } from '~/hooks/workspace-view'
import { assertTabsInvariants, reduceAndCheck } from '~/testing/reducer-invariants'

const allExist: ViewRules<WorkspaceView> = {
  exists: () => true,
  toShow: (view) => view,
}

const checkedTabsReducer = reduceAndCheck(tabsReducer, assertTabsInvariants)

const reduce = (state: TabsState, event: Parameters<typeof tabsReducer>[1], rules = allExist) =>
  checkedTabsReducer(state, event, rules)

describe('tabsReducer', () => {
  test('opening a singleton view focuses its existing tab unless inNewTab is set', () => {
    let state = startOfTabs({ kind: 'dashboard', id: 'sales' })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'data' }, scrollTop: 120 })
    expect(state.tabs).toHaveLength(2)
    expect(activeTabOf(state).history.current.view).toEqual({ kind: 'data' })
    expect(state.tabs[0]!.history.current.scrollTop).toBe(120)

    state = reduce(state, { type: 'tab-opened', view: { kind: 'dashboard', id: 'sales' }, scrollTop: 40 })
    expect(state.tabs).toHaveLength(2)
    expect(state.activeId).toBe(state.tabs[0]!.id)
    expect(state.tabs[1]!.history.current.scrollTop).toBe(40)

    state = reduce(state, {
      type: 'tab-opened',
      view: { kind: 'dashboard', id: 'sales' },
      inNewTab: true,
      scrollTop: 0,
    })
    expect(state.tabs).toHaveLength(3)
    expect(activeTabOf(state).history.current.view).toEqual({ kind: 'dashboard', id: 'sales' })
  })

  test('chat and sql views allow multiple tabs even without inNewTab', () => {
    let state = startOfTabs({ kind: 'chat' })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'chat' }, scrollTop: 0 })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'sql', sql: 'select 1' }, scrollTop: 0 })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'sql', sql: 'select 2' }, scrollTop: 0 })
    expect(state.tabs).toHaveLength(4)
  })

  test('each tab maintains independent navigation history and scroll position', () => {
    let state = startOfTabs({ kind: 'data' })
    state = reduce(state, {
      type: 'view-navigated',
      view: { kind: 'table', table: 'models.deals' },
      scrollTop: 200,
    })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'dashboard', id: 'sales' }, scrollTop: 80 })

    expect(activeTabOf(state).history.current.view).toEqual({ kind: 'dashboard', id: 'sales' })
    expect(activePreviousView(state, allExist.exists)).toBeUndefined()

    state = reduce(state, { type: 'tab-activated', id: state.tabs[0]!.id, scrollTop: 30 })
    expect(activeTabOf(state).history.current).toEqual({
      view: { kind: 'table', table: 'models.deals' },
      scrollTop: 80,
    })
    expect(activePreviousView(state, allExist.exists)).toEqual({ kind: 'data' })

    state = reduce(state, { type: 'back-pressed', scrollTop: 95 })
    expect(activeTabOf(state).history.current).toEqual({ view: { kind: 'data' }, scrollTop: 200 })

    state = reduce(state, { type: 'forward-pressed', scrollTop: 10 })
    expect(activeTabOf(state).history.current).toEqual({
      view: { kind: 'table', table: 'models.deals' },
      scrollTop: 95,
    })
  })

  test('closing tabs activates neighbor, replaces last non-chat tab with chat, and reopens closed', () => {
    let state = startOfTabs({ kind: 'dashboard', id: 'sales' })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'data' }, scrollTop: 0 })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'connectors' }, scrollTop: 0 })

    const middleId = state.tabs[1]!.id
    state = reduce(state, { type: 'tab-activated', id: middleId, scrollTop: 0 })
    state = reduce(state, { type: 'tab-closed', id: middleId, scrollTop: 0 })
    expect(state.tabs.map((tab) => tab.history.current.view)).toEqual([
      { kind: 'dashboard', id: 'sales' },
      { kind: 'connectors' },
    ])
    expect(activeTabOf(state).history.current.view).toEqual({ kind: 'connectors' })

    state = reduce(state, { type: 'closed-tab-reopened', scrollTop: 0 })
    expect(state.tabs.map((tab) => tab.history.current.view)).toEqual([
      { kind: 'dashboard', id: 'sales' },
      { kind: 'data' },
      { kind: 'connectors' },
    ])
    expect(activeTabOf(state).history.current.view).toEqual({ kind: 'data' })

    const single = startOfTabs({ kind: 'data' })
    const afterCloseLast = reduce(single, { type: 'tab-closed', id: single.activeId, scrollTop: 0 })
    expect(afterCloseLast.tabs).toHaveLength(1)
    expect(activeTabOf(afterCloseLast).history.current.view).toEqual({ kind: 'chat' })
    expect(afterCloseLast.closed).toHaveLength(1)
  })

  test('pinning keeps pinned tabs at the front, protects them from bulk close, and partitions reordering', () => {
    let state = startOfTabs({ kind: 'dashboard', id: 'a' })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'dashboard', id: 'b' }, scrollTop: 0 })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'dashboard', id: 'c' }, scrollTop: 0 })

    const idC = state.tabs[2]!.id
    state = reduce(state, { type: 'tab-pin-toggled', id: idC })
    expect(state.tabs.map((tab) => tab.id)).toEqual([idC, state.tabs[1]!.id, state.tabs[2]!.id])
    expect(state.tabs[0]!.pinned).toBe(true)

    const idA = state.tabs[1]!.id
    const idB = state.tabs[2]!.id
    expect(reduce(state, { type: 'tab-reordered', fromId: idA, toId: idC })).toBe(state)

    state = reduce(state, { type: 'tab-reordered', fromId: idB, toId: idA })
    expect(state.tabs.map((tab) => tab.id)).toEqual([idC, idB, idA])

    state = reduce(state, { type: 'other-tabs-closed', keepId: idB, scrollTop: 0 })
    expect(state.tabs.map((tab) => tab.id)).toEqual([idC, idB])
  })

  test('close to right, duplicate, cycle, and jump shortcuts work as expected', () => {
    let state = startOfTabs({ kind: 'dashboard', id: 'a' })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'dashboard', id: 'b' }, scrollTop: 0 })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'dashboard', id: 'c' }, scrollTop: 0 })

    state = reduce(state, { type: 'tab-jumped', position: 1, scrollTop: 0 })
    expect(state.activeId).toBe(state.tabs[0]!.id)

    state = reduce(state, { type: 'tab-jumped', position: 9, scrollTop: 0 })
    expect(state.activeId).toBe(state.tabs[2]!.id)

    state = reduce(state, { type: 'tab-cycled', delta: 1, scrollTop: 0 })
    expect(state.activeId).toBe(state.tabs[0]!.id)

    state = reduce(state, { type: 'tab-cycled', delta: -1, scrollTop: 0 })
    expect(state.activeId).toBe(state.tabs[2]!.id)

    state = reduce(state, { type: 'tab-duplicated', id: state.tabs[0]!.id, scrollTop: 0 })
    expect(state.tabs).toHaveLength(4)
    expect(state.tabs[1]!.history.current.view).toEqual({ kind: 'dashboard', id: 'a' })

    state = reduce(state, { type: 'tabs-to-right-closed', fromId: state.tabs[1]!.id, scrollTop: 0 })
    expect(state.tabs).toHaveLength(2)
  })

  test('reopen skips deleted views and serialize/restore round-trips with explicit URL precedence', () => {
    let state = startOfTabs({ kind: 'dashboard', id: 'kept' })
    state = reduce(state, { type: 'tab-opened', view: { kind: 'dashboard', id: 'gone' }, scrollTop: 0 })
    state = reduce(state, { type: 'tab-pin-toggled', id: state.tabs[0]!.id })

    const persisted = serializeTabs(state, allExist.toShow)
    const restored = restoreTabs(persisted, { kind: 'data' })!
    assertTabsInvariants(restored)
    expect(restored.tabs.map((tab) => tabViewOf(tab, allExist.toShow))).toEqual([
      { kind: 'dashboard', id: 'kept' },
      { kind: 'dashboard', id: 'gone' },
      { kind: 'data' },
    ])
    expect(restored.tabs[0]!.pinned).toBe(true)
    expect(activeEntryOf(restored, allExist.toShow)?.view).toEqual({ kind: 'data' })

    const closedBoth = reduce(
      reduce(restored, { type: 'tab-closed', id: restored.tabs[2]!.id, scrollTop: 0 }),
      { type: 'tab-closed', id: restored.tabs[1]!.id, scrollTop: 0 },
    )
    const rulesWithoutGone: ViewRules<WorkspaceView> = {
      exists: (view) => !(view.kind === 'dashboard' && view.id === 'gone'),
      toShow: (view) => (view.kind === 'dashboard' && view.id === 'gone' ? { kind: 'chat' } : view),
    }
    const afterReopen = reduce(closedBoth, { type: 'closed-tab-reopened', scrollTop: 0 }, rulesWithoutGone)
    expect(activeTabOf(afterReopen).history.current.view).toEqual({ kind: 'data' })
  })

  test('restoreTabs rejects invalid payloads safely', () => {
    expect(restoreTabs(null)).toBeUndefined()
    expect(restoreTabs({ version: 99, tabs: [] })).toBeUndefined()
    expect(restoreTabs({ version: 1, tabs: [{ view: { kind: 'unknown' } }] })).toBeUndefined()
  })
})
