import { UTC } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { act, Profiler, type ReactNode } from 'react'
import { editorRequestStore } from '~/features/shell/editor-request-store'
import { clearSyncProgress, setSyncProgress } from '~/hooks/use-sync-progress'
import {
  client,
  type DashboardData,
  type DashboardFilter,
  type FilterValues,
  type Overview,
  type WidgetData,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import type { ReadableStore } from '~/lib/store'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { DashboardView } = await import('~/features/dashboard/dashboard-view')
const { SyncButton } = await import('~/features/dashboard/sync-button')
const { Widget } = await import('~/features/dashboard/widgets/widget')

function resetUrl() {
  const happy = (window as unknown as { happyDOM?: { setURL: (url: string) => void } }).happyDOM
  if (happy) happy.setURL('http://localhost/')
  else window.history.replaceState(null, '', 'http://localhost/')
}

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
  resetUrl()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

const cleanups: (() => void)[] = []
afterEach(() => {
  clearSyncProgress()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  editorRequestStore.setFilterValues({})
  resetUrl()
})

function stubCanvasWidth(widthPx = 1000) {
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => widthPx,
  })
  cleanups.push(() => {
    if (originalWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalWidth)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
  })
}

function trackWidgetRenders() {
  const counts: Record<string, number> = {}
  const memoWidget = Widget as unknown as { type: (props: { widget: { id: string } }) => ReactNode }
  const originalRender = memoWidget.type
  memoWidget.type = function TrackedWidget(props: { widget: { id: string } }) {
    counts[props.widget.id] = (counts[props.widget.id] ?? 0) + 1
    return originalRender(props)
  }
  cleanups.push(() => {
    memoWidget.type = originalRender
  })
  return counts
}

const REGION_FILTER: DashboardFilter = {
  id: 'region',
  label: 'Region',
  type: 'select',
  options: [
    { value: 'US', label: 'US' },
    { value: 'EMEA', label: 'EMEA' },
  ],
}

function widgetData(id: string, value: number, overrides: Partial<WidgetData> = {}): WidgetData {
  return {
    id,
    result: {
      columns: [{ name: 'value', type: 'INTEGER', kind: 'number' }],
      rows: [{ value }],
    },
    error: null,
    cached: false,
    computedAt: '2026-11-30T09:00:00.000Z',
    durationMs: 4,
    dependencies: ['orders'],
    filters: ['region'],
    grain: null,
    grainColumn: null,
    grainFilter: null,
    comparison: null,
    breakdown: null,
    ignoresFilters: false,
    ...overrides,
  }
}

function dashboardPayload(revenue: number, customers = 42): DashboardData {
  return {
    dashboard: {
      id: 'sales',
      title: 'Sales',
      filters: [REGION_FILTER],
      blocks: [
        { id: 'revenue', title: 'Revenue', type: 'kpi', sql: 'select 1 as value' },
        {
          id: 'customers',
          title: 'Customers',
          type: 'kpi',
          ignoresFilters: true,
          sql: 'select 42 as value',
        },
      ],
    },
    widgets: [
      widgetData('revenue', revenue),
      widgetData('customers', customers, { filters: [], ignoresFilters: true }),
    ],
    filterProblems: {},
    filterCapabilities: {},
    head: 'abc',
    sources: [],
    blockedModels: [],
    tables: [],
    timezone: UTC,
  }
}

function mountDashboard() {
  stubCanvasWidth(1000)
  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
  const filterOptionsSpy = spyOn(client, 'filterOptions').mockResolvedValue({})
  cleanups.push(() => filterOptionsSpy.mockRestore())
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.me, {
    subject: { id: 'u1', name: 'Tester' },
    role: 'viewer',
    workspace: { id: 'ws', name: 'Demo' },
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const onNavigate = () => {}
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <DashboardView id="sales" onNavigate={onNavigate} />
      </QueryClientProvider>,
    )
  })
  cleanups.push(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
  })
  return { container, queryClient }
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function selectRegion(container: HTMLElement, optionLabel: string) {
  const trigger = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Region'),
  )
  expect(trigger).toBeDefined()
  await act(async () => {
    trigger!.click()
    await Promise.resolve()
  })
  const option = [...document.querySelectorAll('[role="option"]')].find(
    (node) => node.textContent?.trim() === optionLabel,
  ) as HTMLButtonElement | undefined
  expect(option).toBeDefined()
  await act(async () => {
    option!.click()
    await Promise.resolve()
  })
}

async function openWidgetMenu(container: HTMLElement, title: string) {
  const trigger = container.querySelector(
    `button[aria-label="Actions for ${title}"]`,
  ) as HTMLButtonElement | null
  expect(trigger).not.toBeNull()
  await act(async () => {
    trigger!.click()
    await Promise.resolve()
  })
}

function findMenuItem(text: string) {
  const items = [...document.querySelectorAll('[data-slot="menu-item"]')] as HTMLElement[]
  return items.find((item) => item.textContent?.trim() === text)
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function mockDashboardStream(load: (id: string, filters: FilterValues) => Promise<DashboardData>) {
  return spyOn(client, 'streamDashboard').mockImplementation(async (id, filters, { onFrame }) => {
    const payload = await load(id, filters)
    onFrame({
      type: 'meta',
      ...payload,
      unchanged: [],
      cacheKeys: {},
    })
    onFrame({ type: 'done' })
  })
}

test('changing a filter triggers 0 Widget re-renders while waiting on the engine and disables duplicate structuralSharing', async () => {
  const pendingNext = deferred<DashboardData>()
  const dashboardSpy = mockDashboardStream((_id, filters) => {
    if (filters.region === 'EMEA') return pendingNext.promise
    return Promise.resolve(dashboardPayload(100))
  })
  cleanups.push(() => dashboardSpy.mockRestore())

  const renders = trackWidgetRenders()
  const { container, queryClient } = mountDashboard()
  await flush()

  expect(renders).toEqual({ revenue: 1, customers: 1 })
  expect(container.textContent).toContain('100')
  expect(container.textContent).toContain('42')

  const initialQuery = queryClient.getQueryCache().find({
    queryKey: queryKeys.dashboard.data('sales', {}),
  })
  expect(initialQuery?.options.structuralSharing).toBe(false)

  await selectRegion(container, 'EMEA')
  await flush()

  expect(window.location.search).toContain('EMEA')
  expect(renders).toEqual({ revenue: 1, customers: 1 })

  const nextQuery = queryClient.getQueryCache().find({
    queryKey: queryKeys.dashboard.data('sales', { region: 'EMEA' }),
  })
  expect(nextQuery?.options.structuralSharing).toBe(false)

  pendingNext.resolve(dashboardPayload(250, 42))
  await flush()

  expect(container.textContent).toContain('250')
  expect(renders).toEqual({ revenue: 2, customers: 1 })
})

test('View SQL reads the latest filter state after a 0-rerender filter shift and updates live while open', async () => {
  const pendingNext = deferred<DashboardData>()
  const dashboardSpy = mockDashboardStream((_id, filters) => {
    if (Object.keys(filters).length > 0) return pendingNext.promise
    return Promise.resolve(dashboardPayload(100))
  })
  cleanups.push(() => dashboardSpy.mockRestore())

  const sqlSpy = spyOn(client, 'widgetSql').mockImplementation((_id, _widgetId, filters) =>
    Promise.resolve({
      sql: `select 1 as value -- region=${String(filters?.region ?? 'any')}`,
      filters: ['region'],
    }),
  )
  cleanups.push(() => sqlSpy.mockRestore())

  const renders = trackWidgetRenders()
  const { container } = mountDashboard()
  await flush()

  await selectRegion(container, 'EMEA')
  await flush()

  expect(renders).toEqual({ revenue: 1, customers: 1 })
  expect(sqlSpy).toHaveBeenCalledTimes(0)

  await openWidgetMenu(container, 'Revenue')
  await act(async () => {
    findMenuItem('View SQL')!.click()
    await Promise.resolve()
  })
  await flush()

  expect(sqlSpy).toHaveBeenCalledTimes(1)
  expect(sqlSpy.mock.calls[0]).toEqual(['sales', 'revenue', { region: 'EMEA' }])
  expect(document.body.textContent).toContain('Region:')
  expect(document.body.textContent).toContain('EMEA')

  await act(async () => {
    window.history.replaceState(
      null,
      '',
      `http://localhost/?dashboard=sales&filters.sales=${encodeURIComponent(JSON.stringify({ region: 'US' }))}`,
    )
    window.dispatchEvent(new PopStateEvent('popstate'))
    await Promise.resolve()
  })
  await flush()

  expect(sqlSpy).toHaveBeenCalledTimes(2)
  expect(sqlSpy.mock.calls[1]).toEqual(['sales', 'revenue', { region: 'US' }])
  expect(document.body.textContent).toContain('US')
})

test('Copy image reads the latest filter state on demand after a 0-rerender filter shift', async () => {
  const pendingNext = deferred<DashboardData>()
  const dashboardSpy = mockDashboardStream((_id, filters) => {
    if (filters.region === 'EMEA') return pendingNext.promise
    return Promise.resolve(dashboardPayload(100))
  })
  cleanups.push(() => dashboardSpy.mockRestore())

  const capturedSvgs: string[] = []
  const OriginalImage = globalThis.Image
  class FakeImage {
    private listeners = new Map<string, (() => void)[]>()
    addEventListener(event: string, listener: () => void) {
      const list = this.listeners.get(event) ?? []
      list.push(listener)
      this.listeners.set(event, list)
    }
    set src(value: string) {
      if (value.startsWith('data:image/svg+xml;charset=utf-8,')) {
        capturedSvgs.push(decodeURIComponent(value.slice('data:image/svg+xml;charset=utf-8,'.length)))
      }
      queueMicrotask(() => {
        for (const listener of this.listeners.get('load') ?? []) listener()
      })
    }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, writable: true, value: FakeImage })
  cleanups.push(() => {
    Object.defineProperty(globalThis, 'Image', { configurable: true, writable: true, value: OriginalImage })
  })

  const getContextSpy = spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    fillStyle: '',
    fillRect: () => {},
    drawImage: () => {},
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext)
  const toBlobSpy = spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
    callback(new Blob(['png'], { type: 'image/png' })),
  )
  cleanups.push(() => {
    getContextSpy.mockRestore()
    toBlobSpy.mockRestore()
  })

  const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: () => 'blob:png',
  })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => {} })
  cleanups.push(() => {
    if (originalCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL)
    else Reflect.deleteProperty(URL, 'createObjectURL')
    if (originalRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL)
    else Reflect.deleteProperty(URL, 'revokeObjectURL')
  })

  const renders = trackWidgetRenders()
  const { container } = mountDashboard()
  await flush()

  await selectRegion(container, 'EMEA')
  await flush()

  expect(renders).toEqual({ revenue: 1, customers: 1 })

  await openWidgetMenu(container, 'Revenue')
  await act(async () => {
    findMenuItem('Copy image')!.click()
    await Promise.resolve()
  })
  await flush()

  expect(capturedSvgs).toHaveLength(1)
  expect(capturedSvgs[0]).toContain('Region: EMEA')
})

test('Widget holds 0 filterStateStore subscriptions while View SQL is closed and subscribes only while open', async () => {
  const sqlSpy = spyOn(client, 'widgetSql').mockResolvedValue({
    sql: 'select 1 as value',
    filters: ['region'],
  })
  cleanups.push(() => sqlSpy.mockRestore())

  const listeners = new Set<() => void>()
  let snapshot: FilterValues = { region: 'EMEA' }
  const trackedStore: ReadableStore<FilterValues> = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }

  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Widget
          widget={{ id: 'revenue', title: 'Revenue', type: 'kpi', sql: 'select 1 as value' }}
          data={widgetData('revenue', 100)}
          dashboardId="sales"
          filters={[REGION_FILTER]}
          filterStateStore={trackedStore}
          onFilter={() => {}}
          onDrill={() => {}}
          onNavigate={() => {}}
          onExplore={() => {}}
        />
      </QueryClientProvider>,
    )
  })
  cleanups.push(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
  })

  expect(listeners.size).toBe(0)

  await openWidgetMenu(container, 'Revenue')
  await act(async () => {
    findMenuItem('View SQL')!.click()
    await Promise.resolve()
  })
  await flush()

  expect(listeners.size).toBe(1)

  await act(async () => {
    snapshot = { region: 'US' }
    for (const listener of listeners) listener()
    await Promise.resolve()
  })
  await flush()

  expect(sqlSpy).toHaveBeenCalledTimes(2)
  expect(sqlSpy.mock.calls[1]).toEqual(['sales', 'revenue', { region: 'US' }])

  const closeButton = [...document.querySelectorAll('[role="dialog"] button')].find(
    (button) => button.textContent?.trim() === 'Close',
  ) as HTMLButtonElement | undefined
  expect(closeButton).toBeDefined()
  await act(async () => {
    closeButton!.click()
    await Promise.resolve()
  })
  await flush()

  expect(listeners.size).toBe(0)
})

test('SyncButton skips re-renders for unrelated source progress and message-only progress ticks', () => {
  const STRIPE_SOURCE = {
    id: 'stripe',
    name: 'Stripe',
    connector: 'stripe',
    syncedAt: '2026-12-01T12:00:00Z',
    state: { kind: 'synced', at: '2026-12-01T12:00:00Z', warned: false },
    schedule: undefined,
    nextSyncAt: undefined,
    progress: null,
  } as unknown as DashboardData['sources'][number]

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.overview, {
    sources: [STRIPE_SOURCE],
    dashboards: [],
  } as unknown as Overview)

  let renders = 0
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
    queryClient.clear()
  })

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Profiler
          id="sync-button"
          onRender={() => {
            renders += 1
          }}
        >
          <SyncButton sources={[STRIPE_SOURCE]} />
        </Profiler>
      </QueryClientProvider>,
    )
  })
  expect(container.textContent).toContain('Sync now')
  const baseline = renders

  act(() => setSyncProgress('other-source', { message: '100 rows' }))
  act(() => setSyncProgress('other-source', { message: '200 rows' }))
  expect(renders).toBe(baseline)

  act(() => setSyncProgress('stripe', { message: '100 rows' }))
  expect(container.textContent).toContain('Stop sync')
  const whileSyncing = renders
  expect(whileSyncing).toBeGreaterThan(baseline)

  act(() => setSyncProgress('stripe', { message: '200 rows' }))
  act(() => setSyncProgress('stripe', { message: '300 rows' }))
  expect(renders).toBe(whileSyncing)

  act(() => setSyncProgress('stripe', null))
  expect(container.textContent).toContain('Sync now')
})

test('opening a SelectFilter popover does not focus its search input without preventScroll', async () => {
  const dashboardSpy = mockDashboardStream(() => Promise.resolve(dashboardPayload(100)))
  cleanups.push(() => dashboardSpy.mockRestore())

  const unpreventedFocusCalls: string[] = []
  const focusSpy = spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (
    this: HTMLElement,
    options?: FocusOptions,
  ) {
    if (this.tagName === 'INPUT' && !options?.preventScroll) {
      unpreventedFocusCalls.push(this.getAttribute('placeholder') ?? '')
    }
  })
  cleanups.push(() => focusSpy.mockRestore())

  const { container } = mountDashboard()
  await flush()

  const trigger = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Region'),
  )
  expect(trigger).toBeDefined()
  await act(async () => {
    trigger!.click()
    await Promise.resolve()
  })
  await flush()

  expect(unpreventedFocusCalls).toEqual([])
})
