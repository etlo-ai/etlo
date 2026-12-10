import { hashKey, queryOptions, useQuery, type Query, type QueryClient } from '@tanstack/react-query'
import { streamDashboardIntoCache } from '~/features/dashboard/dashboard-stream'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { hasSqlSelectFilter, needsFilterOptionLabels } from '~/features/dashboard/filters/filter-reading'
import {
  client,
  type DashboardData,
  type DashboardFilter,
  type FilterOptions,
  type FilterValues,
  type SourceOverview,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

type DashboardSource = DashboardData['sources'][number]

export function mergeLiveSources(
  dashboardSources: DashboardSource[] | undefined,
  overviewSources: SourceOverview[] | undefined,
): DashboardSource[] | undefined {
  if (!dashboardSources || dashboardSources.length === 0 || !overviewSources) return dashboardSources
  const byId = new Map(overviewSources.map((source) => [source.id, source]))
  return dashboardSources.map((source) => byId.get(source.id) ?? source)
}

export function useLiveSources(sources: DashboardSource[] | undefined): DashboardSource[] | undefined {
  const active = sources !== undefined && sources.length > 0
  const { data } = useQuery({
    queryKey: queryKeys.overview,
    queryFn: () => client.overview(),
    enabled: active,
    select: (overview) => (active ? mergeLiveSources(sources, overview.sources) : undefined),
  })
  return active ? (data ?? sources) : sources
}

export const filterParam = (id: string) => `filters.${id}`

export const dashboardInUrl = () => new URLSearchParams(window.location.search).get('dashboard')

export function readFilterState(id: string): FilterState {
  try {
    const raw = new URLSearchParams(window.location.search).get(filterParam(id))
    const parsed = raw ? (JSON.parse(raw) as unknown) : {}
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as FilterState) : {}
  } catch {
    return {}
  }
}

export function dashboardQuery(id: string, filterState: FilterState) {
  return queryOptions({
    queryKey: queryKeys.dashboard.data(id, filterState),
    queryFn: () => client.dashboard(id, filterState),
  })
}

type FilterOptionsScope = readonly DashboardFilter[] | 'loading'

const OPTION_PLACEHOLDER = /\{\{([^{}]*)\}\}/g
const FILTER_ID = /^[a-z][a-z0-9_]{0,62}$/

function addOptionPlaceholderIds(sql: string, selfId: string, parents: Set<string>) {
  if (!sql.includes('{{')) return
  for (const match of sql.matchAll(OPTION_PLACEHOLDER)) {
    const inner = match[1]
    if (inner === undefined) continue
    const colon = inner.indexOf(':')
    const name = (colon < 0 ? inner : inner.slice(0, colon)).trim()
    const dot = name.indexOf('.')
    const id = dot < 0 ? name : name.slice(0, dot)
    if (FILTER_ID.test(id) && id !== 'breakdown' && id !== selfId) parents.add(id)
  }
}

function linkedFilterParentIds(filters: readonly DashboardFilter[]): string[] {
  const parents = new Set<string>()
  for (const filter of filters) {
    if (filter.type !== 'select' || typeof filter.options !== 'string') continue
    addOptionPlaceholderIds(filter.options, filter.id, parents)
  }
  const dateFilters = filters.filter((filter) => filter.type === 'date_range')
  for (const filter of filters) {
    if (filter.type !== 'grain' || !parents.has(filter.id)) continue
    if (filter.follows !== undefined) parents.add(filter.follows)
    else if (dateFilters.length === 1 && dateFilters[0]) parents.add(dateFilters[0].id)
  }
  return [...parents].sort()
}

function normalizedFilterState(state: FilterValues): FilterValues {
  const keys = Object.keys(state).sort()
  const next: FilterValues = {}
  for (const key of keys) {
    if (state[key] !== undefined) next[key] = state[key]
  }
  return next
}

function scopedFilterOptionsValues(filters: FilterOptionsScope, state: FilterValues): FilterValues {
  if (filters === 'loading') return normalizedFilterState(state)
  const parentIds = linkedFilterParentIds(filters)
  if (parentIds.length === 0) return {}
  const scoped: FilterValues = {}
  for (const parentId of parentIds) {
    if (Object.hasOwn(state, parentId) && state[parentId] !== undefined) {
      scoped[parentId] = state[parentId]
    }
  }
  return scoped
}

function sameFilterValues(a: FilterValues, b: FilterValues): boolean {
  return hashKey([normalizedFilterState(a)]) === hashKey([normalizedFilterState(b)])
}

type ReusableFilterOptions =
  | { kind: 'settled'; data: FilterOptions; dataUpdatedAt: number }
  | { kind: 'errored' }

interface InFlightFilterOptions {
  dashboardId: string
  filters: FilterValues
  promise: Promise<FilterOptions>
}

const inFlightOptions = new WeakMap<QueryClient, Map<string, InFlightFilterOptions>>()

function inFlightMapFor(queryClient: QueryClient): Map<string, InFlightFilterOptions> {
  let map = inFlightOptions.get(queryClient)
  if (!map) {
    map = new Map()
    inFlightOptions.set(queryClient, map)
  }
  return map
}

function findInFlightFilterOptions(
  queryClient: QueryClient,
  id: string,
  filters: readonly DashboardFilter[],
  scoped: FilterValues,
  excludeHash: string,
): Promise<FilterOptions> | null {
  const map = inFlightOptions.get(queryClient)
  if (!map) return null
  for (const [hash, entry] of map) {
    if (hash === excludeHash || entry.dashboardId !== id) continue
    if (queryClient.getQueryCache().get(hash)?.state.isInvalidated) continue
    if (sameFilterValues(scopedFilterOptionsValues(filters, entry.filters), scoped)) {
      return entry.promise
    }
  }
  return null
}

function matchesScopedOptions(
  query: Query,
  filters: readonly DashboardFilter[],
  scoped: FilterValues,
  excludeHash: string | undefined,
): boolean {
  if (excludeHash !== undefined && query.queryHash === excludeHash) return false
  const raw = (query.queryKey[3] as FilterValues | undefined) ?? {}
  return sameFilterValues(scopedFilterOptionsValues(filters, raw), scoped)
}

function findReusableFilterOptions(
  queryClient: QueryClient,
  id: string,
  filters: readonly DashboardFilter[],
  scoped: FilterValues,
  excludeHash?: string,
): ReusableFilterOptions | null {
  const matching = queryClient
    .getQueryCache()
    .findAll({ queryKey: queryKeys.dashboard.filterOptionsPrefix(id) })
    .filter((query) => matchesScopedOptions(query, filters, scoped, excludeHash))
  const settled = matching.find(
    (query) =>
      query.state.status === 'success' && query.state.data !== undefined && !query.state.isInvalidated,
  )
  if (settled) {
    return {
      kind: 'settled',
      data: settled.state.data as FilterOptions,
      dataUpdatedAt: settled.state.dataUpdatedAt,
    }
  }
  const errored = matching.find((query) => query.state.status === 'error' && !query.state.isInvalidated)
  return errored ? { kind: 'errored' } : null
}

function fetchTrackedFilterOptions(
  queryClient: QueryClient,
  id: string,
  scoped: FilterValues,
  currentHash: string,
): Promise<FilterOptions> {
  const map = inFlightMapFor(queryClient)
  const promise = client
    .filterOptions(id, Object.keys(scoped).length > 0 ? scoped : undefined)
    .finally(() => {
      if (map.get(currentHash)?.promise === promise) map.delete(currentHash)
    })
  map.set(currentHash, { dashboardId: id, filters: scoped, promise })
  return promise
}

export function filterOptionsQuery(
  id: string,
  filters: FilterOptionsScope,
  filterState: FilterValues = {},
  queryClient?: QueryClient,
) {
  const needed = filters === 'loading' || hasSqlSelectFilter(filters)
  const scoped = needed ? scopedFilterOptionsValues(filters, filterState) : {}
  const queryKey = queryKeys.dashboard.filterOptions(id, scoped)
  const currentHash = hashKey(queryKey)
  const seeded =
    filters !== 'loading' && needed && queryClient
      ? findReusableFilterOptions(queryClient, id, filters, scoped, currentHash)
      : null
  return queryOptions({
    queryKey,
    ...(seeded?.kind === 'settled'
      ? { initialData: seeded.data, initialDataUpdatedAt: seeded.dataUpdatedAt }
      : {}),
    queryFn: ({ client: qc }) => {
      const targetClient = queryClient ?? qc
      if (filters !== 'loading') {
        const reusable = findReusableFilterOptions(targetClient, id, filters, scoped, currentHash)
        if (reusable?.kind === 'settled') return Promise.resolve(reusable.data)
        const pending = findInFlightFilterOptions(targetClient, id, filters, scoped, currentHash)
        if (pending) return pending
      }
      return fetchTrackedFilterOptions(targetClient, id, scoped, currentHash)
    },
    enabled: needed,
    placeholderData: (previousData, previousQuery) =>
      previousQuery && queryKeys.dashboard.idOf(previousQuery.queryKey) === id ? previousData : undefined,
    select: (options) => (needed && Object.keys(options).length > 0 ? options : undefined),
  })
}

const querySettled = (status: string | undefined) => status === 'success' || status === 'error'

export function dashboardReadyInCache(
  queryClient: QueryClient,
  id: string,
  filterState: FilterState,
): boolean {
  const state = queryClient.getQueryState<DashboardData>(queryKeys.dashboard.data(id, filterState))
  if (!state || !querySettled(state.status)) return false
  if (state.status === 'error' || !state.data) return true
  const filters = state.data.dashboard.filters ?? []
  if (!needsFilterOptionLabels(filters, filterState)) return true
  const scoped = scopedFilterOptionsValues(filters, filterState)
  const matched = findReusableFilterOptions(queryClient, id, filters, scoped)
  return matched?.kind === 'settled' || matched?.kind === 'errored'
}

export function prefetchDashboard(
  queryClient: QueryClient,
  id: string,
  filterState: FilterState = readFilterState(id),
) {
  const query = dashboardQuery(id, filterState)
  void queryClient.prefetchQuery({
    ...query,
    queryFn: ({ signal }) =>
      streamDashboardIntoCache({
        id,
        filterState,
        queryClient,
        queryKey: query.queryKey,
        priority: [],
        hasDisplayedData: false,
        signal,
      }),
    structuralSharing: false,
  })
  void queryClient.prefetchQuery(filterOptionsQuery(id, 'loading', filterState, queryClient))
}
