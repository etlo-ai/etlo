import { parseDay, UTC, type Day } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, setSystemTime, spyOn, test } from 'bun:test'
import { act } from 'react'
import { client, type DashboardData, type ExploreCut, type ExploreData } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

const day = (value: string): Day => parseDay(value)!

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ExploreView } = await import('~/features/explore/explore-view')
const resultGridModule = await import('~/features/explore/result-grid')
const { PointMenu } = await import('~/features/explore/point-menu')
const { pointOffer } = await import('~/features/explore/point-actions')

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
  setSystemTime()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  resetUrl()
})

function stubElementSize() {
  const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 560 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 260 })
  cleanups.push(() => {
    if (originalWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalWidth)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
    if (originalHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalHeight)
    else Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  })
}

const PACE_DASHBOARD: DashboardData = {
  dashboard: {
    id: 'sales',
    title: 'Sales',
    currency: 'USD',
    filters: [
      { id: 'period', label: 'Period', type: 'date_range', default: 'this_month' },
      { id: 'grain', label: 'Grain', type: 'grain', default: 'day', follows: 'period' },
    ],
    blocks: [
      {
        id: 'trend',
        title: 'Daily revenue',
        type: 'line',
        x: 'day',
        y: 'revenue',
        format: 'currency',
        sql: 'select day, revenue from orders',
      },
    ],
  },
  widgets: [],
  filterProblems: {},
  filterCapabilities: {},
  sources: [],
  tables: ['models.orders'],
  blockedModels: [],
  head: 'abc',
  timezone: UTC,
}

function exploreResponse(cut: ExploreCut): ExploreData {
  const comparison = cut.comparison ?? null
  const calculation = cut.calculation ?? null
  const isPace = comparison === 'previous' && calculation?.kind === 'cumulative'
  const isRolling = calculation?.kind === 'rolling'
  return {
    widget: {
      id: 'trend',
      result: {
        columns: [
          { name: 'day', type: 'DATE', kind: 'date' },
          { name: 'revenue', type: 'DOUBLE', kind: 'number' },
        ],
        rows: isPace
          ? [
              { day: '2026-12-01', revenue: 100000 },
              { day: '2026-12-02', revenue: 326400 },
              { day: '2026-12-03', revenue: 350000 },
              { day: '2026-12-04', revenue: null },
            ]
          : [
              { day: '2026-12-01', revenue: 100000 },
              { day: '2026-12-02', revenue: 226400 },
              { day: '2026-12-03', revenue: 23600 },
            ],
      },
      error: null,
      cached: false,
      computedAt: '2026-12-03T09:00:00.000Z',
      durationMs: 4,
      dependencies: ['models.orders'],
      filters: ['period', 'grain'],
      grain: 'day',
      grainColumn: 'day',
      grainFilter: 'grain',
      comparison: null,
      breakdown: null,
      ignoresFilters: false,
    },
    breakdowns: [],
    breakdown: null,
    hasRows: true,
    rowsColumns: [],
    rowsLegs: [],
    narrowable: {
      x: { kind: 'bucket', column: 'created_at' },
      series: null,
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    },
    types: ['line', 'area', 'bar', 'table'],
    sql: 'select day, revenue from orders',
    comparisonSql: comparison ? 'select day, revenue from orders_prev' : null,
    narrowings: [],
    otherGrouped: false,
    filterProblems: {},
    filterCapabilities: {},
    timezone: UTC,
    periodFilterId: 'period',
    comparison,
    calculation,
    comparisonAvailability: { status: 'available' },
    calculationAvailability: {
      cumulative: { status: 'available' },
      rolling: { status: 'available', windows: [7, 28] },
    },
    comparisonData: isPace
      ? {
          kind: 'previous',
          period: { first: day('2026-11-01'), last: day('2026-11-03') },
          fullPeriod: { first: day('2026-11-01'), last: day('2026-11-04') },
          paceTarget: 480000,
          points: [
            {
              bucket: day('2026-12-01'),
              comparisonBucket: day('2026-11-01'),
              comparisonValue: 90000,
              delta: 10000,
              deltaPercent: 10000 / 90000,
              paceTail: false,
            },
            {
              bucket: day('2026-12-02'),
              comparisonBucket: day('2026-11-02'),
              comparisonValue: 280000,
              delta: 46400,
              deltaPercent: 46400 / 280000,
              paceTail: false,
            },
            {
              bucket: day('2026-12-03'),
              comparisonBucket: day('2026-11-03'),
              comparisonValue: 300000,
              delta: 50000,
              deltaPercent: 50000 / 300000,
              paceTail: false,
            },
            {
              bucket: day('2026-12-04'),
              comparisonBucket: day('2026-11-04'),
              comparisonValue: 480000,
              delta: null,
              deltaPercent: null,
              paceTail: true,
            },
          ],
        }
      : null,
    rawSeries: isRolling
      ? [
          { bucket: day('2026-12-01'), value: 95000 },
          { bucket: day('2026-12-02'), value: 240000 },
          { bucket: day('2026-12-03'), value: 22000 },
        ]
      : null,
  }
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

function mountExplore(initialUrl: string) {
  const happy = (window as unknown as { happyDOM?: { setURL: (url: string) => void } }).happyDOM
  if (happy) happy.setURL(initialUrl)
  else window.history.replaceState(null, '', initialUrl)

  notifyManager.setScheduler((callback) => callback())
  cleanups.push(() => notifyManager.setScheduler((callback) => setTimeout(callback, 0)))

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.me, {
    subject: { id: 'u1', name: 'Tester' },
    role: 'viewer',
    workspace: { id: 'ws', name: 'Demo' },
  })
  queryClient.setQueryData(queryKeys.dashboard.data('sales', {}), PACE_DASHBOARD)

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

test('hovering ResultTable rows scrubs SeriesStats live, cross-highlights the chart, and snaps back on mouse leave', async () => {
  setSystemTime(new Date('2026-12-03T12:00:00Z'))
  stubElementSize()
  const exploreSpy = spyOn(client, 'explore').mockImplementation(async (_id, cut) => exploreResponse(cut))
  cleanups.push(() => exploreSpy.mockRestore())

  const container = mountExplore(
    'http://localhost/?dashboard=sales&widget=trend&explore.compare=previous&explore.calc=cum',
  )
  await flushMicrotasks()

  const stats = () => container.querySelector('[data-slot="series-stats"]')
  expect(stats()?.querySelector('[data-slot="series-stats-bucket"]')?.textContent).toBe('Dec 2')
  expect(stats()?.querySelector('[data-slot="series-stats-cue"]')?.textContent).toBe(
    'Cumulative · vs Previous period',
  )
  expect(stats()?.querySelector('[data-slot="series-stats-pace"]')?.textContent).toBe(
    '68% of prior period finish ($480K)',
  )
  expect(stats()?.querySelector('[data-slot="series-stats-value"]')?.textContent).toBe('$326,400')
  expect(stats()?.querySelector('[data-slot="kpi-change"]')?.textContent).toBe('+16.6%')
  expect(stats()?.querySelector('[data-slot="series-stats-comparison"]')?.textContent).toContain(
    'vs $280,000 · Nov 2',
  )

  const headers = [...container.querySelectorAll('[data-slot="data-grid"] thead th')]
    .map((th) => th.textContent?.trim())
    .filter((text): text is string => Boolean(text) && text !== 'Row')
  expect(headers).toEqual(['Day', 'Revenue', 'Previous period', 'Δ', 'Δ %'])

  const notes = [...container.querySelectorAll('[data-slot="cell-note"]')].map((el) => el.textContent)
  expect(notes).toEqual(['Nov 1', 'Nov 2', 'Nov 3', 'Nov 4'])

  const rows = container.querySelectorAll('[data-slot="data-grid"] tbody tr')
  expect(rows).toHaveLength(4)
  expect(container.querySelector('[data-slot="chart-highlight-guide"]')).toBeNull()

  act(() => {
    rows[0]?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })

  expect(stats()?.querySelector('[data-slot="series-stats-bucket"]')?.textContent).toBe('Dec 1')
  expect(stats()?.querySelector('[data-slot="series-stats-value"]')?.textContent).toBe('$100,000')
  expect(stats()?.querySelector('[data-slot="series-stats-comparison"]')?.textContent).toContain(
    'vs $90,000 · Nov 1',
  )
  expect(stats()?.querySelector('[data-slot="series-stats-pace"]')?.textContent).toBe(
    '21% of prior period finish ($480K)',
  )
  expect(rows[0]?.getAttribute('data-highlighted')).toBe('true')
  expect(container.querySelector('[data-slot="chart-highlight-guide"]')).not.toBeNull()
  expect(container.querySelector('[data-slot="chart-highlight-dot"]')).not.toBeNull()
  expect(container.querySelector('[data-slot="chart-highlight-comparison-dot"]')).not.toBeNull()

  const tbody = container.querySelector('[data-slot="data-grid"] tbody')
  act(() => {
    tbody?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
  })

  expect(stats()?.querySelector('[data-slot="series-stats-bucket"]')?.textContent).toBe('Dec 2')
  expect(stats()?.querySelector('[data-slot="series-stats-value"]')?.textContent).toBe('$326,400')
  expect(stats()?.querySelector('[data-slot="series-stats-pace"]')?.textContent).toBe(
    '68% of prior period finish ($480K)',
  )
  expect(container.querySelector('[data-slot="chart-highlight-guide"]')).toBeNull()
})

test('ResultTable shows muted Raw column beside smoothed column under Rolling average', async () => {
  setSystemTime(new Date('2026-12-03T12:00:00Z'))
  stubElementSize()
  const exploreSpy = spyOn(client, 'explore').mockImplementation(async (_id, cut) => exploreResponse(cut))
  cleanups.push(() => exploreSpy.mockRestore())

  const container = mountExplore('http://localhost/?dashboard=sales&widget=trend&explore.calc=roll:7')
  await flushMicrotasks()

  expect(container.querySelector('[data-slot="series-stats-cue"]')?.textContent).toBe('7d rolling')
  const headers = [...container.querySelectorAll('[data-slot="data-grid"] thead th')]
    .map((th) => th.textContent?.trim())
    .filter((text): text is string => Boolean(text) && text !== 'Row')
  expect(headers).toEqual(['Day', 'Revenue', 'Raw'])

  const firstRowCells = [...container.querySelectorAll('[data-slot="data-grid"] tbody tr:first-child td')]
  expect(firstRowCells[1]?.textContent).toBe('Dec 1')
  expect(firstRowCells[2]?.textContent).toBe('$100,000')
  expect(firstRowCells[3]?.textContent).toBe('$95,000')
  expect(firstRowCells[3]?.className).toContain('text-muted-foreground')
})

test('hovering the chart scrubs SeriesStats and highlights the corresponding ResultTable row', async () => {
  setSystemTime(new Date('2026-12-03T12:00:00Z'))
  stubElementSize()
  const exploreSpy = spyOn(client, 'explore').mockImplementation(async (_id, cut) => exploreResponse(cut))
  cleanups.push(() => exploreSpy.mockRestore())

  const container = mountExplore(
    'http://localhost/?dashboard=sales&widget=trend&explore.compare=previous&explore.calc=cum',
  )
  await flushMicrotasks()

  const gridSpy = spyOn(resultGridModule, 'resultGrid')
  cleanups.push(() => gridSpy.mockRestore())

  const wrapper = container.querySelector<HTMLElement>('[data-slot="chart-surface"]')
  expect(wrapper).not.toBeNull()
  if (wrapper) {
    wrapper.getBoundingClientRect = () => new DOMRect(0, 0, 560, 260)
    await act(async () => {
      wrapper.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 60, clientY: 120 }))
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })
  }

  const rows = container.querySelectorAll('[data-slot="data-grid"] tbody tr')
  expect(rows[0]?.getAttribute('data-highlighted')).toBe('true')
  expect(container.querySelector('[data-slot="series-stats-bucket"]')?.textContent).toBe('Dec 1')
  expect(gridSpy).toHaveBeenCalledTimes(0)

  if (wrapper) {
    await act(async () => {
      wrapper.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })
  }
  expect(rows[0]?.getAttribute('data-highlighted')).toBeNull()
  expect(container.querySelector('[data-slot="series-stats-bucket"]')?.textContent).toBe('Dec 2')
  expect(gridSpy).toHaveBeenCalledTimes(0)
})

test('PointMenu labels Rows in <bucket> for transformed current buckets and omits Rows behind on pace-tail buckets', async () => {
  const widget = PACE_DASHBOARD.dashboard.blocks[0]
  expect(widget?.type).toBe('line')
  if (!widget || widget.type !== 'line') return
  const response = exploreResponse({
    widgetId: 'trend',
    filters: { period: 'this_month', grain: 'day' },
    comparison: 'previous',
    calculation: { kind: 'cumulative' },
  })

  const baseContext = {
    widget,
    rowsBehind: true,
    comparisonRows: false,
    seriesColumn: undefined,
    series: [],
    narrowable: response.narrowable,
    otherGrouped: false,
    resolvedX: 'day',
    breakdown: null,
    filters: PACE_DASHBOARD.dashboard.filters ?? [],
    read: ['period', 'grain'],
    options: undefined,
    grain: 'day' as const,
    grainFilter: 'grain',
    calculation: response.calculation,
    comparisonData: response.comparisonData,
  }

  const renderMenu = async (bucketDay: string) => {
    const pick = { x: { column: 'day', value: bucketDay }, anchor: { x: 10, y: 10 } }
    const offer = pointOffer(pick, baseContext)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        <PointMenu
          open
          pick={pick}
          title={bucketDay}
          offer={offer}
          onRowsBehind={() => {}}
          onDrill={() => {}}
          onOnly={() => {}}
          onAskWhy={() => {}}
          onCopyValue={() => {}}
          onCopyData={() => {}}
          onViewSql={() => {}}
          onClose={() => {}}
          onClosed={() => {}}
        />,
      )
    })
    await flushMicrotasks()
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })
    return document.body.textContent ?? ''
  }

  const currentMenu = await renderMenu('2026-12-02')
  expect(currentMenu).toContain('Rows in Dec 2')
  expect(currentMenu).toContain('Ask why')

  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  await flushMicrotasks()

  const tailMenu = await renderMenu('2026-12-04')
  expect(tailMenu).not.toContain('Rows in Dec 4')
  expect(tailMenu).not.toContain('Rows behind')
  expect(tailMenu).toContain('Ask why')
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  await flushMicrotasks()
})
