import { parseDay, UTC, type Day } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, jest, spyOn, test } from 'bun:test'
import { act } from 'react'
import { SKELETON_DELAY_MS } from '~/features/dashboard/use-dashboard-switch'
import { client, type DashboardData, type ExploreCut, type ExploreData, type WidgetData } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

const day = (value: string): Day => parseDay(value)!

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ExploreView } = await import('~/features/explore/explore-view')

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

function sampleWidget(): WidgetData {
  return {
    id: 'revenue',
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

function mountExplore(queryClient: QueryClient) {
  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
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
        <ExploreView
          dashboardId="sales"
          widgetId="revenue"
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
  return container
}

test('ExploreView delays the loading skeleton for SKELETON_DELAY_MS while waiting on definition and explore data', async () => {
  jest.useFakeTimers()
  cleanups.push(() => jest.useRealTimers())

  let resolveDashboard!: (value: DashboardData) => void
  const dashboardSpy = spyOn(client, 'dashboard').mockImplementation(
    () =>
      new Promise<DashboardData>((resolve) => {
        resolveDashboard = resolve
      }),
  )
  let resolveExplore!: (value: ExploreData) => void
  const exploreSpy = spyOn(client, 'explore').mockImplementation(
    () =>
      new Promise<ExploreData>((resolve) => {
        resolveExplore = resolve
      }),
  )
  cleanups.push(() => {
    dashboardSpy.mockRestore()
    exploreSpy.mockRestore()
  })

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const container = mountExplore(queryClient)

  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)

  act(() => {
    jest.advanceTimersByTime(SKELETON_DELAY_MS - 1)
  })
  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)

  act(() => {
    jest.advanceTimersByTime(1)
  })
  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2)

  await act(async () => {
    resolveDashboard(SAMPLE_DASHBOARD)
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(container.textContent).toContain('Revenue')
  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)

  act(() => {
    jest.advanceTimersByTime(SKELETON_DELAY_MS - 1)
  })
  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)

  act(() => {
    jest.advanceTimersByTime(1)
  })
  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(1)

  await act(async () => {
    resolveExplore(SAMPLE_EXPLORE)
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)
  expect(container.textContent).toContain('123')
})

test('ExplorePage renders fast explore responses without ever showing a skeleton', async () => {
  jest.useFakeTimers()
  cleanups.push(() => jest.useRealTimers())

  let resolveExplore!: (value: ExploreData) => void
  const exploreSpy = spyOn(client, 'explore').mockImplementation(
    () =>
      new Promise<ExploreData>((resolve) => {
        resolveExplore = resolve
      }),
  )
  cleanups.push(() => exploreSpy.mockRestore())

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.dashboard.data('sales', {}), SAMPLE_DASHBOARD)
  const container = mountExplore(queryClient)

  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)

  act(() => {
    jest.advanceTimersByTime(40)
  })
  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)

  await act(async () => {
    resolveExplore(SAMPLE_EXPLORE)
    await Promise.resolve()
    await Promise.resolve()
  })

  expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)
  expect(container.textContent).toContain('123')
})

function timeSeriesDashboard(): DashboardData {
  return {
    ...SAMPLE_DASHBOARD,
    dashboard: {
      id: 'sales',
      title: 'Sales',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day', follows: 'period' },
      ],
      blocks: [
        {
          id: 'trend',
          title: 'Daily revenue',
          type: 'line',
          x: 'day',
          y: 'revenue',
          breakdowns: [{ column: 'region', label: 'Region' }],
          sql: 'select day, revenue from orders',
        },
      ],
    },
    widgets: [],
  }
}

function timeSeriesExplore(cut: ExploreCut): ExploreData {
  const brokenDown = cut.breakdown !== null && cut.breakdown !== undefined
  const comparison = brokenDown ? null : (cut.comparison ?? null)
  const calculation = cut.calculation ?? null
  const rolling = calculation?.kind === 'rolling'
  let comparisonSql: string | null = null
  if (comparison) {
    comparisonSql = rolling
      ? "select day, revenue from orders where day >= date '2026-10-26' and day < date '2026-11-03'"
      : "select day, revenue from orders where day >= date '2026-11-01' and day < date '2026-11-03'"
  }
  return {
    ...SAMPLE_EXPLORE,
    sql: rolling
      ? "select day, revenue from orders where day >= date '2026-11-25' and day < date '2026-12-03'"
      : "select day, revenue from orders where day >= date '2026-12-01' and day < date '2026-12-03'",
    comparisonSql,
    widget: {
      ...sampleWidget(),
      id: 'trend',
      result: {
        columns: [
          { name: 'day', type: 'VARCHAR', kind: 'string' },
          { name: 'revenue', type: 'DOUBLE', kind: 'number' },
        ],
        rows: [
          { day: '2026-12-01', revenue: 100 },
          { day: '2026-12-02', revenue: 120 },
        ],
      },
      filters: ['period', 'grain'],
      grain: 'day',
      grainColumn: 'day',
      grainFilter: 'grain',
      breakdown: cut.breakdown ?? null,
    },
    breakdowns: [{ column: 'region', label: 'Region' }],
    breakdown: cut.breakdown ?? null,
    types: ['line', 'area', 'bar', 'table'],
    periodFilterId: 'period',
    comparison,
    calculation,
    comparisonAvailability: brokenDown
      ? { status: 'disabled', reason: 'active_breakdown' }
      : { status: 'available' },
    calculationAvailability: {
      cumulative: { status: 'available' },
      rolling: { status: 'available', windows: [7, 28] },
    },
    comparisonData: comparison
      ? {
          kind: comparison,
          period: { first: day('2026-11-01'), last: day('2026-11-02') },
          fullPeriod: null,
          paceTarget: null,
          points: [
            {
              bucket: day('2026-12-01'),
              comparisonBucket: day('2026-11-01'),
              comparisonValue: 90,
              delta: 10,
              deltaPercent: 10 / 90,
              paceTail: false,
            },
            {
              bucket: day('2026-12-02'),
              comparisonBucket: day('2026-11-02'),
              comparisonValue: 110,
              delta: 10,
              deltaPercent: 10 / 110,
              paceTail: false,
            },
          ],
        }
      : null,
    rawSeries:
      calculation?.kind === 'rolling' && !brokenDown
        ? [
            { bucket: day('2026-12-01'), value: 95 },
            { bucket: day('2026-12-02'), value: 130 },
          ]
        : null,
  }
}

function mountTimeExplore(queryClient: QueryClient) {
  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))
  queryClient.setQueryData(queryKeys.me, {
    subject: { id: 'u1', name: 'Tester' },
    role: 'viewer',
    workspace: { id: 'ws', name: 'Demo' },
  })
  queryClient.setQueryData(queryKeys.dashboard.data('sales', {}), timeSeriesDashboard())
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
  return container
}

function clickButton(container: HTMLElement, text: string) {
  const button = [...container.querySelectorAll('button')].find((el) => el.textContent?.trim() === text)
  expect(button).toBeDefined()
  act(() => {
    button?.click()
  })
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

test('ExploreView persists comparison and calculation in the URL, suspends/resumes across breakdown, and preserves across chart types', async () => {
  const sentCuts: ExploreCut[] = []
  const exploreSpy = spyOn(client, 'explore').mockImplementation(async (_id, cut) => {
    sentCuts.push(cut)
    return timeSeriesExplore(cut)
  })
  cleanups.push(() => exploreSpy.mockRestore())

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const container = mountTimeExplore(queryClient)
  await flushMicrotasks()

  clickButton(container, 'Previous period')
  await flushMicrotasks()
  expect(new URLSearchParams(window.location.search).get('explore.compare')).toBe('previous')

  clickButton(container, '7d rolling')
  await flushMicrotasks()
  expect(new URLSearchParams(window.location.search).get('explore.calc')).toBe('roll:7')
  expect(container.textContent).toContain('Show raw behind')

  clickButton(container, 'Region')
  await flushMicrotasks()
  expect(new URLSearchParams(window.location.search).has('explore.compare')).toBe(false)
  expect(container.textContent).toContain('Single series only')
  expect(container.textContent).not.toContain('This link asked for something')

  clickButton(container, 'Clear breakdown')
  await flushMicrotasks()
  expect(new URLSearchParams(window.location.search).get('explore.compare')).toBe('previous')
  expect(new URLSearchParams(window.location.search).get('explore.calc')).toBe('roll:7')

  clickButton(container, 'Table')
  await flushMicrotasks()
  expect(new URLSearchParams(window.location.search).get('explore.type')).toBe('table')
  expect(new URLSearchParams(window.location.search).get('explore.compare')).toBe('previous')
  expect(new URLSearchParams(window.location.search).get('explore.calc')).toBe('roll:7')
  expect(sentCuts.every((cut) => !(cut.breakdown && cut.comparison))).toBe(true)
})

test('ExploreView drops incompatible URL comparison and calculation via probe without sending illegal cuts to the engine', async () => {
  const happy = (window as unknown as { happyDOM?: { setURL: (url: string) => void } }).happyDOM
  const staleUrl =
    'http://localhost/?dashboard=sales&widget=trend&explore.breakdown=%22region%22&explore.compare=previous&explore.calc=cum'
  if (happy) happy.setURL(staleUrl)
  else window.history.replaceState(null, '', staleUrl)

  const sentCuts: ExploreCut[] = []
  const exploreSpy = spyOn(client, 'explore').mockImplementation(async (_id, cut) => {
    sentCuts.push(cut)
    return {
      ...timeSeriesExplore(cut),
      calculationAvailability: {
        cumulative: { status: 'disabled', reason: 'percent_format' },
        rolling: { status: 'available', windows: [7, 28] },
      },
    }
  })
  cleanups.push(() => exploreSpy.mockRestore())

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const container = mountTimeExplore(queryClient)
  await flushMicrotasks()

  expect(sentCuts).toHaveLength(1)
  expect(sentCuts[0]?.comparison).toBeUndefined()
  expect(sentCuts[0]?.calculation).toBeUndefined()
  expect(container.textContent).toContain('This link asked for something the widget no longer has')
  expect(container.textContent).toContain('the comparison')
  expect(container.textContent).toContain('the cumulative calculation')
})

test('ExploreView View SQL shows single query when Comparison is off, both queries with lookback when active, and Copy data copies compared/rolling TSV', async () => {
  const exploreSpy = spyOn(client, 'explore').mockImplementation(async (_id, cut) => timeSeriesExplore(cut))
  cleanups.push(() => exploreSpy.mockRestore())

  const copied: string[] = []
  const clipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text)
      },
    },
  })
  cleanups.push(() => {
    if (clipboardDesc) Object.defineProperty(navigator, 'clipboard', clipboardDesc)
    else Reflect.deleteProperty(navigator, 'clipboard')
  })

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const container = mountTimeExplore(queryClient)
  await flushMicrotasks()

  const clickIcon = (label: string) => {
    const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    expect(button).not.toBeNull()
    act(() => button?.click())
  }

  clickIcon('View SQL')
  await act(async () => {
    await import('~/features/dashboard/drill/sql-code-content')
  })
  await flushMicrotasks()
  const singleBlocks = [...document.body.querySelectorAll('[data-slot="code-block"]')]
  expect(singleBlocks).toHaveLength(1)
  expect(singleBlocks[0]?.textContent).toContain('2026-12-01')
  expect(document.body.textContent).not.toContain('Comparison SQL')

  clickButton(container, 'Previous period')
  await flushMicrotasks()
  clickButton(container, '7d rolling')
  await flushMicrotasks()

  const dualBlocks = [...document.body.querySelectorAll('[data-slot="code-block"]')]
  expect(dualBlocks).toHaveLength(2)
  expect(dualBlocks[0]?.textContent).toContain('Primary SQL')
  expect(dualBlocks[0]?.textContent).toContain('2026-11-25')
  expect(dualBlocks[1]?.textContent).toContain('Comparison SQL · Previous period')
  expect(dualBlocks[1]?.textContent).toContain('2026-10-26')

  clickIcon('Copy data')
  await flushMicrotasks()
  expect(copied).toEqual([
    [
      'day\trevenue\tRaw\tPrior bucket\tPrevious period\tDelta\tDelta %',
      `2026-12-01\t100\t95\t2026-11-01\t90\t10\t${10 / 90}`,
      `2026-12-02\t120\t130\t2026-11-02\t110\t10\t${10 / 110}`,
    ].join('\n'),
  ])
})

test('ExploreView switched to Table renders adapted Comparison and Rolling columns as primary table body (C8)', async () => {
  const exploreSpy = spyOn(client, 'explore').mockImplementation(async (_id, cut) => timeSeriesExplore(cut))
  cleanups.push(() => exploreSpy.mockRestore())

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  const container = mountTimeExplore(queryClient)
  await flushMicrotasks()

  clickButton(container, 'Previous period')
  await flushMicrotasks()
  clickButton(container, '7d rolling')
  await flushMicrotasks()
  clickButton(container, 'Table')
  await flushMicrotasks()

  expect(container.querySelector('[data-slot="explore-result"]')).toBeNull()
  const primaryGrid = container.querySelector('[data-widget="table"] [data-slot="data-grid"]')
  expect(primaryGrid).not.toBeNull()
  const headers = [...primaryGrid!.querySelectorAll('thead th')]
    .map((cell) => cell.textContent?.trim() ?? '')
    .filter((text) => text.length > 0 && text !== 'Row')
  expect(headers).toEqual(['Day', 'Revenue', 'Raw', 'Previous period', 'Δ', 'Δ %'])
})
