import { UTC } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { act, type ReactNode } from 'react'
import { editorRequestStore } from '~/features/shell/editor-request-store'
import {
  client,
  type DashboardData,
  type DashboardFilter,
  type DashboardStreamFrame,
  type StreamDashboardOptions,
  type WidgetData,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { prefetchDashboard } = await import('~/features/dashboard/dashboard-data')
const { DashboardView } = await import('~/features/dashboard/dashboard-view')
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
    { value: 'APAC', label: 'APAC' },
  ],
}

const DASHBOARD: DashboardData['dashboard'] = {
  id: 'sales',
  title: 'Sales',
  filters: [REGION_FILTER],
  blocks: [
    {
      id: 'revenue',
      title: 'Revenue',
      type: 'kpi',
      width: 'third',
      height: 'short',
      sql: 'select 1 as value',
    },
    { id: 'orders', title: 'Orders', type: 'kpi', width: 'third', height: 'short', sql: 'select 2 as value' },
    {
      id: 'customers',
      title: 'Customers',
      type: 'kpi',
      width: 'third',
      height: 'short',
      ignoresFilters: true,
      sql: 'select 42 as value',
    },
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

function metaFrame(
  overrides: Partial<Extract<DashboardStreamFrame, { type: 'meta' }>> = {},
): Extract<DashboardStreamFrame, { type: 'meta' }> {
  return {
    type: 'meta',
    dashboard: DASHBOARD,
    filterProblems: {},
    filterCapabilities: {},
    sources: [],
    tables: [],
    blockedModels: [],
    head: 'abc',
    timezone: UTC,
    widgets: [],
    unchanged: [],
    cacheKeys: {},
    ...overrides,
  }
}

function mountDashboard(
  queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } }),
) {
  stubCanvasWidth(1000)
  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
  const filterOptionsSpy = spyOn(client, 'filterOptions').mockResolvedValue({})
  cleanups.push(() => filterOptionsSpy.mockRestore())
  queryClient.setQueryData(queryKeys.me, {
    subject: { id: 'u1', name: 'Tester' },
    role: 'viewer',
    workspace: { id: 'ws', name: 'Demo' },
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <DashboardView id="sales" onNavigate={() => {}} />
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
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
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

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('streams widgets progressively, passes viewport priority and known keys, and avoids re-rendering unchanged widgets', async () => {
  const finishEmea = deferred()
  const calls: { filters: Record<string, unknown>; options: StreamDashboardOptions }[] = []

  const streamSpy = spyOn(client, 'streamDashboard').mockImplementation(async (_id, filters, options) => {
    calls.push({ filters, options })
    await Promise.resolve()
    if (filters.region === 'EMEA') {
      options.onFrame(metaFrame({ unchanged: ['customers'], cacheKeys: { customers: 'k_cust' } }))
      options.onFrame({ type: 'widget', widget: widgetData('revenue', 250), cacheKey: 'k_rev_emea' })
      await finishEmea.promise
      options.onFrame({ type: 'widget', widget: widgetData('orders', 99), cacheKey: 'k_ord_emea' })
      options.onFrame({ type: 'done' })
      return
    }
    options.onFrame(
      metaFrame({
        widgets: [
          widgetData('revenue', 100),
          widgetData('orders', 10),
          widgetData('customers', 42, { filters: [], ignoresFilters: true }),
        ],
        cacheKeys: { revenue: 'k_rev_0', orders: 'k_ord_0', customers: 'k_cust' },
      }),
    )
    options.onFrame({ type: 'done' })
  })
  cleanups.push(() => streamSpy.mockRestore())

  const renders = trackWidgetRenders()
  const { container } = mountDashboard()
  await flush()

  const beforeShift = { ...renders }
  expect(container.textContent).toContain('100')
  expect(container.textContent).toContain('10')
  expect(container.textContent).toContain('42')

  const blocks = container.querySelectorAll<HTMLElement>('[data-block-id]')
  for (const block of blocks) {
    const id = block.getAttribute('data-block-id')
    const top = id === 'orders' ? 1200 : id === 'revenue' ? 40 : 200
    block.getBoundingClientRect = () =>
      ({
        top,
        bottom: top + 160,
        left: 0,
        right: 300,
        width: 300,
        height: 160,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect
  }

  await selectRegion(container, 'EMEA')
  await flush()

  expect(calls[1]?.options.priority).toEqual(['revenue', 'customers'])
  expect(calls[1]?.options.known).toEqual({ revenue: 'k_rev_0', orders: 'k_ord_0', customers: 'k_cust' })
  expect(container.textContent).toContain('250')
  expect(container.textContent).toContain('10')
  expect(renders).toEqual({
    revenue: beforeShift.revenue! + 1,
    orders: beforeShift.orders!,
    customers: beforeShift.customers!,
  })

  finishEmea.resolve()
  await flush()

  expect(container.textContent).toContain('99')
  expect(renders).toEqual({
    revenue: beforeShift.revenue! + 1,
    orders: beforeShift.orders! + 1,
    customers: beforeShift.customers!,
  })
})

test('aborts stale stream when a second filter shift arrives mid-stream', async () => {
  const emeaDone = deferred()
  let emeaSignal: AbortSignal | undefined

  const streamSpy = spyOn(client, 'streamDashboard').mockImplementation(async (_id, filters, options) => {
    if (filters.region === 'EMEA') {
      emeaSignal = options.signal
      options.onFrame(metaFrame({ unchanged: ['customers'], cacheKeys: { customers: 'k_cust' } }))
      options.onFrame({ type: 'widget', widget: widgetData('revenue', 250), cacheKey: 'k_rev_emea' })
      await new Promise<void>((resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        void emeaDone.promise.then(resolve)
      })
      return
    }
    if (filters.region === 'APAC') {
      options.onFrame(metaFrame({ unchanged: ['customers'], cacheKeys: { customers: 'k_cust' } }))
      options.onFrame({ type: 'widget', widget: widgetData('revenue', 777), cacheKey: 'k_rev_apac' })
      options.onFrame({ type: 'widget', widget: widgetData('orders', 88), cacheKey: 'k_ord_apac' })
      options.onFrame({ type: 'done' })
      return
    }
    options.onFrame(
      metaFrame({
        widgets: [
          widgetData('revenue', 100),
          widgetData('orders', 10),
          widgetData('customers', 42, { filters: [], ignoresFilters: true }),
        ],
        cacheKeys: { revenue: 'k_rev_0', orders: 'k_ord_0', customers: 'k_cust' },
      }),
    )
    options.onFrame({ type: 'done' })
  })
  cleanups.push(() => streamSpy.mockRestore())

  const { container } = mountDashboard()
  await flush()

  await selectRegion(container, 'EMEA')
  await flush()
  expect(emeaSignal?.aborted).toBe(false)

  await selectRegion(container, 'APAC')
  await flush()

  expect(emeaSignal?.aborted).toBe(true)
  expect(container.textContent).toContain('777')
  expect(container.textContent).toContain('88')
  expect(container.textContent).toContain('42')
})

test('sends prefetched known cache keys on the first filter shift after mounting a prefetched dashboard', async () => {
  const calls: { filters: Record<string, unknown>; options: StreamDashboardOptions }[] = []

  const filterOptionsSpy = spyOn(client, 'filterOptions').mockResolvedValue({})
  const streamSpy = spyOn(client, 'streamDashboard').mockImplementation(async (_id, filters, options) => {
    calls.push({ filters, options })
    await Promise.resolve()
    if (filters.region === 'EMEA') {
      options.onFrame(metaFrame({ unchanged: ['customers'], cacheKeys: { customers: 'k_cust' } }))
      options.onFrame({ type: 'widget', widget: widgetData('revenue', 250), cacheKey: 'k_rev_emea' })
      options.onFrame({ type: 'widget', widget: widgetData('orders', 99), cacheKey: 'k_ord_emea' })
      options.onFrame({ type: 'done' })
      return
    }
    options.onFrame(
      metaFrame({
        widgets: [
          widgetData('revenue', 100),
          widgetData('orders', 10),
          widgetData('customers', 42, { filters: [], ignoresFilters: true }),
        ],
        cacheKeys: { revenue: 'k_rev_0', orders: 'k_ord_0', customers: 'k_cust' },
      }),
    )
    options.onFrame({ type: 'done' })
  })
  cleanups.push(() => {
    filterOptionsSpy.mockRestore()
    streamSpy.mockRestore()
  })

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  cleanups.push(() => queryClient.clear())
  prefetchDashboard(queryClient, 'sales', {})
  await queryClient.getQueryCache().find({ queryKey: queryKeys.dashboard.data('sales', {}) })?.promise

  const renders = trackWidgetRenders()
  const { container } = mountDashboard(queryClient)
  await flush()

  expect(calls).toHaveLength(1)
  expect(container.textContent).toContain('100')
  expect(container.textContent).toContain('10')
  expect(container.textContent).toContain('42')
  const beforeShift = { ...renders }

  await selectRegion(container, 'EMEA')
  await flush()

  expect(calls).toHaveLength(2)
  expect(calls[1]?.options.known).toEqual({ revenue: 'k_rev_0', orders: 'k_ord_0', customers: 'k_cust' })
  expect(container.textContent).toContain('250')
  expect(container.textContent).toContain('99')
  expect(container.textContent).toContain('42')
  expect(renders.customers).toBe(beforeShift.customers)
})
