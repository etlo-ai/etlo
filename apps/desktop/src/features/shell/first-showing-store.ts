import type { QueryClient } from '@tanstack/react-query'
import { agentReady } from '~/features/chat/agent-choices'
import {
  dashboardInUrl,
  dashboardReadyInCache,
  prefetchDashboard,
  readFilterState,
} from '~/features/dashboard/dashboard-data'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { bootScreenStore } from '~/features/shell/boot-screen-store'
import {
  entranceShows,
  firstLoadDone,
  firstShowingReducer,
  type FirstShowing,
  type FirstShowingEvent,
  type Readiness,
} from '~/features/shell/first-showing-reducer'
import { activeEntryOf, hasExplicitUrlView, restoreTabs } from '~/features/shell/tabs-reducer'
import { metricInUrl } from '~/features/explore/explore-state'
import { tableInUrl, viewInUrl } from '~/hooks/workspace-view'
import { scheduleTimeout } from '~/lib/browser'
import type { AgentSettings, AgentSetup, EngineInfo, Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { readStored } from '~/lib/storage'
import { createStore, type ReadableStore } from '~/lib/store'

export const AGENT_WAIT_MS = 3000
export const DASHBOARD_WAIT_MS = 500
export const ENTRANCE_MS = 1300

export type InitialDashboard = { kind: 'none' } | { kind: 'dashboard'; id: string; filterState: FilterState }

export const NO_INITIAL_DASHBOARD: InitialDashboard = { kind: 'none' }

const READINESS_KEYS = new Set<string>([
  queryKeys.overview[0],
  queryKeys.settings[0],
  queryKeys.agentSetup[0],
  queryKeys.engine[0],
  queryKeys.dashboard.all[0],
])

export interface FirstShowingDependencies {
  bootGone: ReadableStore<boolean>
  scheduleTimeout: (callback: () => void, ms: number) => () => void
  prefetch: (queryClient: QueryClient, id: string, filterState: FilterState) => void
  readInitialDashboard: () => InitialDashboard
}

function restoredDashboardId(): string | null {
  const raw = readStored('etlo:workspace-tabs')
  if (!raw) return null
  try {
    const restored = restoreTabs(JSON.parse(raw), undefined)
    const active = restored ? activeEntryOf(restored, (view) => view)?.view : undefined
    return active?.kind === 'dashboard' ? active.id : null
  } catch {
    return null
  }
}

function browserInitialDashboard(): InitialDashboard {
  if (typeof window === 'undefined') return NO_INITIAL_DASHBOARD
  const urlId = dashboardInUrl()
  if (urlId !== null) return { kind: 'dashboard', id: urlId, filterState: readFilterState(urlId) }
  if (hasExplicitUrlView(null, viewInUrl(), tableInUrl(), metricInUrl())) return NO_INITIAL_DASHBOARD
  const savedId = restoredDashboardId()
  return savedId === null
    ? NO_INITIAL_DASHBOARD
    : { kind: 'dashboard', id: savedId, filterState: readFilterState(savedId) }
}

function browserFirstShowingDependencies(): FirstShowingDependencies {
  return {
    bootGone: bootScreenStore,
    scheduleTimeout,
    prefetch: prefetchDashboard,
    readInitialDashboard: browserInitialDashboard,
  }
}

function cachedAgentReady(queryClient: QueryClient): boolean | undefined {
  const settings = queryClient.getQueryState<AgentSettings>(queryKeys.settings)
  const setup = queryClient.getQueryState<AgentSetup>(queryKeys.agentSetup)
  if (settings?.status === 'error' || setup?.status === 'error') return true
  return agentReady(settings?.data, setup?.data)
}

function agentSettled(queryClient: QueryClient): boolean {
  const engine = queryClient.getQueryState<EngineInfo>(queryKeys.engine)
  if (engine?.status === 'error') return true
  const ready = cachedAgentReady(queryClient)
  if (ready === false) return true
  return ready === true && engine?.data !== undefined
}

export function dashboardSettled(
  queryClient: QueryClient,
  overview: Overview | undefined,
  initialDashboard: InitialDashboard,
): boolean {
  if (initialDashboard.kind === 'none') return true
  if (overview && !overview.dashboards.some((dashboard) => dashboard.id === initialDashboard.id)) return true
  return dashboardReadyInCache(queryClient, initialDashboard.id, initialDashboard.filterState)
}

export function readinessFromQueryClient(
  queryClient: QueryClient,
  initialDashboard: InitialDashboard = NO_INITIAL_DASHBOARD,
): Readiness {
  const overview = queryClient.getQueryState<Overview>(queryKeys.overview)?.data
  return {
    workspaceReady: overview !== undefined,
    agentReady: agentSettled(queryClient),
    dashboardReady: dashboardSettled(queryClient, overview, initialDashboard),
  }
}

function createManagedTimer(scheduleTimeout: FirstShowingDependencies['scheduleTimeout']) {
  let cancel: (() => void) | undefined
  return {
    sync(active: boolean, ms: number, onFire: () => void) {
      if (active && !cancel) {
        cancel = scheduleTimeout(() => {
          cancel = undefined
          onFire()
        }, ms)
      } else if (!active && cancel) {
        cancel()
        cancel = undefined
      }
    },
    clear() {
      cancel?.()
      cancel = undefined
    },
  }
}

export function createFirstShowingStore(
  dependencies: FirstShowingDependencies = browserFirstShowingDependencies(),
) {
  let readiness: Readiness = { workspaceReady: false, agentReady: false, dashboardReady: true }
  let initialDashboard: InitialDashboard | undefined
  const agentWait = createManagedTimer(dependencies.scheduleTimeout)
  const dashboardWait = createManagedTimer(dependencies.scheduleTimeout)
  const entrance = createManagedTimer(dependencies.scheduleTimeout)
  let watchers = 0
  let stopBootWatch: (() => void) | undefined

  function resolvedInitialDashboard(): InitialDashboard {
    initialDashboard ??= dependencies.readInitialDashboard()
    return initialDashboard
  }

  function cancelTimers() {
    agentWait.clear()
    dashboardWait.clear()
    entrance.clear()
  }

  return createStore<
    FirstShowing,
    {
      reportReadiness: (next: Readiness) => void
      initialDashboard: () => InitialDashboard
      watchQueryClient: (queryClient: QueryClient) => () => void
    }
  >('loading', (read, publish) => {
    function dispatch(event: FirstShowingEvent) {
      publish(firstShowingReducer(read(), event))
      syncTimers()
    }

    function syncTimers() {
      const state = read()
      const loaded = firstLoadDone(state, readiness)
      const waitingOnAgent = readiness.workspaceReady && !readiness.agentReady && !loaded
      const waitingOnDashboard =
        readiness.workspaceReady && readiness.agentReady && !readiness.dashboardReady && !loaded
      const entering = entranceShows(state, readiness, dependencies.bootGone.getSnapshot())
      agentWait.sync(waitingOnAgent, AGENT_WAIT_MS, () => dispatch({ type: 'agent-wait-ran-out' }))
      dashboardWait.sync(waitingOnDashboard, DASHBOARD_WAIT_MS, () =>
        dispatch({ type: 'dashboard-wait-ran-out' }),
      )
      entrance.sync(entering, ENTRANCE_MS, () => dispatch({ type: 'entrance-ran' }))
    }

    function reportReadiness(next: Readiness) {
      readiness = next
      dispatch({ type: 'readiness-shown', ...next })
    }

    return {
      reportReadiness,
      initialDashboard: resolvedInitialDashboard,
      watchQueryClient: (queryClient) => {
        if (watchers === 0) stopBootWatch = dependencies.bootGone.subscribe(syncTimers)
        watchers += 1
        const bootDashboard = resolvedInitialDashboard()
        if (read() === 'loading' && bootDashboard.kind === 'dashboard') {
          dependencies.prefetch(queryClient, bootDashboard.id, bootDashboard.filterState)
        }
        const sync = () => reportReadiness(readinessFromQueryClient(queryClient, bootDashboard))
        const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
          const rootKey = event.query.queryKey[0]
          if (typeof rootKey === 'string' && READINESS_KEYS.has(rootKey)) sync()
        })
        sync()
        return () => {
          unsubscribe()
          watchers = Math.max(0, watchers - 1)
          if (watchers === 0) {
            stopBootWatch?.()
            stopBootWatch = undefined
            cancelTimers()
          }
        }
      },
    }
  })
}

export const firstShowingStore = createFirstShowingStore()
