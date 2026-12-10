import { useEffect } from 'react'
import { useQueryClient, type Query, type QueryClient } from '@tanstack/react-query'
import { toast } from '~/components/ui/toast'
import { noteDraftChange } from '~/hooks/draft-changes'
import { setAgentTurn } from '~/hooks/use-agent-turn'
import { liveProgressOf, setSyncProgress } from '~/hooks/use-sync-progress'
import { scheduleTimeout } from '~/lib/browser'
import {
  subscribeEvents,
  type DashboardData,
  type EngineEvent,
  type FilterOptions,
  type Overview,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

type SyncEvent = Extract<EngineEvent, { type: 'sync' }>

type CachedDashboard = Partial<Pick<DashboardData, 'tables' | 'sources' | 'widgets'>>

function streamKnownInOverview(queryClient: QueryClient, sourceId: string, stream: string) {
  const overview = queryClient.getQueryData<Overview>(queryKeys.overview)
  const source = overview?.sources?.find((candidate) => candidate.id === sourceId)
  return source?.tables?.some((table) => table.stream === stream) ?? false
}

function cachedDashboardsById(queryClient: QueryClient) {
  const byId = new Map<string, Query[]>()
  for (const query of queryClient.getQueryCache().findAll({ queryKey: queryKeys.dashboard.all })) {
    const id = queryKeys.dashboard.idOf(query.queryKey)
    if (!id) continue
    const list = byId.get(id) ?? []
    list.push(query)
    byId.set(id, list)
  }
  return byId
}

function viewDataOf(query: Query): CachedDashboard | null {
  const data = query.state.data
  if (!data || typeof data !== 'object') return null
  return data as CachedDashboard
}

function viewDependsOnTables(view: CachedDashboard, changed: ReadonlySet<string>) {
  if (!view.tables && !view.widgets) return true
  if (view.tables?.some((table) => changed.has(table.toLowerCase()))) return true
  if (!view.widgets) return false
  return view.widgets.some(
    (widget) =>
      widget.error !== null || widget.dependencies.some((table) => changed.has(table.toLowerCase())),
  )
}

function filterOptionsHaveError(queryClient: QueryClient, id: string) {
  for (const [, options] of queryClient.getQueriesData<FilterOptions>({
    queryKey: queryKeys.dashboard.filterOptionsPrefix(id),
  })) {
    if (!options || typeof options !== 'object') continue
    if (Object.values(options).some((entry) => entry?.error != null)) return true
  }
  return false
}

function dashboardDependsOnTables(
  queryClient: QueryClient,
  id: string,
  queries: Query[],
  changed: ReadonlySet<string>,
) {
  if (filterOptionsHaveError(queryClient, id)) return true
  const views = queries.filter((query) => queryKeys.dashboard.isViewKey(query.queryKey))
  if (views.length === 0) return true
  return views.some((query) => {
    const data = viewDataOf(query)
    return data === null || viewDependsOnTables(data, changed)
  })
}

const watchedInitialFetches = new WeakSet<Promise<unknown>>()

function invalidateDashboard(queryClient: QueryClient, id: string, queries: Query[]) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.one(id) })
  for (const query of queries) {
    const inFlight = query.promise
    if (
      query.state.data === undefined &&
      query.state.fetchStatus === 'fetching' &&
      inFlight &&
      !watchedInitialFetches.has(inFlight)
    ) {
      watchedInitialFetches.add(inFlight)
      void inFlight.then(
        () => void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }),
        () => {},
      )
    }
  }
}

function invalidateDashboardsForTables(queryClient: QueryClient, tables: readonly string[]) {
  const changed = new Set(tables.map((table) => table.toLowerCase()))
  for (const [id, queries] of cachedDashboardsById(queryClient)) {
    if (dashboardDependsOnTables(queryClient, id, queries, changed)) {
      invalidateDashboard(queryClient, id, queries)
    }
  }
}

function dashboardDependsOnSource(queries: Query[], sourceId: string) {
  const views = queries.filter((query) => queryKeys.dashboard.isViewKey(query.queryKey))
  if (views.length === 0) return true
  return views.some((query) => {
    const data = viewDataOf(query)
    return !data?.sources || data.sources.some((source) => source.id === sourceId)
  })
}

function invalidateDashboardsForSource(queryClient: QueryClient, sourceId: string) {
  for (const [id, queries] of cachedDashboardsById(queryClient)) {
    if (dashboardDependsOnSource(queries, sourceId)) {
      invalidateDashboard(queryClient, id, queries)
    }
  }
}

function syncToasts(event: SyncEvent) {
  if (event.status === 'failed') {
    toast({ title: `Sync failed: ${event.message}`, type: 'error' })
  }
  if (event.status === 'partial') {
    toast({
      title: `Sync of ${event.sourceId} partly failed`,
      description: event.message,
      type: 'warning',
    })
  }
  if (event.status === 'stopped') {
    toast({ title: `Stopped syncing ${event.sourceId}`, description: event.message })
  }
  if (event.status === 'stalled') {
    toast({ title: `Sync of ${event.sourceId} stalled`, description: event.message })
  }
  for (const warning of event.warnings ?? []) {
    toast({
      title: `Sync of ${event.sourceId} finished with a warning`,
      description: warning,
      type: 'warning',
    })
  }
  for (const change of event.changeNotes ?? []) {
    toast({
      title: `${event.sourceId}: the connector's tables changed in ${change.version}`,
      description: change.note,
      type: 'warning',
    })
  }
}

const PROJECT_SCOPE_KEYS: Record<string, readonly (readonly unknown[])[]> = {
  context: [queryKeys.projectContext],
  metrics: [queryKeys.metrics.all, queryKeys.overview, queryKeys.dashboard.all, queryKeys.lineage.all],
  models: [
    queryKeys.overview,
    queryKeys.dashboard.all,
    queryKeys.lineage.all,
    queryKeys.modelChecks.all,
    queryKeys.metrics.all,
  ],
  dashboards: [queryKeys.overview, queryKeys.dashboard.all, queryKeys.lineage.all],
  folders: [queryKeys.overview],
  connectors: [
    queryKeys.overview,
    queryKeys.connectors,
    queryKeys.connector.all,
    queryKeys.lineage.all,
    queryKeys.dashboard.all,
  ],
  project: [
    queryKeys.overview,
    queryKeys.dashboard.all,
    queryKeys.project,
    queryKeys.projectTimezone,
    queryKeys.lineage.all,
    queryKeys.metrics.all,
  ],
}

const ALL_PROJECT_KEYS: readonly (readonly unknown[])[] = [
  queryKeys.overview,
  queryKeys.dashboard.all,
  queryKeys.history.all,
  queryKeys.project,
  queryKeys.projectTimezone,
  queryKeys.projectContext,
  queryKeys.connectors,
  queryKeys.connector.all,
  queryKeys.lineage.all,
  queryKeys.modelChecks.all,
  queryKeys.metrics.all,
]

function invalidateProjectChange(
  invalidate: (queryKey: readonly unknown[]) => void,
  scopes: readonly string[] | undefined,
) {
  if (!scopes || scopes.length === 0) {
    for (const key of ALL_PROJECT_KEYS) invalidate(key)
    return
  }
  const seen = new Set<readonly unknown[]>([queryKeys.history.all])
  for (const scope of scopes) {
    const keys = PROJECT_SCOPE_KEYS[scope]
    if (!keys) {
      for (const key of ALL_PROJECT_KEYS) invalidate(key)
      return
    }
    for (const key of keys) seen.add(key)
  }
  for (const key of seen) invalidate(key)
}

export function applyEngineEvent(
  queryClient: QueryClient,
  event: EngineEvent,
  invalidate: (queryKey: readonly unknown[]) => void = (queryKey) =>
    void queryClient.invalidateQueries({ queryKey }),
) {
  switch (event.type) {
    case 'sync':
      if (event.status === 'running') {
        const { stream, partition, queued } = event
        const moved = stream !== undefined && stream !== liveProgressOf(event.sourceId)?.stream
        if (moved && !streamKnownInOverview(queryClient, event.sourceId, stream)) {
          invalidate(queryKeys.overview)
        }
        setSyncProgress(event.sourceId, { message: event.message ?? 'Syncing', stream, partition, queued })
        break
      }
      setSyncProgress(event.sourceId, null)
      syncToasts(event)
      invalidate(queryKeys.overview)
      invalidate(queryKeys.tableRows.all)
      invalidate(queryKeys.lineage.all)
      invalidate(queryKeys.modelChecks.all)
      invalidate(queryKeys.metrics.all)
      invalidate(queryKeys.schema)
      break
    case 'schedule':
      if (event.paused) {
        toast({ title: `Paused the schedule of ${event.sourceId}`, description: event.message })
      }
      invalidate(queryKeys.overview)
      invalidateDashboardsForSource(queryClient, event.sourceId)
      break
    case 'data-changed':
      if (event.tables.length === 0) break
      invalidateDashboardsForTables(queryClient, event.tables)
      invalidate(queryKeys.overview)
      for (const table of event.tables) invalidate(queryKeys.tableRows.table(table))
      invalidate(queryKeys.lineage.all)
      invalidate(queryKeys.modelChecks.all)
      invalidate(queryKeys.metrics.all)
      invalidate(queryKeys.schema)
      break
    case 'project-changed':
      invalidateProjectChange(invalidate, event.scopes)
      break
    case 'agent-turn':
      setAgentTurn(event.status === 'started' ? { by: event.by } : null)
      if (event.status === 'ended') invalidate(queryKeys.valueChanges.all)
      break
    case 'draft-changed':
      noteDraftChange(event)
      break
    case 'members-changed':
      invalidate(queryKeys.members)
      invalidate(queryKeys.me)
      invalidate(queryKeys.accessTokens)
      break
  }
}

const COALESCE_INVALIDATIONS_MS = 25

export function createInvalidationBatcher(
  queryClient: QueryClient,
  delayMs: number = COALESCE_INVALIDATIONS_MS,
  schedule: (callback: () => void, ms: number) => () => void = scheduleTimeout,
) {
  const pending = new Map<string, readonly unknown[]>()
  let cancelTimer: (() => void) | undefined

  function flush() {
    cancelTimer = undefined
    if (pending.size === 0) return
    const keys = [...pending.values()]
    pending.clear()
    for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey })
  }

  return {
    schedule(queryKey: readonly unknown[]) {
      pending.set(JSON.stringify(queryKey), queryKey)
      cancelTimer ??= schedule(flush, delayMs)
    },
    flush,
    cancel() {
      cancelTimer?.()
      cancelTimer = undefined
      pending.clear()
    },
  }
}

export function useEngineEvents() {
  const queryClient = useQueryClient()

  useEffect(() => {
    const batcher = createInvalidationBatcher(queryClient)
    const unsubscribe = subscribeEvents((event) =>
      applyEngineEvent(queryClient, event, (key) => batcher.schedule(key)),
    )
    return () => {
      unsubscribe()
      batcher.cancel()
      setAgentTurn(null)
    }
  }, [queryClient])
}
