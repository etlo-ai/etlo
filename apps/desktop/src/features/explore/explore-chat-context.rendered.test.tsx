import { UTC } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { client, type DashboardData, type ExploreData, type WidgetData } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ExploreView, MetricExploreView } = await import('~/features/explore/explore-view')
const { exploreChatStore } = await import('~/features/explore/explore-chat-store')
const { TabActiveContext } = await import('~/lib/tab-active')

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
  resetUrl()
})

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function sampleWidget(id = 'revenue'): WidgetData {
  return {
    id,
    result: {
      columns: [{ name: 'value', type: 'INTEGER', kind: 'number' }],
      rows: [{ value: 123 }],
    },
    error: null,
    cached: false,
    computedAt: '2026-11-30T09:00:00.000Z',
    durationMs: 4,
    dependencies: ['models.orders'],
    filters: [],
    grain: null,
    grainColumn: null,
    grainFilter: null,
    comparison: null,
    breakdown: null,
    ignoresFilters: false,
  }
}

const SAMPLE_DASHBOARD: DashboardData = {
  dashboard: {
    id: 'sales',
    title: 'Sales',
    filters: [],
    blocks: [{ id: 'revenue', title: 'Revenue', type: 'kpi', sql: 'select 123 as value' }],
  },
  widgets: [sampleWidget()],
  filterProblems: {},
  filterCapabilities: {},
  sources: [],
  tables: ['models.orders'],
  blockedModels: [],
  head: 'abc',
  timezone: UTC,
}

const SAMPLE_EXPLORE: ExploreData = {
  widget: sampleWidget(),
  breakdowns: [],
  breakdown: null,
  hasRows: false,
  rowsColumns: [],
  rowsLegs: [],
  narrowable: { x: null, series: null, kpi: null, rowsBehind: false, comparisonRows: null },
  types: ['kpi'],
  sql: 'select 123 as value',
  comparisonSql: null,
  narrowings: [],
  otherGrouped: false,
  filterProblems: {},
  filterCapabilities: {},
  timezone: UTC,
  periodFilterId: null,
  comparison: null,
  calculation: null,
  comparisonAvailability: { status: 'ineligible' },
  calculationAvailability: {
    cumulative: { status: 'ineligible' },
    rolling: { status: 'ineligible' },
  },
  comparisonData: null,
  rawSeries: null,
}

function createHarness() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.me, {
    subject: { id: 'u1', name: 'Tester' },
    role: 'viewer',
    workspace: { id: 'ws', name: 'Demo' },
  })
  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
  })
  return { queryClient, root }
}

test('ExploreView attaches its dashboard explore context only while its tab is active', async () => {
  const exploreSpy = spyOn(client, 'explore').mockResolvedValue(SAMPLE_EXPLORE)
  cleanups.push(() => exploreSpy.mockRestore())

  const { queryClient, root } = createHarness()
  queryClient.setQueryData(queryKeys.dashboard.data('sales', {}), SAMPLE_DASHBOARD)

  const renderWithActive = (active: boolean) => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TabActiveContext.Provider value={active}>
            <ExploreView
              dashboardId="sales"
              widgetId="revenue"
              openingPoint={undefined}
              backTo="Sales"
              onBack={() => {}}
              onNavigate={() => {}}
            />
          </TabActiveContext.Provider>
        </QueryClientProvider>,
      )
    })
  }

  renderWithActive(true)
  await flushMicrotasks()
  expect(exploreChatStore.getSnapshot()?.dashboardId).toBe('sales')
  expect(exploreChatStore.getSnapshot()?.view.widgetId).toBe('revenue')

  renderWithActive(false)
  expect(exploreChatStore.getSnapshot()).toBeNull()

  renderWithActive(true)
  expect(exploreChatStore.getSnapshot()?.dashboardId).toBe('sales')
  expect(exploreChatStore.getSnapshot()?.view.widgetId).toBe('revenue')
})

test('MetricExploreView does not attach dashboard explore context to chat', async () => {
  const widgetDef = {
    id: 'auto_orders_count',
    title: 'Orders count',
    type: 'kpi' as const,
    metric: 'auto_orders_count',
  }
  const metricExploreSpy = spyOn(client.metrics, 'explore').mockResolvedValue({
    ...SAMPLE_EXPLORE,
    widget: sampleWidget(widgetDef.id),
    dashboard: {
      id: `__metric_${widgetDef.id}`,
      title: widgetDef.title,
      filters: [],
      blocks: [widgetDef],
    },
    widgetDef,
  })
  cleanups.push(() => metricExploreSpy.mockRestore())

  const { queryClient, root } = createHarness()

  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MetricExploreView
          metricId={widgetDef.id}
          openingPoint={undefined}
          backTo="Metrics"
          onBack={() => {}}
          onNavigate={() => {}}
        />
      </QueryClientProvider>,
    )
  })
  await flushMicrotasks()

  expect(exploreChatStore.getSnapshot()).toBeNull()
})
