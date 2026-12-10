import { UTC } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { applyEngineEvent } from '~/hooks/use-engine-events'
import type { MetricCatalog, Overview, Reader } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { client } = await import('~/lib/engine')
const { metricsViewStore } = await import('~/features/metrics/metrics-store')
const { MetricsView } = await import('~/features/metrics/metrics-view')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
  notifyManager.setScheduler((callback) => queueMicrotask(callback))
})

afterAll(async () => {
  notifyManager.setScheduler((callback) => setTimeout(callback, 0))
  await GlobalRegistrator.unregister()
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  metricsViewStore.reset()
})

const OVERVIEW: Overview = {
  workspace: 'Demo',
  browserHost: false,
  sources: [],
  models: [],
  dashboards: [{ id: 'sales', title: 'Sales pipeline', sources: ['demo'], problem: null }],
  dashboardFolders: [],
}

const CATALOG: MetricCatalog = {
  metrics: [
    {
      id: 'won_revenue',
      label: 'Won revenue',
      model: 'deals',
      sql: 'coalesce(sum(amount), 0)',
      rows: 'is_won',
      description: 'Total closed-won deal value.',
      synonyms: ['bookings'],
      category: 'Revenue',
      defaultGrain: 'month',
      defaultPeriod: 'last_90_days',
      target: 200_000,
      format: 'currency',
    },
    {
      id: 'open_pipeline',
      label: 'Open pipeline',
      model: 'deals',
      sql: 'coalesce(sum(amount), 0)',
      rows: 'not is_closed',
      description: 'Total active open deal value.',
      category: 'Pipeline',
      format: 'currency',
      compact: true,
    },
    {
      id: 'revenue_per_closed_deal',
      label: 'Revenue per closed deal',
      metrics: { won: 'won_revenue', closed: 'closed_deals' },
      sql: 'won / nullif(closed, 0)',
      description: 'Won revenue per closed deal.',
      category: 'Efficiency',
      target: 8000,
      format: 'currency',
    },
  ],
  unreadable: [
    {
      id: 'bad_metric',
      problem: 'metrics/bad_metric.json is not a metric this version of Etlo reads: it is not valid JSON.',
    },
  ],
  readers: {
    won_revenue: [
      { kind: 'dashboard', id: 'sales' },
      { kind: 'metric', id: 'revenue_per_closed_deal' },
    ],
    open_pipeline: [],
    revenue_per_closed_deal: [{ kind: 'dashboard', id: 'sales' }],
    bad_metric: [],
  },
  dimensions: {
    won_revenue: ['country', 'owner', 'team', 'segment'],
    open_pipeline: ['owner', 'stage'],
    revenue_per_closed_deal: ['team'],
  },
  leafModels: {
    won_revenue: ['deals'],
    open_pipeline: ['deals'],
    revenue_per_closed_deal: ['deals', 'monthly_revenue'],
  },
  time: {
    won_revenue: { kind: 'column', column: 'closed_at' },
    open_pipeline: { kind: 'timeless' },
    revenue_per_closed_deal: { kind: 'derived' },
  },
}

function stubMetricQueries() {
  const calls: { id: string; input: unknown }[] = []
  const spy = spyOn(client.metrics, 'query').mockImplementation(async (id, input) => {
    calls.push({ id, input })
    const isSeries = input.grain !== null && input.grain !== undefined
    return {
      metric: { id, label: id },
      timezone: 'UTC',
      period: input.period ?? null,
      grain: isSeries ? 'week' : null,
      breakdown: null,
      appliedFilters: {},
      columns: isSeries
        ? [
            { name: 'period', type: 'DATE', kind: 'date' },
            { name: 'value', type: 'DOUBLE', kind: 'number' },
          ]
        : [{ name: 'value', type: 'DOUBLE', kind: 'number' }],
      rows: isSeries
        ? [
            { period: '2026-09-07', value: 110_000 },
            { period: '2026-09-14', value: 145_000 },
            { period: '2026-09-21', value: 180_000 },
          ]
        : [{ value: id === 'won_revenue' ? 450_000 : id === 'open_pipeline' ? 120_000 : 9200 }],
      rowCount: isSeries ? 3 : 1,
      truncated: false,
      comparison:
        input.compare === 'previous' ? { kind: 'previous', from: '2026-06-01', to: '2026-08-31' } : null,
      comparisonRows: input.compare === 'previous' ? [{ value: 360_000 }] : undefined,
      sql: `SELECT /* compiled ${id} */ 1`,
      cached: false,
      computedAt: '2026-12-05T12:00:00Z',
      durationMs: 4,
      tables: ['models.deals'],
      trust: { asOf: '2026-12-05T12:00:00Z', timezone: 'UTC', oldestSyncAt: null, warnings: [] },
    }
  })
  const tzSpy = spyOn(client.projectTimezone, 'get').mockResolvedValue({ kind: 'named', timezone: UTC })
  cleanups.push(() => {
    spy.mockRestore()
    tzSpy.mockRestore()
  })
  return { calls, spy }
}

function renderMetrics(role: 'owner' | 'viewer', catalog: MetricCatalog = CATALOG) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  })
  queryClient.setQueryData(queryKeys.me, {
    subject: { id: 'u1', name: 'Ada' },
    role,
    workspace: 'Demo',
  })
  queryClient.setQueryData(queryKeys.metrics.list, catalog)
  queryClient.setQueryData(queryKeys.projectTimezone, { kind: 'named', timezone: UTC })

  const explored: string[] = []
  const prefilled: string[] = []
  const openedTables: string[] = []
  const openedDashboards: string[] = []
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
        <MetricsView
          overview={OVERVIEW}
          onExploreMetric={(metricId) => explored.push(metricId)}
          onPrefillInNewChat={(text) => prefilled.push(text)}
          onOpenTable={(table) => openedTables.push(table)}
          onOpenDashboard={(dashboardId) => openedDashboards.push(dashboardId)}
        />
      </QueryClientProvider>,
    )
  })
  return { container, queryClient, explored, prefilled, openedTables, openedDashboards }
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function findButton(root: ParentNode, match: string) {
  return [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === match || button.getAttribute('aria-label') === match,
  )
}

async function waitForQueries(queryClient: QueryClient) {
  if (queryClient.isFetching() > 0 || queryClient.isMutating() > 0) {
    await new Promise<void>((resolve) => {
      const check = () => {
        if (queryClient.isFetching() === 0 && queryClient.isMutating() === 0) {
          unsubQuery()
          unsubMut()
          resolve()
        }
      }
      const unsubQuery = queryClient.getQueryCache().subscribe(check)
      const unsubMut = queryClient.getMutationCache().subscribe(check)
      check()
    })
  }
  await new Promise<void>((resolve) => queueMicrotask(resolve))
  await new Promise<void>((resolve) => setImmediate(resolve))
}

test('switches across Cards, Table, and Map lenses, opens the Metric Sheet with compiled SQL, and respects timeless metrics', async () => {
  const { calls } = stubMetricQueries()
  const { container, queryClient, explored, prefilled, openedTables, openedDashboards } =
    renderMetrics('owner')

  await act(async () => {
    await waitForQueries(queryClient)
  })

  expect(container.textContent).toContain('Won revenue')
  expect(container.textContent).toContain('Open pipeline')
  expect(container.textContent).toContain('Revenue per closed deal')
  expect(container.textContent).toContain('metrics/bad_metric.json')
  expect(container.textContent).toContain('Overall value')

  const openPipelineCalls = calls.filter((entry) => entry.id === 'open_pipeline')
  expect(openPipelineCalls).toEqual([{ id: 'open_pipeline', input: { period: 'all_time', grain: null } }])

  await act(async () => {
    findButton(container, 'Won revenue')?.click()
  })
  const detail = container.querySelector('[data-slot="metric-detail"]')
  expect(detail).not.toBeNull()
  expect(detail?.textContent).toContain('Total closed-won deal value.')
  expect(detail?.textContent).toContain('models.deals')
  expect(detail?.textContent).toContain('closed_at')
  expect(detail?.textContent).toContain('is_won')
  expect(detail?.textContent).toContain('Sales pipeline')
  expect(detail?.textContent).toContain('bookings')
  expect(detail?.textContent).toContain('Compiled SQL')
  expect(detail?.textContent).toContain('compiled won_revenue')

  await act(async () => {
    findButton(detail ?? container, 'Edit')?.click()
  })
  expect(prefilled[0]).toContain('won_revenue')

  await act(async () => {
    findButton(detail ?? container, 'Revenue per closed deal')?.click()
  })
  expect(metricsViewStore.getSnapshot()).toMatchObject({
    activeMetricId: 'revenue_per_closed_deal',
    metricHistory: ['won_revenue'],
  })
  await act(async () => {
    findButton(container, 'Back to Won revenue')?.click()
  })
  expect(metricsViewStore.getSnapshot().activeMetricId).toBe('won_revenue')

  await act(async () => {
    findButton(container, 'Explore')?.click()
  })
  expect(explored).toEqual(['won_revenue'])

  await act(async () => {
    findButton(container, 'Back to Metrics')?.click()
  })
  expect(metricsViewStore.getSnapshot().activeMetricId).toBeNull()

  await act(async () => {
    metricsViewStore.setLens('table')
  })
  expect(container.querySelector('table')).not.toBeNull()
  const tableRows = container.querySelectorAll('tbody tr')
  expect(tableRows).toHaveLength(3)
  expect(container.textContent).toContain('Category')
  expect(container.textContent).toContain('Target')

  await act(async () => {
    findButton(container, 'Metric')?.click()
  })
  const sortedFirstRow = container.querySelector('tbody tr')
  expect(sortedFirstRow?.textContent).toContain('Open pipeline')

  await act(async () => {
    metricsViewStore.setLens('map')
  })
  expect(container.textContent).toContain('models.deals')
  expect(container.textContent).toContain('Sales pipeline')

  await act(async () => {
    findButton(container, 'deals')?.click()
    findButton(container, 'Sales pipeline')?.click()
  })
  expect(openedTables).toEqual(['models.deals'])
  expect(openedDashboards).toEqual(['sales'])

  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search metrics"]')
  expect(search).not.toBeNull()
  await act(async () => {
    if (search) setInputValue(search, 'bookings')
  })
  expect(container.textContent).toContain('Won revenue')
  expect(container.textContent).not.toContain('Open pipeline')
})

test('viewer can inspect and Explore metrics but sees no New metric, Edit with agent, Fix, or Delete controls', async () => {
  stubMetricQueries()
  const { container, queryClient, explored } = renderMetrics('viewer')
  await act(async () => {
    await waitForQueries(queryClient)
  })

  expect(findButton(container, 'New metric')).toBeUndefined()
  expect(findButton(container, 'Fix bad_metric')).toBeUndefined()
  expect(findButton(container, 'Delete bad_metric')).toBeUndefined()

  await act(async () => {
    findButton(container, 'Revenue per closed deal')?.click()
  })
  const detail = container.querySelector('[data-slot="metric-detail"]')
  expect(detail?.textContent).toContain('Built from')
  expect(detail?.textContent).toContain('won / nullif(closed, 0)')
  expect(findButton(detail ?? container, 'Edit')).toBeUndefined()
  expect(findButton(detail ?? container, 'Delete Revenue per closed deal')).toBeUndefined()

  await act(async () => {
    findButton(detail ?? container, 'Explore')?.click()
  })
  expect(explored).toEqual(['revenue_per_closed_deal'])
})

test('delete refuses metrics with readers and deletes unused metrics from the detail page', async () => {
  stubMetricQueries()
  const readersByMetric: Record<string, Reader[]> = {
    won_revenue: CATALOG.readers.won_revenue ?? [],
    open_pipeline: [],
  }
  const readersSpy = spyOn(client.metrics, 'readers').mockImplementation(
    async (id) => readersByMetric[id] ?? [],
  )
  const listSpy = spyOn(client.metrics, 'list').mockResolvedValue(CATALOG)
  const deletedIds: string[] = []
  const deleteSpy = spyOn(client.metrics, 'delete').mockImplementation(async (id) => {
    deletedIds.push(id)
    return { ok: true, commit: 'del123' }
  })
  cleanups.push(() => {
    readersSpy.mockRestore()
    listSpy.mockRestore()
    deleteSpy.mockRestore()
  })

  const { container, queryClient } = renderMetrics('owner')
  await act(async () => {
    await waitForQueries(queryClient)
  })

  await act(async () => {
    findButton(container, 'Won revenue')?.click()
  })
  await act(async () => {
    findButton(container, 'Delete Won revenue')?.click()
  })
  await act(async () => {
    await waitForQueries(queryClient)
  })
  const dialogs = [...document.body.querySelectorAll('[role="dialog"]')]
  const blockedDialog = dialogs.find((dialog) => dialog.textContent?.includes('Delete Won revenue?'))
  expect(blockedDialog?.textContent).toContain('Sales pipeline')
  expect(findButton(blockedDialog ?? document.body, 'Delete metric')?.disabled).toBe(true)
  await act(async () => {
    findButton(blockedDialog ?? document.body, 'Cancel')?.click()
  })

  await act(async () => {
    metricsViewStore.openMetric('open_pipeline')
  })
  await act(async () => {
    findButton(container, 'Delete Open pipeline')?.click()
  })
  await act(async () => {
    await waitForQueries(queryClient)
  })
  const openDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((dialog) =>
    dialog.textContent?.includes('Delete Open pipeline?'),
  )
  expect(openDialog?.textContent).toContain('No derived metrics or dashboards read this metric.')
  const confirm = findButton(openDialog ?? document.body, 'Delete metric')
  expect(confirm?.disabled).toBe(false)
  await act(async () => {
    confirm?.click()
  })
  await act(async () => {
    await waitForQueries(queryClient)
  })
  expect(deletedIds).toEqual(['open_pipeline'])
  expect(metricsViewStore.getSnapshot().activeMetricId).toBeNull()
})

test('project-changed engine event invalidates the metrics catalog query', async () => {
  stubMetricQueries()
  const listSpy = spyOn(client.metrics, 'list').mockResolvedValue(CATALOG)
  cleanups.push(() => listSpy.mockRestore())
  const { queryClient } = renderMetrics('owner')
  await act(async () => {
    await waitForQueries(queryClient)
  })
  expect(queryClient.getQueryState(queryKeys.metrics.list)?.isInvalidated).toBe(false)

  await act(async () => {
    applyEngineEvent(queryClient, { type: 'project-changed' })
    await waitForQueries(queryClient)
  })
  expect(listSpy).toHaveBeenCalledTimes(1)
})

test('defers pulse skeletons on fast loads and keeps previous values while changing period', async () => {
  const gate = { promise: null as Promise<void> | null, release: () => {} }
  function blockQueries() {
    gate.promise = new Promise<void>((resolve) => {
      gate.release = () => {
        gate.promise = null
        resolve()
      }
    })
  }
  blockQueries()
  const querySpy = spyOn(client.metrics, 'query').mockImplementation(async (id, input) => {
    if (gate.promise) await gate.promise
    const isSeries = input.grain !== null && input.grain !== undefined
    return {
      metric: { id, label: id },
      timezone: 'UTC',
      period: input.period ?? null,
      grain: isSeries ? 'week' : null,
      breakdown: null,
      appliedFilters: {},
      columns: isSeries
        ? [
            { name: 'period', type: 'DATE', kind: 'date' },
            { name: 'value', type: 'DOUBLE', kind: 'number' },
          ]
        : [{ name: 'value', type: 'DOUBLE', kind: 'number' }],
      rows: isSeries
        ? [
            { period: '2026-09-07', value: 110_000 },
            { period: '2026-09-14', value: 145_000 },
          ]
        : [{ value: input.period === 'last_30_days' ? 123_000 : 450_000 }],
      rowCount: isSeries ? 2 : 1,
      truncated: false,
      comparison:
        input.compare === 'previous' ? { kind: 'previous', from: '2026-06-01', to: '2026-08-31' } : null,
      comparisonRows: input.compare === 'previous' ? [{ value: 360_000 }] : undefined,
      sql: `SELECT /* compiled ${id} */ 1`,
      cached: false,
      computedAt: '2026-12-05T12:00:00Z',
      durationMs: 4,
      tables: ['models.deals'],
      trust: { asOf: '2026-12-05T12:00:00Z', timezone: 'UTC', oldestSyncAt: null, warnings: [] },
    }
  })
  const tzSpy = spyOn(client.projectTimezone, 'get').mockResolvedValue({ kind: 'named', timezone: UTC })
  cleanups.push(() => {
    gate.release()
    querySpy.mockRestore()
    tzSpy.mockRestore()
  })

  const { container, queryClient } = renderMetrics('owner')
  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)

  gate.release()
  await act(async () => {
    await waitForQueries(queryClient)
  })
  expect(container.textContent).toContain('$450K')

  blockQueries()
  await act(async () => {
    metricsViewStore.setPeriod('last_30_days')
  })
  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)
  expect(container.textContent).toContain('$450K')

  gate.release()
  await act(async () => {
    await waitForQueries(queryClient)
  })
  expect(container.textContent).toContain('$123K')
})
