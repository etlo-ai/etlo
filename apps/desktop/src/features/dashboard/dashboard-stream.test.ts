import { UTC } from '@etlo/calendar'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, test } from 'bun:test'
import {
  noteDisplayedDashboard,
  snapshotFilterState,
  streamDashboardIntoCache,
  visibleBlockIds,
} from '~/features/dashboard/dashboard-stream'
import type { DashboardData, DashboardStreamFrame, WidgetData } from '~/lib/engine'

function widgetResult(id: string, value: number, overrides: Partial<WidgetData> = {}): WidgetData {
  return {
    id,
    result: {
      columns: [{ name: 'value', type: 'INTEGER', kind: 'number' }],
      rows: [{ value }],
    },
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
    ...overrides,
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

describe('visibleBlockIds', () => {
  test('returns visible data-block-id elements ordered top-to-bottom then left-to-right', () => {
    const specs = [
      { id: 'above', top: -200, bottom: -20, left: 0, width: 300, height: 180 },
      { id: 'right', top: 40, bottom: 200, left: 500, width: 300, height: 160 },
      { id: 'left', top: 40, bottom: 200, left: 0, width: 300, height: 160 },
      { id: 'zero', top: 0, bottom: 0, left: 0, width: 0, height: 0 },
      { id: 'below', top: 900, bottom: 1100, left: 0, width: 300, height: 200 },
      { id: 'bottom_visible', top: 500, bottom: 700, left: 10, width: 300, height: 200 },
    ]
    const fakeNodes = specs.map((spec) => ({
      getAttribute: (name: string) => (name === 'data-block-id' ? spec.id : null),
      getBoundingClientRect: () =>
        ({
          top: spec.top,
          bottom: spec.bottom,
          left: spec.left,
          right: spec.left + spec.width,
          width: spec.width,
          height: spec.height,
          x: spec.left,
          y: spec.top,
          toJSON: () => ({}),
        }) as DOMRect,
    }))
    const root = {
      querySelectorAll: () => fakeNodes,
    } as unknown as ParentNode

    expect(visibleBlockIds(root, 800)).toEqual(['left', 'right', 'bottom_visible'])
  })
})

async function seedStream(
  queryClient: QueryClient,
  id: string,
  widgets: WidgetData[],
  cacheKeys: Record<string, string>,
  dashboard: DashboardData['dashboard'] = SAMPLE_DASHBOARD,
) {
  await streamDashboardIntoCache({
    id,
    filterState: {},
    queryClient,
    queryKey: ['dashboard', id, {}],
    priority: [],
    hasDisplayedData: false,
    stream: async (_id, _filters, options) => {
      options.onFrame(metaFrame({ dashboard, widgets, cacheKeys }))
      options.onFrame({ type: 'done' })
    },
  })
}

async function captureKnown(queryClient: QueryClient, id: string, filterState: Record<string, string> = {}) {
  let receivedKnown: Readonly<Record<string, string>> | undefined
  await streamDashboardIntoCache({
    id,
    filterState,
    queryClient,
    queryKey: ['dashboard', id, filterState],
    priority: [],
    hasDisplayedData: false,
    stream: async (_id, _filters, options) => {
      receivedKnown = options.known
      options.onFrame(metaFrame({ dashboard: { ...SAMPLE_DASHBOARD, id } }))
      options.onFrame({ type: 'done' })
    },
  })
  return receivedKnown
}

describe('streamDashboardIntoCache', () => {
  test('preserves exact references for unchanged widgets and coalesces rapid widget frames per flush', async () => {
    const queryClient = new QueryClient()
    const existingW1 = widgetResult('w1', 100)
    const existingW2 = widgetResult('w2', 42, { filters: [], ignoresFilters: true })
    const existingW3 = widgetResult('w3', 300)
    await seedStream(queryClient, 'sales', [existingW1, existingW2, existingW3], {
      w1: 'k1_old',
      w2: 'k2_const',
      w3: 'k3_old',
    })

    const queryKey = ['dashboard', 'sales', { region: 'EMEA' }]
    const commits: DashboardData[] = []
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'success') {
        const snapshot = queryClient.getQueryData<DashboardData>(queryKey)
        if (snapshot) commits.push(snapshot)
      }
    })

    const queuedFlushes: (() => void)[] = []
    let receivedKnown: Readonly<Record<string, string>> | undefined
    let receivedPriority: readonly string[] | undefined

    const final = await streamDashboardIntoCache({
      id: 'sales',
      filterState: { region: 'EMEA' },
      queryClient,
      queryKey,
      priority: ['w1'],
      hasDisplayedData: true,
      scheduleFlush: (flush) => {
        queuedFlushes.push(flush)
        return () => {
          const index = queuedFlushes.indexOf(flush)
          if (index >= 0) queuedFlushes.splice(index, 1)
        }
      },
      stream: async (_id, _filters, options) => {
        receivedKnown = options.known
        receivedPriority = options.priority
        options.onFrame(metaFrame({ unchanged: ['w2'], cacheKeys: { w2: 'k2_const' } }))
        expect(queuedFlushes).toHaveLength(0)
        expect(commits).toHaveLength(0)
        options.onFrame({ type: 'widget', widget: widgetResult('w1', 250), cacheKey: 'k1_emea' })
        options.onFrame({ type: 'widget', widget: widgetResult('w3', 900), cacheKey: 'k3_emea' })
        expect(queuedFlushes).toHaveLength(1)
        queuedFlushes.shift()!()
        options.onFrame({ type: 'done' })
      },
    })

    unsubscribe()
    expect(receivedKnown).toEqual({ w1: 'k1_old', w2: 'k2_const', w3: 'k3_old' })
    expect(receivedPriority).toEqual(['w1'])
    expect(commits).toHaveLength(1)
    expect(final.widgets.find((w) => w.id === 'w2')).toBe(existingW2)
    expect(final.widgets.find((w) => w.id === 'w1')?.result?.rows).toEqual([{ value: 250 }])
    expect(final.widgets.find((w) => w.id === 'w3')?.result?.rows).toEqual([{ value: 900 }])
    expect(await captureKnown(queryClient, 'sales', { region: 'APAC' })).toEqual({
      w1: 'k1_emea',
      w2: 'k2_const',
      w3: 'k3_emea',
    })
  })

  test('removes incomplete partial cache entry and preserves old cache keys for unfinished widgets on abort', async () => {
    const queryClient = new QueryClient()
    await seedStream(
      queryClient,
      'sales',
      [widgetResult('w1', 100), widgetResult('w2', 42), widgetResult('w3', 300)],
      { w1: 'k1_us', w2: 'k2_const', w3: 'k3_us' },
    )
    const queryKey = ['dashboard', 'sales', { region: 'EMEA' }]
    const controller = new AbortController()

    await expect(
      streamDashboardIntoCache({
        id: 'sales',
        filterState: { region: 'EMEA' },
        queryClient,
        queryKey,
        priority: ['w1'],
        hasDisplayedData: true,
        signal: controller.signal,
        scheduleFlush: (flush) => {
          flush()
          return () => {}
        },
        stream: async (_id, _filters, options) => {
          options.onFrame(metaFrame({ unchanged: ['w2'], cacheKeys: { w2: 'k2_const' } }))
          options.onFrame({ type: 'widget', widget: widgetResult('w1', 250), cacheKey: 'k1_emea' })
          controller.abort()
          throw new DOMException('Aborted', 'AbortError')
        },
      }),
    ).rejects.toThrow()

    expect(queryClient.getQueryData(queryKey)).toBeUndefined()
    expect(await captureKnown(queryClient, 'sales', { region: 'APAC' })).toEqual({
      w1: 'k1_emea',
      w2: 'k2_const',
      w3: 'k3_us',
    })
  })

  test('isolates stream cache keys across QueryClient instances and dashboard ids', async () => {
    const clientA = new QueryClient()
    const clientB = new QueryClient()

    await seedStream(clientA, 'sales', [widgetResult('w1', 100), widgetResult('w2', 42)], {
      w1: 'k1_sales',
      w2: 'k2_sales',
    })

    expect(await captureKnown(clientB, 'sales', { region: 'EMEA' })).toEqual({})
    expect(await captureKnown(clientA, 'ops', { region: 'EMEA' })).toEqual({})
    expect(await captureKnown(clientA, 'sales', { region: 'EMEA' })).toEqual({
      w1: 'k1_sales',
      w2: 'k2_sales',
    })
  })

  test('rejects on stream error frame', async () => {
    const queryClient = new QueryClient()
    await expect(
      streamDashboardIntoCache({
        id: 'sales',
        filterState: {},
        queryClient,
        queryKey: ['dashboard', 'sales', {}],
        priority: [],
        hasDisplayedData: false,
        stream: async (_id, _filters, options) => {
          options.onFrame(metaFrame())
          options.onFrame({ type: 'error', error: 'stream failed' })
        },
      }),
    ).rejects.toThrow('stream failed')
  })

  test('rejects and removes partial cache when the stream ends on EOF before a done frame', async () => {
    const queryClient = new QueryClient()
    await seedStream(
      queryClient,
      'sales',
      [widgetResult('w1', 100), widgetResult('w2', 42), widgetResult('w3', 300)],
      { w1: 'k1_us', w2: 'k2_const', w3: 'k3_us' },
    )
    const queryKey = ['dashboard', 'sales', { region: 'EMEA' }]

    await expect(
      streamDashboardIntoCache({
        id: 'sales',
        filterState: { region: 'EMEA' },
        queryClient,
        queryKey,
        priority: ['w1'],
        hasDisplayedData: true,
        scheduleFlush: (flush) => {
          flush()
          return () => {}
        },
        stream: async (_id, _filters, options) => {
          options.onFrame(metaFrame({ unchanged: ['w2'], cacheKeys: { w2: 'k2_const' } }))
          options.onFrame({ type: 'widget', widget: widgetResult('w1', 250), cacheKey: 'k1_emea' })
        },
      }),
    ).rejects.toThrow('Dashboard stream ended before completing. Reload the dashboard to try again.')

    expect(queryClient.getQueryData(queryKey)).toBeUndefined()
  })

  test('settles an active observer in error with cleared data when a prefetched stream closes cleanly before done', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const queryKey = ['dashboard', 'sales', {}] as const
    const finishStream = Promise.withResolvers<void>()

    const fetchPromise = queryClient.prefetchQuery({
      queryKey,
      queryFn: ({ signal }) =>
        streamDashboardIntoCache({
          id: 'sales',
          filterState: {},
          queryClient,
          queryKey,
          priority: [],
          hasDisplayedData: false,
          signal,
          stream: async (_id, _filters, options) => {
            options.onFrame(metaFrame({ widgets: [widgetResult('w1', 100)] }))
            await finishStream.promise
          },
        }),
    })

    const observer = new QueryObserver<DashboardData>(queryClient, { queryKey, retry: false })
    const unsubscribe = observer.subscribe(() => {})
    try {
      expect(observer.getCurrentResult().status).toBe('success')
      expect(observer.getCurrentResult().data?.widgets).toHaveLength(1)

      finishStream.resolve()
      await fetchPromise

      const settled = observer.getCurrentResult()
      expect(settled.status).toBe('error')
      expect(settled.fetchStatus).toBe('idle')
      expect(settled.data).toBeUndefined()
      expect(settled.error?.message).toContain('Dashboard stream ended before completing')
    } finally {
      unsubscribe()
    }
  })

  test('clears abandoned partial data on cancellation so a failing replacement surfaces the error', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const queryKey = ['dashboard', 'sales', {}] as const
    let attempt = 0
    const firstMetaCommitted = Promise.withResolvers<void>()
    const firstAborted = Promise.withResolvers<void>()
    const replacementSettled = Promise.withResolvers<void>()

    const observer = new QueryObserver<DashboardData>(queryClient, {
      queryKey,
      retry: false,
      staleTime: Number.POSITIVE_INFINITY,
      structuralSharing: false,
      queryFn: ({ signal }) => {
        attempt += 1
        const current = attempt
        return streamDashboardIntoCache({
          id: 'sales',
          filterState: {},
          queryClient,
          queryKey,
          priority: [],
          hasDisplayedData: false,
          signal,
          stream: async (_id, _filters, options) => {
            if (current === 1) {
              options.onFrame(metaFrame({ widgets: [widgetResult('w1', 100)] }))
              firstMetaCommitted.resolve()
              await new Promise<void>((_resolve, reject) => {
                options.signal?.addEventListener('abort', () => {
                  firstAborted.resolve()
                  reject(new Error('Aborted'))
                })
              })
              return
            }
            throw new Error('replacement failed before metadata')
          },
        })
      },
    })
    const unsubscribe = observer.subscribe((result) => {
      if (attempt === 2 && result.status === 'error' && result.fetchStatus === 'idle') {
        replacementSettled.resolve()
      }
    })
    try {
      await firstMetaCommitted.promise
      expect(observer.getCurrentResult().data?.widgets).toHaveLength(1)

      void queryClient.invalidateQueries({ queryKey, exact: true })
      await firstAborted.promise
      await replacementSettled.promise

      const settled = observer.getCurrentResult()
      expect(attempt).toBe(2)
      expect(settled.status).toBe('error')
      expect(settled.fetchStatus).toBe('idle')
      expect(settled.data).toBeUndefined()
      expect(settled.error?.message).toContain('replacement failed before metadata')
    } finally {
      unsubscribe()
    }
  })

  test('restores prior cached data and settles error without looping when a cached refresh ends before done', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const queryKey = ['dashboard', 'sales', {}] as const
    const prior: DashboardData = {
      dashboard: SAMPLE_DASHBOARD,
      widgets: [widgetResult('w1', 100), widgetResult('w2', 42), widgetResult('w3', 300)],
      filterProblems: {},
      filterCapabilities: {},
      sources: [],
      tables: ['models.orders'],
      blockedModels: [],
      head: 'abc',
      timezone: UTC,
    }
    queryClient.setQueryData(queryKey, prior)
    let attempts = 0

    const observer = new QueryObserver<DashboardData>(queryClient, {
      queryKey,
      retry: false,
      staleTime: Number.POSITIVE_INFINITY,
      structuralSharing: false,
      queryFn: ({ signal }) => {
        attempts += 1
        return streamDashboardIntoCache({
          id: 'sales',
          filterState: {},
          queryClient,
          queryKey,
          priority: [],
          hasDisplayedData: true,
          signal,
          stream: async (_id, _filters, options) => {
            options.onFrame(metaFrame({ widgets: [widgetResult('w1', 999)] }))
          },
        })
      },
    })
    const unsubscribe = observer.subscribe(() => {})
    try {
      await observer.refetch()
      await Promise.resolve()

      const settled = observer.getCurrentResult()
      expect(attempts).toBe(1)
      expect(settled.status).toBe('error')
      expect(settled.fetchStatus).toBe('idle')
      expect(settled.data).toBe(prior)
      expect(settled.error?.message).toContain('Dashboard stream ended before completing')
    } finally {
      unsubscribe()
    }
  })

  test('records the filterState that produced each streamed or noted snapshot', async () => {
    const queryClient = new QueryClient()
    const filterState = { period: 'last_7_days' }
    const streamed = await streamDashboardIntoCache({
      id: 'sales',
      filterState,
      queryClient,
      queryKey: ['dashboard', 'sales', filterState],
      priority: [],
      hasDisplayedData: false,
      stream: async (_id, _filters, options) => {
        options.onFrame(metaFrame({ widgets: [widgetResult('w1', 100)] }))
        options.onFrame({ type: 'done' })
      },
    })
    expect(snapshotFilterState(streamed)).toEqual(filterState)

    const seeded: DashboardData = { ...streamed, widgets: [widgetResult('w1', 200)] }
    expect(snapshotFilterState(seeded)).toBeUndefined()
    noteDisplayedDashboard(queryClient, 'sales', seeded, { period: 'all_time' })
    expect(snapshotFilterState(seeded)).toEqual({ period: 'all_time' })
  })
})
