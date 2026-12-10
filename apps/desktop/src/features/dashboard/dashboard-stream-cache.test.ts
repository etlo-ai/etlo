import { UTC } from '@etlo/calendar'
import { QueryClient } from '@tanstack/react-query'
import { describe, expect, test } from 'bun:test'
import { noteDisplayedDashboard, streamDashboardIntoCache } from '~/features/dashboard/dashboard-stream'
import type { DashboardData, DashboardStreamFrame, WidgetData } from '~/lib/engine'

function widgetResult(id: string, value: number): WidgetData {
  return {
    id,
    result: { columns: [{ name: 'value', type: 'INTEGER', kind: 'number' }], rows: [{ value }] },
    error: null,
    cached: false,
    computedAt: '2026-11-30T09:00:00.000Z',
    durationMs: 5,
    dependencies: ['models.orders'],
    filters: ['region'],
    grain: null,
    grainColumn: null,
    grainFilter: null,
    comparison: null,
    breakdown: null,
    ignoresFilters: false,
  }
}

const SAMPLE_DASHBOARD: DashboardData['dashboard'] = {
  id: 'sales',
  title: 'Sales',
  filters: [],
  blocks: [
    { id: 'w1', title: 'W1', type: 'kpi', sql: 'select 1 as value' },
    { id: 'w2', title: 'W2', type: 'kpi', ignoresFilters: true, sql: 'select 2 as value' },
    { id: 'w3', title: 'W3', type: 'kpi', sql: 'select 3 as value' },
  ],
}

function metaFrame(
  overrides: Partial<Extract<DashboardStreamFrame, { type: 'meta' }>> = {},
): Extract<DashboardStreamFrame, { type: 'meta' }> {
  return {
    type: 'meta',
    dashboard: SAMPLE_DASHBOARD,
    filterProblems: {},
    filterCapabilities: {},
    sources: [],
    tables: ['models.orders'],
    blockedModels: [],
    head: 'abc',
    timezone: UTC,
    widgets: [],
    unchanged: [],
    cacheKeys: {},
    ...overrides,
  }
}

function countCacheCommits(queryClient: QueryClient) {
  let commits = 0
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.action.type === 'success') commits += 1
  })
  return { count: () => commits, unsubscribe }
}

async function seedInitialStream(queryClient: QueryClient) {
  await streamDashboardIntoCache({
    id: 'sales',
    filterState: {},
    queryClient,
    queryKey: ['dashboard', 'sales', {}],
    priority: [],
    hasDisplayedData: false,
    stream: async (_id, _filters, options) => {
      options.onFrame(
        metaFrame({
          widgets: [widgetResult('w1', 100), widgetResult('w2', 42), widgetResult('w3', 300)],
          cacheKeys: { w1: 'k1', w2: 'k2', w3: 'k3' },
        }),
      )
      options.onFrame({ type: 'done' })
    },
  })
}

describe('streamDashboardIntoCache meta-frame commit and known-key rules', () => {
  test('commits meta frame immediately when cached widgets or filterProblems arrive on a filter shift', async () => {
    const queryClient = new QueryClient()
    await seedInitialStream(queryClient)
    const tracker = countCacheCommits(queryClient)

    await streamDashboardIntoCache({
      id: 'sales',
      filterState: { region: 'APAC' },
      queryClient,
      queryKey: ['dashboard', 'sales', { region: 'APAC' }],
      priority: [],
      hasDisplayedData: true,
      stream: async (_id, _filters, options) => {
        options.onFrame(metaFrame({ filterProblems: { region: 'invalid' } }))
        expect(tracker.count()).toBe(1)
        options.onFrame({ type: 'done' })
      },
    })
    tracker.unsubscribe()
  })

  test('commits unchanged meta frame immediately on a cold revisit with only unchanged widgets, and defers it when previous data is displayed', async () => {
    const coldClient = new QueryClient()
    await seedInitialStream(coldClient)
    coldClient.removeQueries({ queryKey: ['dashboard', 'sales', {}], exact: true })
    const coldTracker = countCacheCommits(coldClient)
    await streamDashboardIntoCache({
      id: 'sales',
      filterState: { region: 'APAC' },
      queryClient: coldClient,
      queryKey: ['dashboard', 'sales', { region: 'APAC' }],
      priority: [],
      hasDisplayedData: false,
      stream: async (_id, _filters, options) => {
        options.onFrame(metaFrame({ unchanged: ['w2', 'w3'], cacheKeys: { w2: 'k2', w3: 'k3' } }))
        expect(coldTracker.count()).toBe(1)
        const frame0 = coldClient.getQueryData<DashboardData>(['dashboard', 'sales', { region: 'APAC' }])
        expect(frame0?.widgets.map((widget) => widget.id)).toEqual(['w2', 'w3'])
        options.onFrame({ type: 'widget', widget: widgetResult('w1', 150), cacheKey: 'k1_apac' })
        options.onFrame({ type: 'done' })
      },
    })
    coldTracker.unsubscribe()

    const mountedClient = new QueryClient()
    await seedInitialStream(mountedClient)
    const mountedTracker = countCacheCommits(mountedClient)
    await streamDashboardIntoCache({
      id: 'sales',
      filterState: { region: 'APAC' },
      queryClient: mountedClient,
      queryKey: ['dashboard', 'sales', { region: 'APAC' }],
      priority: [],
      hasDisplayedData: true,
      stream: async (_id, _filters, options) => {
        options.onFrame(metaFrame({ unchanged: ['w2', 'w3'], cacheKeys: { w2: 'k2', w3: 'k3' } }))
        expect(mountedTracker.count()).toBe(0)
        options.onFrame({ type: 'widget', widget: widgetResult('w1', 200), cacheKey: 'k1_apac' })
        options.onFrame({ type: 'done' })
      },
    })
    mountedTracker.unsubscribe()
  })

  test('caps known widget cache keys to the stream endpoint limit on dashboards with more than 200 widgets', async () => {
    const queryClient = new QueryClient()
    const blocks = Array.from({ length: 205 }, (_, i) => ({
      id: `w${i}`,
      title: `W${i}`,
      type: 'kpi' as const,
      sql: 'select 1 as value',
    }))
    const largeDashboard: DashboardData['dashboard'] = { ...SAMPLE_DASHBOARD, blocks }
    const widgets = blocks.map((b, i) => widgetResult(b.id, i))
    const cacheKeys = Object.fromEntries(blocks.map((b, i) => [b.id, `k${i}`]))

    await streamDashboardIntoCache({
      id: 'sales',
      filterState: {},
      queryClient,
      queryKey: ['dashboard', 'sales', {}],
      priority: [],
      hasDisplayedData: false,
      stream: async (_id, _filters, options) => {
        options.onFrame(metaFrame({ dashboard: largeDashboard, widgets, cacheKeys }))
        options.onFrame({ type: 'done' })
      },
    })

    let sentKnownCount = 0
    await streamDashboardIntoCache({
      id: 'sales',
      filterState: { region: 'APAC' },
      queryClient,
      queryKey: ['dashboard', 'sales', { region: 'APAC' }],
      priority: [],
      hasDisplayedData: false,
      stream: async (_id, _filters, options) => {
        sentKnownCount = Object.keys(options.known ?? {}).length
        options.onFrame(metaFrame({ dashboard: largeDashboard, widgets: [widgetResult('w0', 1)] }))
        options.onFrame({ type: 'done' })
      },
    })

    expect(sentKnownCount).toBe(200)
  })

  test('seeds pending widgets from the displayed cached snapshot after a cached reset instead of a stale prior stream', async () => {
    const queryClient = new QueryClient()
    await seedInitialStream(queryClient)
    const allSnapshot = queryClient.getQueryData<DashboardData>(['dashboard', 'sales', {}])!

    await streamDashboardIntoCache({
      id: 'sales',
      filterState: { region: 'Europe' },
      queryClient,
      queryKey: ['dashboard', 'sales', { region: 'Europe' }],
      priority: [],
      hasDisplayedData: true,
      stream: async (_id, _filters, options) => {
        options.onFrame(
          metaFrame({
            widgets: [widgetResult('w1', 50), widgetResult('w2', 42), widgetResult('w3', 60)],
            cacheKeys: { w1: 'k1_eu', w2: 'k2', w3: 'k3_eu' },
          }),
        )
        options.onFrame({ type: 'done' })
      },
    })

    noteDisplayedDashboard(queryClient, 'sales', allSnapshot, {})

    let pendingW1DuringAsia: unknown
    await streamDashboardIntoCache({
      id: 'sales',
      filterState: { region: 'Asia' },
      queryClient,
      queryKey: ['dashboard', 'sales', { region: 'Asia' }],
      priority: [],
      hasDisplayedData: true,
      scheduleFlush: (fn) => {
        fn()
        return () => {}
      },
      stream: async (_id, _filters, options) => {
        expect(options.known).toEqual({ w1: 'k1', w2: 'k2', w3: 'k3' })
        options.onFrame(metaFrame())
        options.onFrame({ type: 'widget', widget: widgetResult('w3', 999), cacheKey: 'k3_asia' })
        const partial = queryClient.getQueryData<DashboardData>(['dashboard', 'sales', { region: 'Asia' }])
        pendingW1DuringAsia = partial?.widgets.find((w) => w.id === 'w1')?.result?.rows[0]?.value
        options.onFrame({ type: 'widget', widget: widgetResult('w1', 888), cacheKey: 'k1_asia' })
        options.onFrame({ type: 'done' })
      },
    })
    expect(pendingW1DuringAsia).toBe(100)
  })
})
