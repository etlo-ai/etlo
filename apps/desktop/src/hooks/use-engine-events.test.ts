import { afterEach, expect, test } from 'bun:test'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import type { EngineEvent } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { applyEngineEvent, createInvalidationBatcher } from './use-engine-events'
import { setSyncProgress } from './use-sync-progress'

const QUERIES = {
  overview: queryKeys.overview,
  dashboard: queryKeys.dashboard.data('sales', {}),
  history: queryKeys.history.list,
  connectors: queryKeys.connectors,
  connector: queryKeys.connector.one('hubspot'),
  community: queryKeys.community.list,
  schema: queryKeys.schema,
  dealRows: queryKeys.tableRows.page('models.deals', [], [], { pageIndex: 0, pageSize: 50 }),
  raceRows: queryKeys.tableRows.page('demo.race', [], [], { pageIndex: 0, pageSize: 50 }),
  members: queryKeys.members,
  me: queryKeys.me,
  'access-tokens': queryKeys.accessTokens,
  threads: queryKeys.thread.list,
  settings: queryKeys.settings,
  sourceSettings: queryKeys.sourceSettings('hubspot'),
  projectTimezone: queryKeys.projectTimezone,
  projectContext: queryKeys.projectContext,
  turnValueChanges: queryKeys.valueChanges.turn('turn-1'),
}
type QueryName = keyof typeof QUERIES

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function staleAfter(event: EngineEvent): QueryName[] {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  for (const key of Object.values(QUERIES)) queryClient.setQueryData(key, {})
  applyEngineEvent(queryClient, event)
  const names = Object.keys(QUERIES) as QueryName[]
  return names.filter((name) => queryClient.getQueryState(QUERIES[name])?.isInvalidated).sort()
}

test('a project change refetches the project’s views and nothing the project doesn’t hold', () => {
  expect(staleAfter({ type: 'project-changed' })).toEqual([
    'connector',
    'connectors',
    'dashboard',
    'history',
    'overview',
    'projectContext',
    'projectTimezone',
  ])
})

test('scoped project-changed invalidates only the affected queries (#40)', () => {
  expect(staleAfter({ type: 'project-changed', scopes: ['context'] })).toEqual(['history', 'projectContext'])
  expect(staleAfter({ type: 'project-changed', scopes: ['metrics'] })).toEqual([
    'dashboard',
    'history',
    'overview',
  ])
  expect(staleAfter({ type: 'project-changed', scopes: ['dashboards'] })).toEqual([
    'dashboard',
    'history',
    'overview',
  ])
  expect(staleAfter({ type: 'project-changed', scopes: ['folders'] })).toEqual(['history', 'overview'])
  expect(staleAfter({ type: 'project-changed', scopes: ['connectors'] })).toEqual([
    'connector',
    'connectors',
    'dashboard',
    'history',
    'overview',
  ])
})

const COVERED_BY_PROJECT_CHANGED: [view: string, query: QueryName][] = [
  ['Undo changes on an agent turn (chat-steps)', 'history'],
  ['Undo on a history entry (history-view)', 'history'],
  ['Delete connector (connectors-view)', 'connectors'],
  ['Publish to the community (publish-connector-dialog)', 'connectors'],
  ['Publish to the community (publish-connector-dialog)', 'connector'],
  ['Update from the community (update-from-community)', 'connectors'],
  ['Update from the community (update-from-community)', 'connector'],
  ['Add source from the community (add-from-community)', 'connectors'],
  ['Save a source’s settings (source-settings-dialog)', 'overview'],
  ['Save a source’s streams (stream-settings)', 'overview'],
]
for (const [view, query] of COVERED_BY_PROJECT_CHANGED) {
  test(`${view} needs no refetch of ${query}`, () => {
    expect(staleAfter({ type: 'project-changed' })).toContain(query)
  })
}

test('rebuilt models refetch their own table pages, every dashboard, and the schema', () => {
  expect(staleAfter({ type: 'data-changed', tables: ['models.deals'] })).toEqual([
    'dashboard',
    'dealRows',
    'overview',
    'schema',
  ])
})

test('a finished sync refetches every table and the schema; the models come with data-changed', () => {
  expect(staleAfter({ type: 'sync', sourceId: 'hubspot', status: 'succeeded' })).toEqual([
    'dealRows',
    'overview',
    'raceRows',
    'schema',
  ])
})

test('sync progress refetches the overview when the sync moves to another stream, and nothing otherwise', () => {
  cleanups.push(() => setSyncProgress('hubspot', null))
  const running = (message: string, stream?: string): EngineEvent => ({
    type: 'sync',
    sourceId: 'hubspot',
    status: 'running',
    message,
    ...(stream ? { stream } : {}),
  })
  expect(staleAfter(running('Starting'))).toEqual([])
  expect(staleAfter(running('deal: 120 records', 'deal'))).toEqual(['overview'])
  expect(staleAfter(running('deal: 240 records', 'deal'))).toEqual([])
  expect(staleAfter(running('company: 10 records', 'company'))).toEqual(['overview'])
})

test('a schedule change refetches the overview and the dashboards, which show the next sync', () => {
  expect(staleAfter({ type: 'schedule', sourceId: 'hubspot', paused: false, message: 'Resumed' })).toEqual([
    'dashboard',
    'overview',
  ])
})

test('a membership change refetches the members, who this session is, and the access tokens that follow them', () => {
  expect(staleAfter({ type: 'members-changed' })).toEqual(['access-tokens', 'me', 'members'])
})

test('an agent turn starting refetches nothing', () => {
  expect(staleAfter({ type: 'agent-turn', status: 'started', by: { id: 'ada', name: 'Ada' } })).toEqual([])
})

test('an agent turn ending refetches the value changes, which are kept by then', () => {
  expect(staleAfter({ type: 'agent-turn', status: 'ended', by: { id: 'ada', name: 'Ada' } })).toEqual([
    'turnValueChanges',
  ])
})

interface CachedDashboardStub {
  tables: string[]
  sources: { id: string }[]
  widgets: { dependencies: string[]; error: string | null }[]
}

function observe<T>(queryClient: QueryClient, queryKey: readonly unknown[], value: T) {
  let fetches = 0
  const queryFn = async () => {
    fetches += 1
    return value
  }
  const observer = new QueryObserver(queryClient, { queryKey, queryFn })
  cleanups.push(observer.subscribe(() => {}))
  return {
    prime: () => queryClient.fetchQuery({ queryKey, queryFn }),
    fetches: () => fetches,
  }
}

test('a sync of a source a dashboard does not read leaves its query alone; one it reads refetches it once', async () => {
  cleanups.push(() => setSyncProgress('demo', null))
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  cleanups.push(() => queryClient.clear())

  const overview = observe(queryClient, queryKeys.overview, {
    sources: [
      {
        id: 'demo',
        tables: [
          { name: 'demo.owner', stream: 'owner' },
          { name: 'demo.deal', stream: 'deal' },
        ],
      },
    ],
  })
  const sales = observe<CachedDashboardStub>(queryClient, queryKeys.dashboard.data('sales', {}), {
    tables: ['models.deals'],
    sources: [{ id: 'demo' }],
    widgets: [{ dependencies: ['models.deals'], error: null }],
  })
  const salesOptions = observe(queryClient, queryKeys.dashboard.filterOptions('sales'), {
    owner: { options: [], error: null },
  })
  const direct = observe<CachedDashboardStub>(queryClient, queryKeys.dashboard.data('direct', {}), {
    tables: ['demo.deal'],
    sources: [{ id: 'demo' }],
    widgets: [{ dependencies: ['demo.deal'], error: null }],
  })
  const big30 = observe<CachedDashboardStub>(queryClient, queryKeys.dashboard.data('big30', {}), {
    tables: ['models.events'],
    sources: [],
    widgets: [{ dependencies: ['models.events'], error: null }],
  })
  const big30Options = observe(queryClient, queryKeys.dashboard.filterOptions('big30'), {
    category: { options: [], error: null },
  })

  await Promise.all([
    overview.prime(),
    sales.prime(),
    salesOptions.prime(),
    direct.prime(),
    big30.prime(),
    big30Options.prime(),
  ])

  const events: EngineEvent[] = [
    { type: 'sync', sourceId: 'demo', status: 'running', message: 'Starting' },
    { type: 'sync', sourceId: 'demo', status: 'running', message: 'owner: 8 records', stream: 'owner' },
    { type: 'sync', sourceId: 'demo', status: 'running', message: 'deal: 12 records', stream: 'deal' },
    { type: 'sync', sourceId: 'demo', status: 'succeeded', message: '20 records read, 1 table(s) changed' },
    { type: 'data-changed', tables: ['demo.deal', 'models.deals'] },
  ]
  for (const event of events) {
    applyEngineEvent(queryClient, event)
    await Promise.resolve()
    await Promise.resolve()
  }

  expect(big30.fetches()).toBe(1)
  expect(big30Options.fetches()).toBe(1)
  expect(sales.fetches()).toBe(2)
  expect(salesOptions.fetches()).toBe(2)
  expect(direct.fetches()).toBe(2)
  expect(overview.fetches()).toBe(3)
})

test('a no-change sync refetches the overview once and leaves every open dashboard alone', async () => {
  cleanups.push(() => setSyncProgress('demo', null))
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  cleanups.push(() => queryClient.clear())

  const overview = observe(queryClient, queryKeys.overview, {
    sources: [
      {
        id: 'demo',
        tables: [
          { name: 'demo.owner', stream: 'owner' },
          { name: 'demo.deal', stream: 'deal' },
        ],
      },
    ],
  })
  const big30 = observe<CachedDashboardStub>(queryClient, queryKeys.dashboard.data('big30', {}), {
    tables: ['models.events'],
    sources: [],
    widgets: [{ dependencies: ['models.events'], error: null }],
  })

  await Promise.all([overview.prime(), big30.prime()])

  const events: EngineEvent[] = [
    { type: 'sync', sourceId: 'demo', status: 'running', message: 'Starting' },
    { type: 'sync', sourceId: 'demo', status: 'running', message: 'owner: 8 records', stream: 'owner' },
    { type: 'sync', sourceId: 'demo', status: 'running', message: 'deal: 1 records', stream: 'deal' },
    { type: 'sync', sourceId: 'demo', status: 'succeeded', message: '309 records read, no changes' },
    { type: 'data-changed', tables: [] },
  ]
  for (const event of events) {
    applyEngineEvent(queryClient, event)
    await Promise.resolve()
    await Promise.resolve()
  }

  expect(overview.fetches()).toBe(2)
  expect(big30.fetches()).toBe(1)
})

test('data-changed refetches a dashboard whose widget errored with no known dependencies, and leaves healthy unrelated ones alone', () => {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  const brokenKey = queryKeys.dashboard.data('broken', {})
  const healthyKey = queryKeys.dashboard.data('healthy', {})
  queryClient.setQueryData<CachedDashboardStub>(brokenKey, {
    tables: [],
    sources: [],
    widgets: [{ dependencies: [], error: 'Table shop.orders does not exist' }],
  })
  queryClient.setQueryData<CachedDashboardStub>(healthyKey, {
    tables: ['models.events'],
    sources: [],
    widgets: [{ dependencies: ['models.events'], error: null }],
  })

  applyEngineEvent(queryClient, { type: 'data-changed', tables: ['shop.orders'] })

  expect(queryClient.getQueryState(brokenKey)?.isInvalidated).toBe(true)
  expect(queryClient.getQueryState(healthyKey)?.isInvalidated).toBe(false)
})

test('a schedule change refetches only dashboards that depend on that source', () => {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  const salesKey = queryKeys.dashboard.data('sales', {})
  const big30Key = queryKeys.dashboard.data('big30', {})
  queryClient.setQueryData<CachedDashboardStub>(salesKey, {
    tables: ['models.deals'],
    sources: [{ id: 'hubspot' }],
    widgets: [{ dependencies: ['models.deals'], error: null }],
  })
  queryClient.setQueryData<CachedDashboardStub>(big30Key, {
    tables: ['models.events'],
    sources: [],
    widgets: [{ dependencies: ['models.events'], error: null }],
  })

  applyEngineEvent(queryClient, { type: 'schedule', sourceId: 'hubspot', paused: false, message: 'Resumed' })

  expect(queryClient.getQueryState(salesKey)?.isInvalidated).toBe(true)
  expect(queryClient.getQueryState(big30Key)?.isInvalidated).toBe(false)
})

test('data-changed refetches a dashboard whose draft reads a changed table or whose filter options errored', () => {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  const draftKey = queryKeys.dashboard.draft.data('drafted', {})
  const erroredOptionsDashKey = queryKeys.dashboard.data('with_broken_filter', {})
  const erroredOptionsKey = queryKeys.dashboard.filterOptions('with_broken_filter')
  queryClient.setQueryData<CachedDashboardStub>(draftKey, {
    tables: ['demo.deal'],
    sources: [{ id: 'demo' }],
    widgets: [{ dependencies: ['demo.deal'], error: null }],
  })
  queryClient.setQueryData<CachedDashboardStub>(erroredOptionsDashKey, {
    tables: ['models.events'],
    sources: [],
    widgets: [{ dependencies: ['models.events'], error: null }],
  })
  queryClient.setQueryData(erroredOptionsKey, {
    owner: { options: [], error: 'Table demo.owner does not exist' },
  })

  applyEngineEvent(queryClient, { type: 'data-changed', tables: ['demo.deal'] })

  expect(queryClient.getQueryState(draftKey)?.isInvalidated).toBe(true)
  expect(queryClient.getQueryState(erroredOptionsDashKey)?.isInvalidated).toBe(true)
  expect(queryClient.getQueryState(erroredOptionsKey)?.isInvalidated).toBe(true)
})

test('data-changed refetches a dashboard whose parameterized filter options errored', () => {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  const dashKey = queryKeys.dashboard.data('linked_broken', { region: 'EMEA' })
  const optionsKey = queryKeys.dashboard.filterOptions('linked_broken', { region: 'EMEA' })
  queryClient.setQueryData<CachedDashboardStub>(dashKey, {
    tables: ['models.events'],
    sources: [],
    widgets: [{ dependencies: ['models.events'], error: null }],
  })
  queryClient.setQueryData(optionsKey, {
    owner: { options: [], error: 'Table demo.owner does not exist' },
  })

  applyEngineEvent(queryClient, { type: 'data-changed', tables: ['demo.deal'] })

  expect(queryClient.getQueryState(dashKey)?.isInvalidated).toBe(true)
  expect(queryClient.getQueryState(optionsKey)?.isInvalidated).toBe(true)
})

test('data-changed refetches a dashboard whose errored widget already lists one existing dependency', () => {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  const joinedKey = queryKeys.dashboard.data('joined', {})
  queryClient.setQueryData<CachedDashboardStub>(joinedKey, {
    tables: ['demo.deal'],
    sources: [{ id: 'demo' }],
    widgets: [{ dependencies: ['demo.deal'], error: 'Table shop.orders does not exist' }],
  })

  applyEngineEvent(queryClient, { type: 'data-changed', tables: ['shop.orders'] })

  expect(queryClient.getQueryState(joinedKey)?.isInvalidated).toBe(true)
})

test('data-changed during a cold initial dashboard fetch refetches once that initial fetch lands', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  cleanups.push(() => queryClient.clear())
  const key = queryKeys.dashboard.data('sales', {})
  const firstFetch = Promise.withResolvers<CachedDashboardStub>()
  const secondFetchDone = Promise.withResolvers<void>()
  let fetches = 0
  const observer = new QueryObserver<CachedDashboardStub>(queryClient, {
    queryKey: key,
    queryFn: async () => {
      fetches += 1
      if (fetches === 1) return firstFetch.promise
      secondFetchDone.resolve()
      return {
        tables: ['models.deals'],
        sources: [{ id: 'demo' }],
        widgets: [{ dependencies: ['models.deals'], error: null }],
      }
    },
  })
  const unsubscribe = observer.subscribe(() => {})
  cleanups.push(unsubscribe)
  const filteredKey = queryKeys.dashboard.data('sales', { region: 'EU' })
  queryClient.setQueryData<CachedDashboardStub>(filteredKey, {
    tables: ['models.deals'],
    sources: [{ id: 'demo' }],
    widgets: [{ dependencies: ['models.deals'], error: null }],
  })

  applyEngineEvent(queryClient, { type: 'data-changed', tables: ['models.deals'] })
  applyEngineEvent(queryClient, { type: 'data-changed', tables: ['models.deals'] })
  queryClient.setQueryData<CachedDashboardStub>(filteredKey, {
    tables: ['models.deals'],
    sources: [{ id: 'demo' }],
    widgets: [{ dependencies: ['models.deals'], error: null }],
  })

  firstFetch.resolve({
    tables: ['models.deals'],
    sources: [{ id: 'demo' }],
    widgets: [{ dependencies: ['models.deals'], error: null }],
  })
  await secondFetchDone.promise
  await Promise.resolve()

  expect(fetches).toBe(2)
  expect(queryClient.getQueryState(filteredKey)?.isInvalidated).toBe(false)
})

test('changed data refetches an explore view with its dashboard, and reads no dependencies off it', () => {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  const dashboardKey = queryKeys.dashboard.data('sales', {})
  const exploreKey = queryKeys.dashboard.explore('sales', { widgetId: 'revenue' })
  const rowsKey = queryKeys.dashboard.exploreRows('sales', { widgetId: 'revenue', point: {} })
  queryClient.setQueryData<CachedDashboardStub>(dashboardKey, {
    tables: ['models.deals'],
    sources: [],
    widgets: [{ dependencies: ['models.deals'], error: null }],
  })
  queryClient.setQueryData(exploreKey, { widget: { error: null } })
  queryClient.setQueryData(rowsKey, { rows: [] })

  applyEngineEvent(queryClient, { type: 'data-changed', tables: ['models.events'] })
  expect(queryClient.getQueryState(exploreKey)?.isInvalidated).toBe(false)

  applyEngineEvent(queryClient, { type: 'data-changed', tables: ['models.deals'] })
  expect(queryClient.getQueryState(exploreKey)?.isInvalidated).toBe(true)
  expect(queryClient.getQueryState(rowsKey)?.isInvalidated).toBe(true)
})

test('createInvalidationBatcher coalesces duplicate burst invalidations into one per queryKey', () => {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  const calls: (readonly unknown[])[] = []
  const orig = queryClient.invalidateQueries.bind(queryClient)
  queryClient.invalidateQueries = ((filters?: { queryKey?: readonly unknown[] }) => {
    if (filters?.queryKey) calls.push(filters.queryKey)
    return orig(filters)
  }) as typeof queryClient.invalidateQueries

  const batcher = createInvalidationBatcher(queryClient, 50)
  applyEngineEvent(queryClient, { type: 'data-changed', tables: ['models.deals'] }, (k) =>
    batcher.schedule(k),
  )
  applyEngineEvent(queryClient, { type: 'sync', sourceId: 'demo', status: 'succeeded' }, (k) =>
    batcher.schedule(k),
  )
  expect(calls).toHaveLength(0)

  batcher.flush()
  const serialized = calls.map((k) => JSON.stringify(k))
  expect(new Set(serialized).size).toBe(serialized.length)
  expect(serialized).toContain(JSON.stringify(queryKeys.overview))
  expect(serialized).toContain(JSON.stringify(queryKeys.schema))
  batcher.cancel()
})
