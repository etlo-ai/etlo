import { expect, test } from 'bun:test'
import {
  createDismissedVersionStore,
  createWorkspaceSlotsStore,
  engineIsNewer,
  handleSidecarRestart,
  keepsWarmDom,
  nextWarmTabIds,
  SIDECAR_INVALIDATED_KEYS,
  toastClearanceRef,
  workspacePanelPlacement,
  workspaceShortcutAction,
} from '~/app-root-store'
import { clearSyncProgress, liveProgressOf, setSyncProgress } from '~/hooks/use-sync-progress'
import { queryKeys } from '~/lib/query-keys'

test('workspace slots store updates each slot independently, skips no-ops, and clears all slots', () => {
  const store = createWorkspaceSlotsStore()
  let notifications = 0
  store.subscribe(() => {
    notifications += 1
  })

  const header = {} as HTMLElement
  const settings = {} as HTMLElement
  const composer = {} as HTMLElement

  expect(store.getSnapshot()).toEqual({ header: null, settings: null, composer: null })

  store.setHeader(header)
  store.setHeader(header)
  expect(notifications).toBe(1)

  store.setSettings(settings)
  store.setComposer(composer)
  expect(store.getSnapshot()).toEqual({ header, settings, composer })
  expect(notifications).toBe(3)

  store.clear()
  expect(store.getSnapshot()).toEqual({ header: null, settings: null, composer: null })
  expect(notifications).toBe(4)
})

test('sidecar restart reloads engine, clears unauthorized and live sync progress, and invalidates core queries including overview', () => {
  const steps: string[] = []
  const invalidated: (readonly unknown[])[] = []
  setSyncProgress('stripe', { message: 'Reading charges' })

  handleSidecarRestart({
    reloadEngine: () => steps.push('reloadEngine'),
    clearUnauthorized: () => steps.push('clearUnauthorized'),
    clearSyncProgress: () => {
      steps.push('clearSyncProgress')
      clearSyncProgress()
    },
    invalidateQuery: (key) => invalidated.push(key),
  })

  expect(steps).toEqual(['reloadEngine', 'clearUnauthorized', 'clearSyncProgress'])
  expect(liveProgressOf('stripe')).toBeUndefined()
  expect(invalidated).toEqual([...SIDECAR_INVALIDATED_KEYS])
  expect(SIDECAR_INVALIDATED_KEYS).toContainEqual(queryKeys.overview)
})

test('engineIsNewer compares semantic versions and returns true only when the engine is newer than the app', () => {
  expect(engineIsNewer('1.2.0', '1.1.9')).toBe(true)
  expect(engineIsNewer('2.0.0', '1.9.9')).toBe(true)
  expect(engineIsNewer('1.2.1', '1.2.0')).toBe(true)
  expect(engineIsNewer('1.2.0', '1.2.0')).toBe(false)
  expect(engineIsNewer('1.1.9', '1.2.0')).toBe(false)
  expect(engineIsNewer(undefined, '1.2.0')).toBe(false)
  expect(engineIsNewer('dev', '1.2.0')).toBe(false)
})

test('dismissed version store records the dismissed version and skips duplicate notifications', () => {
  const store = createDismissedVersionStore()
  let notifications = 0
  store.subscribe(() => {
    notifications += 1
  })
  expect(store.getSnapshot()).toBeNull()
  store.dismiss('0.2.0')
  store.dismiss('0.2.0')
  expect(store.getSnapshot()).toBe('0.2.0')
  expect(notifications).toBe(1)
  store.dismiss('0.3.0')
  expect(store.getSnapshot()).toBe('0.3.0')
  expect(notifications).toBe(2)
})

test('maps workspace keyboard shortcuts and ignores prevented or unmodified events', () => {
  expect(workspaceShortcutAction({ defaultPrevented: false, metaKey: true, ctrlKey: false, key: ',' })).toBe(
    'settings',
  )
  expect(workspaceShortcutAction({ defaultPrevented: false, metaKey: false, ctrlKey: true, key: 'k' })).toBe(
    'search',
  )
  expect(workspaceShortcutAction({ defaultPrevented: false, metaKey: true, ctrlKey: false, key: 'n' })).toBe(
    'new-chat',
  )
  expect(workspaceShortcutAction({ defaultPrevented: false, metaKey: true, ctrlKey: false, key: 'j' })).toBe(
    'toggle-agent',
  )
  expect(
    workspaceShortcutAction({ defaultPrevented: true, metaKey: true, ctrlKey: false, key: 'k' }),
  ).toBeUndefined()
  expect(
    workspaceShortcutAction({ defaultPrevented: false, metaKey: false, ctrlKey: false, key: 'k' }),
  ).toBeUndefined()
  expect(
    workspaceShortcutAction({ defaultPrevented: false, metaKey: true, ctrlKey: false, key: 'x' }),
  ).toBeUndefined()
})

test('computes panel placement and toast clearance for desktop, narrow overlay, floating, and chat page', () => {
  expect(
    workspacePanelPlacement({ panelOverlays: true, columnShown: true, chatPage: false, floating: false }),
  ).toBe('absolute inset-x-0 top-12 bottom-0 z-10 flex')
  expect(
    workspacePanelPlacement({ panelOverlays: false, columnShown: true, chatPage: false, floating: false }),
  ).toBe('contents')
  expect(
    workspacePanelPlacement({ panelOverlays: false, columnShown: false, chatPage: true, floating: false }),
  ).toBe('contents')
  expect(
    workspacePanelPlacement({ panelOverlays: false, columnShown: false, chatPage: false, floating: true }),
  ).toBe('contents')
  expect(
    workspacePanelPlacement({ panelOverlays: true, columnShown: false, chatPage: false, floating: false }),
  ).toBe('hidden')

  const clearedRef = toastClearanceRef({
    columnShown: false,
    panelOverlays: false,
    chatPage: false,
    floating: false,
  })
  expect(
    toastClearanceRef({
      columnShown: true,
      panelOverlays: false,
      chatPage: false,
      floating: false,
    }),
  ).not.toBe(clearedRef)
  expect(
    toastClearanceRef({
      columnShown: true,
      panelOverlays: false,
      chatPage: false,
      floating: true,
    }),
  ).toBe(clearedRef)
  expect(
    toastClearanceRef({
      columnShown: true,
      panelOverlays: true,
      chatPage: false,
      floating: false,
    }),
  ).toBe(clearedRef)
  expect(
    toastClearanceRef({
      columnShown: true,
      panelOverlays: false,
      chatPage: true,
      floating: false,
    }),
  ).toBe(clearedRef)
})

test('nextWarmTabIds promotes the active tab, drops closed tabs, and enforces the MRU cap', () => {
  expect(nextWarmTabIds(['tab-1', 'tab-2', 'tab-3'], 'tab-2', ['tab-1', 'tab-2', 'tab-3'], 3)).toEqual([
    'tab-2',
    'tab-1',
    'tab-3',
  ])
  expect(nextWarmTabIds(['tab-2', 'tab-1', 'tab-3'], 'tab-4', ['tab-2', 'tab-3', 'tab-4'], 2)).toEqual([
    'tab-4',
    'tab-2',
  ])
  expect(keepsWarmDom({ kind: 'sql', sql: 'select 1' })).toBe(true)
  expect(keepsWarmDom({ kind: 'data' })).toBe(true)
  expect(keepsWarmDom({ kind: 'connectors' })).toBe(true)
  expect(keepsWarmDom({ kind: 'explore', dashboardId: 'orders', widgetId: 'w1' })).toBe(true)
  expect(keepsWarmDom({ kind: 'dashboard', id: 'orders_overview' })).toBe(false)
})
