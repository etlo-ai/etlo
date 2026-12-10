import { UTC } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { client, type DashboardData, type ExploreData } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ExploreView } = await import('~/features/explore/explore-view')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})

afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  window.history.replaceState(null, '', '/')
})

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

test('ExploreView keeps non-ignored filters editable and shows a quiet fixed-filter note for partial ignoresFilters', async () => {
  const dashboardData: DashboardData = {
    dashboard: {
      id: 'sales',
      title: 'Sales',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'this_month' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day', follows: 'period' },
        { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'US'] },
      ],
      blocks: [
        {
          id: 'trend',
          title: 'Revenue trend',
          type: 'line',
          sql: 'select {{grain: day}} as day, sum(revenue) as revenue from orders where {{period: day}} [[and region = {{region}}]] group by 1',
          x: 'day',
          y: 'revenue',
          ignoresFilters: ['period'],
        },
      ],
    },
    widgets: [],
    filterProblems: {},
    filterCapabilities: {},
    tables: [],
    sources: [],
    blockedModels: [],
    timezone: UTC,
    head: null,
  }

  const exploreResponse: ExploreData = {
    widget: {
      id: 'trend',
      result: {
        columns: [
          { name: 'day', type: 'VARCHAR', kind: 'string' },
          { name: 'revenue', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [{ day: '2026-12-01', revenue: 100 }],
      },
      error: null,
      cached: false,
      computedAt: '2026-12-03T10:00:00.000Z',
      durationMs: 12,
      dependencies: [],
      filters: ['grain', 'region'],
      grain: 'day',
      grainFilter: 'grain',
      grainColumn: 'day',
      comparison: null,
      breakdown: null,
      ignoresFilters: ['period'],
    },
    breakdowns: [],
    breakdown: null,
    hasRows: false,
    rowsColumns: [],
    rowsLegs: [],
    narrowable: { x: null, series: null, kpi: null, rowsBehind: false, comparisonRows: null },
    types: ['line', 'bar', 'table'],
    sql: 'select day, revenue from orders',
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
      cumulative: { status: 'available' },
      rolling: { status: 'available', windows: [7, 28] },
    },
    comparisonData: null,
    rawSeries: null,
  }

  const exploreSpy = spyOn(client, 'explore').mockResolvedValue(exploreResponse)
  cleanups.push(() => exploreSpy.mockRestore())

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
  queryClient.setQueryData(queryKeys.me, {
    subject: { id: 'u1', name: 'Tester' },
    role: 'viewer',
    workspace: { id: 'ws', name: 'Demo' },
  })
  queryClient.setQueryData(queryKeys.dashboard.data('sales', {}), dashboardData)

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ExploreView
          dashboardId="sales"
          widgetId="trend"
          openingPoint={undefined}
          backTo="Sales"
          onBack={() => {}}
          onNavigate={() => {}}
        />
      </QueryClientProvider>,
    )
  })
  cleanups.push(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
  })
  await flushMicrotasks()

  const panel = container.querySelector('[data-slot="explore-panel"]')
  expect(panel?.textContent).toContain('Region')
  expect(panel?.textContent).toContain('Period is fixed to its default on this widget.')
  const timeBar = container.querySelector('[data-slot="explore-time-bar"]')
  expect(timeBar?.textContent ?? '').not.toContain('This month')
})
