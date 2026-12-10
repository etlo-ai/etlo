import { UTC } from '@etlo/calendar'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import {
  client,
  type DashboardData,
  type DashboardFilter,
  type DashboardStreamFrame,
  type SourceOverview,
  type WidgetData,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import {
  dashboardReadyInCache,
  filterOptionsQuery,
  mergeLiveSources,
  prefetchDashboard,
} from './dashboard-data'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function sourceStub(id: string, syncedAt: string): SourceOverview {
  return { id, syncedAt } as SourceOverview
}

test('mergeLiveSources replaces each dashboard source with its fresher overview entry and keeps the rest', () => {
  const stale = [sourceStub('demo', '2026-11-29T10:00:00Z'), sourceStub('other', '2026-11-29T09:00:00Z')]
  const fresh = [sourceStub('demo', '2026-11-29T12:00:00Z'), sourceStub('unrelated', '2026-11-29T12:00:00Z')]

  expect(mergeLiveSources(stale as DashboardData['sources'], fresh)).toEqual([
    sourceStub('demo', '2026-11-29T12:00:00Z'),
    sourceStub('other', '2026-11-29T09:00:00Z'),
  ])
})

test('mergeLiveSources returns dashboard sources untouched when empty or overview is missing', () => {
  const empty: DashboardData['sources'] = []
  expect(mergeLiveSources(empty, [sourceStub('demo', '2026-11-29T12:00:00Z')])).toBe(empty)
  expect(mergeLiveSources(undefined, [sourceStub('demo', '2026-11-29T12:00:00Z')])).toBeUndefined()
  const loaded = [sourceStub('demo', '2026-11-29T10:00:00Z')]
  expect(mergeLiveSources(loaded, undefined)).toBe(loaded)
})

test('filterOptionsQuery runs in parallel before filters load and only for SQL select filters once known', () => {
  const staticSelect: DashboardFilter = {
    id: 'medium',
    label: 'Medium',
    type: 'select',
    options: [{ value: 'paper', label: 'Paper' }],
  }
  const sqlSelect: DashboardFilter = {
    id: 'finish',
    label: 'Price finish',
    type: 'select',
    options: "select 'nonfoil' as value, 'Nonfoil' as label",
  }

  expect(filterOptionsQuery('catalog', 'loading').enabled).toBe(true)
  expect(filterOptionsQuery('catalog', []).enabled).toBe(false)
  expect(filterOptionsQuery('catalog', [staticSelect]).enabled).toBe(false)
  expect(filterOptionsQuery('catalog', [staticSelect, sqlSelect]).enabled).toBe(true)

  const populated = { finish: { options: [{ value: 'nonfoil', label: 'Nonfoil' }], error: null } }
  expect(filterOptionsQuery('catalog', [staticSelect]).select?.({})).toBeUndefined()
  expect(filterOptionsQuery('catalog', [staticSelect]).select?.(populated)).toBeUndefined()
  expect(filterOptionsQuery('catalog', [staticSelect, sqlSelect]).select?.({})).toBeUndefined()
  expect(filterOptionsQuery('catalog', [staticSelect, sqlSelect]).select?.(populated)).toBe(populated)
})

test('dashboardReadyInCache waits for filter options only when an active SQL select filter needs labels', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const sqlFilter: DashboardFilter = {
    id: 'finish',
    label: 'Price finish',
    type: 'select',
    default: 'nonfoil',
    options: "select 'nonfoil' as value, 'Nonfoil' as label",
  }

  expect(dashboardReadyInCache(queryClient, 'catalog', {})).toBe(false)

  queryClient.setQueryData(queryKeys.dashboard.data('catalog', {}), {
    dashboard: { id: 'catalog', title: 'Catalog', filters: [sqlFilter], blocks: [] },
  } as unknown as DashboardData)
  expect(dashboardReadyInCache(queryClient, 'catalog', {})).toBe(false)

  queryClient.setQueryData(queryKeys.dashboard.filterOptions('catalog'), {
    finish: { options: [{ value: 'nonfoil', label: 'Nonfoil' }], error: null },
  })
  expect(dashboardReadyInCache(queryClient, 'catalog', {})).toBe(true)

  queryClient.setQueryData(queryKeys.dashboard.data('plain', {}), {
    dashboard: { id: 'plain', title: 'Plain', filters: [], blocks: [] },
  } as unknown as DashboardData)
  expect(dashboardReadyInCache(queryClient, 'plain', {})).toBe(true)

  await queryClient
    .fetchQuery({
      queryKey: queryKeys.dashboard.data('broken', {}),
      queryFn: () => Promise.reject(new Error('boom')),
    })
    .catch(() => {})
  expect(dashboardReadyInCache(queryClient, 'broken', {})).toBe(true)
})

function widgetResult(id: string, value: number): WidgetData {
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

function sampleMetaFrame(widgets: WidgetData[] = []): Extract<DashboardStreamFrame, { type: 'meta' }> {
  return {
    type: 'meta',
    dashboard: {
      id: 'sales',
      title: 'Sales',
      filters: [],
      blocks: [
        { id: 'w1', title: 'W1', type: 'kpi', sql: 'select 1 as value' },
        { id: 'w2', title: 'W2', type: 'kpi', sql: 'select 2 as value' },
      ],
    },
    filterProblems: {},
    filterCapabilities: {},
    sources: [],
    tables: ['models.orders'],
    blockedModels: [],
    head: 'abc',
    timezone: UTC,
    widgets,
    unchanged: [],
    cacheKeys: {},
  }
}

test('prefetchDashboard streams and marks dashboardReadyInCache true as soon as Frame 0 meta arrives', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  cleanups.push(() => queryClient.clear())

  let releaseColdWidgets!: () => void
  const coldWidgetsGate = new Promise<void>((resolve) => {
    releaseColdWidgets = resolve
  })
  let metaEmitted!: () => void
  const metaGate = new Promise<void>((resolve) => {
    metaEmitted = resolve
  })

  const dashboardSpy = spyOn(client, 'dashboard')
  const filterOptionsSpy = spyOn(client, 'filterOptions').mockResolvedValue({})
  const streamSpy = spyOn(client, 'streamDashboard').mockImplementation(async (_id, _filters, options) => {
    expect(options.priority).toEqual([])
    expect(options.known).toEqual({})
    options.onFrame(sampleMetaFrame([widgetResult('w1', 100)]))
    metaEmitted()
    await coldWidgetsGate
    options.onFrame({ type: 'widget', widget: widgetResult('w2', 200), cacheKey: 'k2' })
    options.onFrame({ type: 'done' })
  })
  cleanups.push(() => {
    dashboardSpy.mockRestore()
    filterOptionsSpy.mockRestore()
    streamSpy.mockRestore()
  })

  prefetchDashboard(queryClient, 'sales', {})
  await metaGate

  expect(dashboardSpy).toHaveBeenCalledTimes(0)
  expect(streamSpy).toHaveBeenCalledTimes(1)
  expect(dashboardReadyInCache(queryClient, 'sales', {})).toBe(true)
  const partial = queryClient.getQueryData<DashboardData>(queryKeys.dashboard.data('sales', {}))
  expect(partial?.widgets.map((widget) => widget.id)).toEqual(['w1'])

  releaseColdWidgets()
  await queryClient.getQueryCache().find({ queryKey: queryKeys.dashboard.data('sales', {}) })?.promise
  expect(streamSpy).toHaveBeenCalledTimes(1)
  const complete = queryClient.getQueryData<DashboardData>(queryKeys.dashboard.data('sales', {}))
  expect(complete?.widgets.map((widget) => widget.id)).toEqual(['w1', 'w2'])
})

test('prefetchDashboard removes partial cache when an in-flight stream prefetch is aborted before done', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  cleanups.push(() => queryClient.clear())

  let metaEmitted!: () => void
  const metaGate = new Promise<void>((resolve) => {
    metaEmitted = resolve
  })
  let streamFinished!: () => void
  const doneGate = new Promise<void>((resolve) => {
    streamFinished = resolve
  })

  const filterOptionsSpy = spyOn(client, 'filterOptions').mockResolvedValue({})
  const streamSpy = spyOn(client, 'streamDashboard').mockImplementation(async (_id, _filters, options) => {
    try {
      options.onFrame(sampleMetaFrame([widgetResult('w1', 100)]))
      metaEmitted()
      await new Promise<void>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })
    } finally {
      streamFinished()
    }
  })
  cleanups.push(() => {
    filterOptionsSpy.mockRestore()
    streamSpy.mockRestore()
  })

  prefetchDashboard(queryClient, 'sales', {})
  await metaGate
  expect(dashboardReadyInCache(queryClient, 'sales', {})).toBe(true)

  await queryClient.cancelQueries({ queryKey: queryKeys.dashboard.data('sales', {}), exact: true })
  await doneGate
  await Promise.resolve()

  expect(queryClient.getQueryData(queryKeys.dashboard.data('sales', {}))).toBeUndefined()
  expect(dashboardReadyInCache(queryClient, 'sales', {})).toBe(false)
})

test('prefetchDashboard retains known cache keys per QueryClient without leaking across QueryClients', async () => {
  const clientA = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const clientB = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  cleanups.push(() => {
    clientA.clear()
    clientB.clear()
  })

  const receivedKnown: Record<string, string>[] = []
  const filterOptionsSpy = spyOn(client, 'filterOptions').mockResolvedValue({})
  const streamSpy = spyOn(client, 'streamDashboard').mockImplementation(async (_id, _filters, options) => {
    receivedKnown.push({ ...options.known })
    options.onFrame({
      ...sampleMetaFrame([widgetResult('w1', 100)]),
      cacheKeys: { w1: 'k1_0' },
    })
    options.onFrame({ type: 'widget', widget: widgetResult('w2', 200), cacheKey: 'k2_0' })
    options.onFrame({ type: 'done' })
  })
  cleanups.push(() => {
    filterOptionsSpy.mockRestore()
    streamSpy.mockRestore()
  })

  prefetchDashboard(clientA, 'sales', {})
  await clientA.getQueryCache().find({ queryKey: queryKeys.dashboard.data('sales', {}) })?.promise

  prefetchDashboard(clientA, 'sales', { region: 'EMEA' })
  await clientA.getQueryCache().find({ queryKey: queryKeys.dashboard.data('sales', { region: 'EMEA' }) })
    ?.promise

  prefetchDashboard(clientB, 'sales', {})
  await clientB.getQueryCache().find({ queryKey: queryKeys.dashboard.data('sales', {}) })?.promise

  expect(receivedKnown).toEqual([{}, { w1: 'k1_0', w2: 'k2_0' }, {}])
})

test('filterOptionsQuery forwards URL filters on loading, scopes loaded keys to linked parents, and prefetchDashboard forwards filterState', async () => {
  const region: DashboardFilter = {
    id: 'region',
    label: 'Region',
    type: 'select',
    options: 'select distinct region from deals',
  }
  const status: DashboardFilter = {
    id: 'status',
    label: 'Status',
    type: 'select',
    options: 'select distinct status from deals',
  }
  const owner: DashboardFilter = {
    id: 'owner',
    label: 'Owner',
    type: 'select',
    options: 'select distinct owner from deals where true [[and {{region: region}}]]',
  }

  expect([...filterOptionsQuery('sales', 'loading', { region: 'EMEA' }).queryKey]).toEqual([
    ...queryKeys.dashboard.filterOptions('sales', { region: 'EMEA' }),
  ])
  expect([
    ...filterOptionsQuery('sales', [region, status], { region: 'EMEA', status: 'open' }).queryKey,
  ]).toEqual([...queryKeys.dashboard.filterOptions('sales')])

  const linked = [region, status, owner]
  const keyEmea = [...filterOptionsQuery('sales', linked, { region: 'EMEA' }).queryKey]
  const keyEmeaWithUnrelated = [
    ...filterOptionsQuery('sales', linked, {
      region: 'EMEA',
      status: 'open',
      owner: 'Ada',
    }).queryKey,
  ]
  const keyApac = [...filterOptionsQuery('sales', linked, { region: 'APAC' }).queryKey]

  expect(keyEmea).toEqual([...queryKeys.dashboard.filterOptions('sales', { region: 'EMEA' })])
  expect(keyEmeaWithUnrelated).toEqual(keyEmea)
  expect(keyApac).toEqual([...queryKeys.dashboard.filterOptions('sales', { region: 'APAC' })])

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  cleanups.push(() => queryClient.clear())
  const filterOptionsSpy = spyOn(client, 'filterOptions').mockResolvedValue({})
  const streamSpy = spyOn(client, 'streamDashboard').mockImplementation(async (_id, _filters, options) => {
    options.onFrame(sampleMetaFrame())
    options.onFrame({ type: 'done' })
  })
  cleanups.push(() => {
    filterOptionsSpy.mockRestore()
    streamSpy.mockRestore()
  })

  prefetchDashboard(queryClient, 'sales', { region: 'EMEA' })
  await queryClient
    .getQueryCache()
    .find({ queryKey: queryKeys.dashboard.filterOptions('sales', { region: 'EMEA' }) })?.promise
  expect(filterOptionsSpy).toHaveBeenCalledWith('sales', { region: 'EMEA' })

  queryClient.setQueryData(queryKeys.dashboard.data('sales', { region: 'EMEA', owner: 'Ada' }), {
    dashboard: { id: 'sales', title: 'Sales', filters: linked, blocks: [] },
  } as unknown as DashboardData)
  expect(dashboardReadyInCache(queryClient, 'sales', { region: 'EMEA', owner: 'Ada' })).toBe(true)
  expect(dashboardReadyInCache(queryClient, 'sales', { region: 'APAC', owner: 'Ada' })).toBe(false)
})

test('reuses loading filterOptions fetch for both unlinked and linked dashboards without duplicate requests', async () => {
  const period: DashboardFilter = { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' }
  const region: DashboardFilter = {
    id: 'region',
    label: 'Region',
    type: 'select',
    options: 'select distinct region from deals',
  }
  const ownerUnlinked: DashboardFilter = {
    id: 'owner',
    label: 'Owner',
    type: 'select',
    options: 'select distinct owner from deals',
  }
  const ownerLinked: DashboardFilter = {
    id: 'owner',
    label: 'Owner',
    type: 'select',
    options: 'select distinct owner from deals where true [[and {{region: region}}]]',
  }
  const emeaPayload = {
    region: { options: [{ value: 'EMEA', label: 'EMEA' }], error: null },
    owner: { options: [{ value: 'Ada', label: 'Ada' }], error: null },
  }
  const apacPayload = {
    region: { options: [{ value: 'APAC', label: 'APAC' }], error: null },
    owner: { options: [{ value: 'Cid', label: 'Cid' }], error: null },
  }

  const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  cleanups.push(() => qc1.clear())
  const spy1 = spyOn(client, 'filterOptions').mockResolvedValue(emeaPayload)
  const streamSpy1 = spyOn(client, 'streamDashboard').mockImplementation(async (_id, _filters, options) => {
    options.onFrame({
      ...sampleMetaFrame(),
      dashboard: { id: 'unlinked', title: 'Unlinked', filters: [period, region, ownerUnlinked], blocks: [] },
    })
    options.onFrame({ type: 'done' })
  })
  cleanups.push(() => {
    spy1.mockRestore()
    streamSpy1.mockRestore()
  })

  const urlFilters = { period: 'last_30_days', region: 'EMEA', owner: 'Ada' }
  prefetchDashboard(qc1, 'unlinked', urlFilters)
  await qc1.getQueryCache().find({ queryKey: queryKeys.dashboard.filterOptions('unlinked', urlFilters) })
    ?.promise
  await qc1.getQueryCache().find({ queryKey: queryKeys.dashboard.data('unlinked', urlFilters) })?.promise

  expect(dashboardReadyInCache(qc1, 'unlinked', urlFilters)).toBe(true)
  const loadedUnlinked = await qc1.ensureQueryData(
    filterOptionsQuery('unlinked', [period, region, ownerUnlinked], urlFilters, qc1),
  )
  expect(loadedUnlinked).toEqual(emeaPayload)
  expect(spy1).toHaveBeenCalledTimes(1)
  spy1.mockRestore()
  streamSpy1.mockRestore()

  const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  cleanups.push(() => qc2.clear())
  let releaseLoading!: (value: typeof emeaPayload) => void
  const loadingPromise = new Promise<typeof emeaPayload>((resolve) => {
    releaseLoading = resolve
  })
  const spy2 = spyOn(client, 'filterOptions').mockImplementation(async (_id, filters) => {
    if (filters?.region === 'APAC') return apacPayload
    return loadingPromise
  })
  cleanups.push(() => spy2.mockRestore())

  const inFlight = qc2.fetchQuery(filterOptionsQuery('linked', 'loading', urlFilters, qc2))
  const scopedFetch = qc2.fetchQuery(
    filterOptionsQuery('linked', [period, region, ownerLinked], urlFilters, qc2),
  )
  releaseLoading(emeaPayload)
  expect(await inFlight).toEqual(emeaPayload)
  expect(await scopedFetch).toEqual(emeaPayload)
  expect(spy2).toHaveBeenCalledTimes(1)

  qc2.setQueryData(
    queryKeys.dashboard.data('linked', { period: 'last_30_days', region: 'APAC', owner: 'Ada' }),
    {
      dashboard: { id: 'linked', title: 'Linked', filters: [period, region, ownerLinked], blocks: [] },
    } as unknown as DashboardData,
  )
  expect(dashboardReadyInCache(qc2, 'linked', { period: 'last_30_days', region: 'APAC', owner: 'Ada' })).toBe(
    false,
  )
  const apacResult = await qc2.fetchQuery(
    filterOptionsQuery(
      'linked',
      [period, region, ownerLinked],
      { period: 'last_30_days', region: 'APAC', owner: 'Ada' },
      qc2,
    ),
  )
  expect(apacResult).toEqual(apacPayload)
  expect(spy2).toHaveBeenCalledTimes(2)
  spy2.mockRestore()

  const qc3 = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  cleanups.push(() => qc3.clear())
  let releaseStale!: (value: typeof emeaPayload) => void
  const stalePromise = new Promise<typeof emeaPayload>((resolve) => {
    releaseStale = resolve
  })
  const refreshedPayload = { owner: { options: [{ value: 'Fresh', label: 'Fresh' }], error: null } }
  let call3 = 0
  const spy3 = spyOn(client, 'filterOptions').mockImplementation(async () => {
    call3 += 1
    return call3 === 1 ? stalePromise : refreshedPayload
  })
  cleanups.push(() => spy3.mockRestore())

  const loading3 = qc3.fetchQuery(filterOptionsQuery('inv', 'loading', urlFilters, qc3))
  await qc3.invalidateQueries({
    queryKey: queryKeys.dashboard.filterOptionsPrefix('inv'),
    refetchType: 'none',
  })
  const scoped3 = qc3.fetchQuery(filterOptionsQuery('inv', [period, region, ownerLinked], urlFilters, qc3))
  releaseStale(emeaPayload)
  expect(await loading3).toEqual(emeaPayload)
  expect(await scoped3).toEqual(refreshedPayload)
  expect(spy3).toHaveBeenCalledTimes(2)
})

test('filterOptionsQuery keeps previous options for the same dashboard while refetching linked parents and drops them across dashboards', () => {
  const region: DashboardFilter = {
    id: 'region',
    label: 'Region',
    type: 'select',
    options: 'select distinct region from deals',
  }
  const owner: DashboardFilter = {
    id: 'owner',
    label: 'Owner',
    type: 'select',
    options: 'select distinct owner from deals where true [[and {{region: region}}]]',
  }
  const linked = [region, owner]
  const previousData = {
    region: { options: [{ value: 'EMEA', label: 'EMEA' }], error: null },
    owner: { options: [{ value: 'Ada', label: 'Ada' }], error: null },
  }

  const nextQuery = filterOptionsQuery('sales', linked, { region: 'EMEA' })
  const placeholder = nextQuery.placeholderData as
    | ((
        prev: typeof previousData | undefined,
        query: { queryKey: readonly unknown[] } | undefined,
      ) => unknown)
    | undefined

  expect(typeof placeholder).toBe('function')
  expect(placeholder?.(previousData, { queryKey: queryKeys.dashboard.filterOptions('sales') })).toBe(
    previousData,
  )
  expect(
    placeholder?.(previousData, { queryKey: queryKeys.dashboard.filterOptions('other') }),
  ).toBeUndefined()
})
