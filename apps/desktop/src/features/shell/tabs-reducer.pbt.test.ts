import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import {
  entryOnScreen,
  startOfHistory,
  viewHistoryReducer,
  type ViewHistory,
  type ViewRules,
} from '~/hooks/view-history-reducer.ts'
import type { WorkspaceView } from '~/hooks/workspace-view.ts'
import {
  activeEntryOf,
  activePreviousView,
  activeTabOf,
  restoreTabs,
  sameWorkspaceView,
  serializeTabs,
  startOfTabs,
  tabsReducer,
  tabViewOf,
  type TabsEvent,
  type TabsState,
} from './tabs-reducer.ts'

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object' || Object.isFrozen(obj)) return obj
  Object.freeze(obj)
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    deepFreeze((obj as Record<string, unknown>)[key])
  }
  return obj
}

const arbWorkspaceView: fc.Arbitrary<WorkspaceView> = fc.oneof(
  fc.constant<WorkspaceView>({ kind: 'chat' }),
  fc.constant<WorkspaceView>({ kind: 'data' }),
  fc.constant<WorkspaceView>({ kind: 'metrics' }),
  fc.constant<WorkspaceView>({ kind: 'connectors' }),
  fc.constant<WorkspaceView>({ kind: 'community' }),
  fc.constant<WorkspaceView>({ kind: 'history' }),
  fc.constantFrom('sales', 'rev', 'gone').map((id): WorkspaceView => ({ kind: 'dashboard', id })),
  fc.constantFrom('orders', 'users', 'gone_tbl').map((table): WorkspaceView => ({ kind: 'table', table })),
  fc.constantFrom('select 1', 'select 2', '').map((sql): WorkspaceView => ({ kind: 'sql', sql })),
  fc
    .tuple(fc.constantFrom('sales', 'rev'), fc.constantFrom('w1', 'w2'))
    .map(([dashboardId, widgetId]): WorkspaceView => ({ kind: 'explore', dashboardId, widgetId })),
  fc.constantFrom('m1', 'm2').map((metricId): WorkspaceView => ({ kind: 'explore-metric', metricId })),
)

const arbScrollTop = fc.oneof(fc.integer({ min: 0, max: 5000 }), fc.constant(0))

const allExistRules: ViewRules<WorkspaceView> = {
  exists: () => true,
  toShow: (view) => view,
}

const partialExistRules: ViewRules<WorkspaceView> = {
  exists: (view) =>
    !(
      (view.kind === 'dashboard' && view.id === 'gone') ||
      (view.kind === 'table' && view.table === 'gone_tbl')
    ),
  toShow: (view) => {
    if (view.kind === 'dashboard' && view.id === 'gone') return { kind: 'data' }
    if (view.kind === 'table' && view.table === 'gone_tbl') return { kind: 'data' }
    return view
  },
}

interface TabsReal {
  state: TabsState
  rules: ViewRules<WorkspaceView>
}

function assertTabsInvariants(state: TabsState, rules: ViewRules<WorkspaceView>) {
  expect(state.tabs.length).toBeGreaterThanOrEqual(1)
  const ids = new Set(state.tabs.map((tab) => tab.id))
  expect(ids.size).toBe(state.tabs.length)
  expect(ids.has(state.activeId)).toBe(true)

  let seenUnpinned = false
  for (const tab of state.tabs) {
    if (!tab.pinned) {
      seenUnpinned = true
    } else {
      expect(seenUnpinned).toBe(false)
    }
    const match = /^tab-(\d+)$/.exec(tab.id)
    if (match) expect(Number(match[1])).toBeLessThan(state.nextId)
    expect(tab.history.back.length).toBeLessThanOrEqual(50)
    expect(tab.history.forward.length).toBeLessThanOrEqual(50)
    expect(Number.isFinite(tab.history.current.scrollTop)).toBe(true)
  }

  expect(state.closed.length).toBeLessThanOrEqual(20)
  const active = activeTabOf(state)
  expect(active.id).toBe(state.activeId)

  if (state.tabs.length <= 20) {
    const serialized = serializeTabs(state, rules.toShow)
    const restored = restoreTabs(serialized)
    expect(restored).toBeDefined()
    if (restored) {
      expect(restored.tabs.length).toBe(state.tabs.length)
      expect(
        sameWorkspaceView(tabViewOf(active, rules.toShow), tabViewOf(activeTabOf(restored), rules.toShow)),
      ).toBe(true)
    }
  }
  activeEntryOf(state, rules.toShow)
  activePreviousView(state, rules.exists)
}

function pickTabId(state: TabsState, idx: number, bogus: boolean): string {
  if (bogus) return 'tab-999999'
  return state.tabs[Math.abs(idx) % state.tabs.length]!.id
}

function makeTabsCommands(allowBogusIds: boolean): fc.Arbitrary<fc.Command<object, TabsReal>>[] {
  const bogusArb = allowBogusIds ? fc.boolean() : fc.constant(false)
  const apply = (real: TabsReal, event: TabsEvent) => {
    const frozen = deepFreeze(structuredClone(real.state))
    const next = tabsReducer(frozen, event, real.rules)
    real.state = next
    assertTabsInvariants(next, real.rules)
  }

  return [
    fc
      .record({ view: arbWorkspaceView, inNewTab: fc.boolean(), scrollTop: arbScrollTop })
      .map(({ view, inNewTab, scrollTop }) => ({
        check: () => true,
        run: (_m: object, r: TabsReal) => apply(r, { type: 'tab-opened', view, inNewTab, scrollTop }),
        toString: () => `tab-opened(${view.kind}, inNewTab=${inNewTab})`,
      })),
    fc.record({ view: arbWorkspaceView, scrollTop: arbScrollTop }).map(({ view, scrollTop }) => ({
      check: () => true,
      run: (_m: object, r: TabsReal) => apply(r, { type: 'view-navigated', view, scrollTop }),
      toString: () => `view-navigated(${view.kind})`,
    })),
    fc
      .record({ idx: fc.nat(8), bogus: bogusArb, scrollTop: arbScrollTop })
      .map(({ idx, bogus, scrollTop }) => ({
        check: () => true,
        run: (_m: object, r: TabsReal) =>
          apply(r, { type: 'tab-activated', id: pickTabId(r.state, idx, bogus), scrollTop }),
        toString: () => `tab-activated(${idx})`,
      })),
    fc
      .record({ idx: fc.nat(8), bogus: bogusArb, scrollTop: arbScrollTop })
      .map(({ idx, bogus, scrollTop }) => ({
        check: () => true,
        run: (_m: object, r: TabsReal) =>
          apply(r, { type: 'tab-closed', id: pickTabId(r.state, idx, bogus), scrollTop }),
        toString: () => `tab-closed(${idx})`,
      })),
    fc
      .record({ idx: fc.nat(8), bogus: bogusArb, scrollTop: arbScrollTop })
      .map(({ idx, bogus, scrollTop }) => ({
        check: () => true,
        run: (_m: object, r: TabsReal) =>
          apply(r, { type: 'other-tabs-closed', keepId: pickTabId(r.state, idx, bogus), scrollTop }),
        toString: () => `other-tabs-closed(${idx})`,
      })),
    fc
      .record({ idx: fc.nat(8), bogus: bogusArb, scrollTop: arbScrollTop })
      .map(({ idx, bogus, scrollTop }) => ({
        check: () => true,
        run: (_m: object, r: TabsReal) =>
          apply(r, { type: 'tabs-to-right-closed', fromId: pickTabId(r.state, idx, bogus), scrollTop }),
        toString: () => `tabs-to-right-closed(${idx})`,
      })),
    arbScrollTop.map((scrollTop) => ({
      check: () => true,
      run: (_m: object, r: TabsReal) => apply(r, { type: 'closed-tab-reopened', scrollTop }),
      toString: () => 'closed-tab-reopened()',
    })),
    fc.record({ idx: fc.nat(8), bogus: bogusArb }).map(({ idx, bogus }) => ({
      check: () => true,
      run: (_m: object, r: TabsReal) =>
        apply(r, { type: 'tab-pin-toggled', id: pickTabId(r.state, idx, bogus) }),
      toString: () => `tab-pin-toggled(${idx})`,
    })),
    fc
      .record({ idx: fc.nat(8), bogus: bogusArb, scrollTop: arbScrollTop })
      .map(({ idx, bogus, scrollTop }) => ({
        check: () => true,
        run: (_m: object, r: TabsReal) =>
          apply(r, { type: 'tab-duplicated', id: pickTabId(r.state, idx, bogus), scrollTop }),
        toString: () => `tab-duplicated(${idx})`,
      })),
    fc
      .record({ fromIdx: fc.nat(8), toIdx: fc.nat(8), fromBogus: bogusArb, toBogus: bogusArb })
      .map(({ fromIdx, toIdx, fromBogus, toBogus }) => ({
        check: () => true,
        run: (_m: object, r: TabsReal) =>
          apply(r, {
            type: 'tab-reordered',
            fromId: pickTabId(r.state, fromIdx, fromBogus),
            toId: pickTabId(r.state, toIdx, toBogus),
          }),
        toString: () => `tab-reordered(${fromIdx}->${toIdx})`,
      })),
    fc
      .record({ delta: fc.constantFrom<1 | -1>(1, -1), scrollTop: arbScrollTop })
      .map(({ delta, scrollTop }) => ({
        check: () => true,
        run: (_m: object, r: TabsReal) => apply(r, { type: 'tab-cycled', delta, scrollTop }),
        toString: () => `tab-cycled(${delta})`,
      })),
    arbScrollTop.map((scrollTop) => ({
      check: () => true,
      run: (_m: object, r: TabsReal) => apply(r, { type: 'back-pressed', scrollTop }),
      toString: () => 'back-pressed()',
    })),
    arbScrollTop.map((scrollTop) => ({
      check: () => true,
      run: (_m: object, r: TabsReal) => apply(r, { type: 'forward-pressed', scrollTop }),
      toString: () => 'forward-pressed()',
    })),
  ]
}

describe('tabs-reducer and view-history-reducer stateful PBT', () => {
  test('stateful command sequences preserve immutability and tab invariants', () => {
    fc.assert(
      fc.property(
        fc.commands(makeTabsCommands(false), { maxCommands: 30 }),
        fc.boolean(),
        (cmds, usePartialRules) => {
          const rules = usePartialRules ? partialExistRules : allExistRules
          fc.modelRun(
            () => ({
              model: {},
              real: { state: startOfTabs({ kind: 'data' }), rules },
            }),
            cmds,
          )
        },
      ),
      { numRuns: 150 },
    )
  })

  test.failing('other-tabs-closed ignores unknown keepId instead of leaving a dangling activeId', () => {
    let state = startOfTabs({ kind: 'data' })
    state = tabsReducer(state, { type: 'tab-pin-toggled', id: state.activeId }, allExistRules)
    state = tabsReducer(
      state,
      { type: 'tab-opened', view: { kind: 'metrics' }, inNewTab: true, scrollTop: 0 },
      allExistRules,
    )
    state = tabsReducer(
      state,
      { type: 'other-tabs-closed', keepId: 'tab-999999', scrollTop: 0 },
      allExistRules,
    )
    expect(state.tabs.some((tab) => tab.id === state.activeId)).toBe(true)
  })

  test('view-history back and forward invert navigation and preserve scrollTop', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ view: arbWorkspaceView, scrollTop: arbScrollTop }), {
          minLength: 2,
          maxLength: 25,
        }),
        (steps) => {
          let history: ViewHistory<WorkspaceView> = startOfHistory(steps[0]!.view)
          for (let i = 1; i < steps.length; i++) {
            const before = deepFreeze(structuredClone(history))
            const next = viewHistoryReducer(
              before,
              { type: 'view-picked', view: steps[i]!.view, scrollTop: steps[i]!.scrollTop },
              allExistRules,
            )
            expect(next.back.length).toBeLessThanOrEqual(50)
            if (!sameWorkspaceView(before.current.view, steps[i]!.view)) {
              const backed = viewHistoryReducer(next, { type: 'back-pressed', scrollTop: 77 }, allExistRules)
              expect(sameWorkspaceView(backed.current.view, before.current.view)).toBe(true)
              const forwarded = viewHistoryReducer(
                backed,
                { type: 'forward-pressed', scrollTop: 88 },
                allExistRules,
              )
              expect(sameWorkspaceView(forwarded.current.view, next.current.view)).toBe(true)
              expect(forwarded.current.scrollTop).toBe(77)
            }
            history = next
          }
          entryOnScreen(history, allExistRules.toShow)
        },
      ),
      { numRuns: 150 },
    )
  })
})
