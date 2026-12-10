import type { QueryClient } from '@tanstack/react-query'
import {
  dashboardReadyInCache,
  prefetchDashboard,
  readFilterState,
} from '~/features/dashboard/dashboard-data'
import {
  dashboardSwitchReducer,
  type DashboardSwitchState,
} from '~/features/dashboard/dashboard-switch-reducer'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { scheduleTimeout } from '~/lib/browser'
import { createEffectStore } from '~/lib/effect-store'
import { queryKeys } from '~/lib/query-keys'

export const SKELETON_DELAY_MS = 150

export interface DashboardSwitchDependencies {
  readFilterState: (id: string) => FilterState
  prefetch: (queryClient: QueryClient, id: string, filterState: FilterState) => void
  scheduleTimeout: (callback: () => void, ms: number) => () => void
}

function browserDashboardSwitchDependencies(): DashboardSwitchDependencies {
  return {
    readFilterState,
    prefetch: prefetchDashboard,
    scheduleTimeout,
  }
}

export function createDashboardSwitchStore(
  dependencies: DashboardSwitchDependencies = browserDashboardSwitchDependencies(),
) {
  let cancelWait: (() => void) | undefined
  let activeContext: { filterState: FilterState; queryClient: QueryClient } | undefined

  function clearWait() {
    cancelWait?.()
    cancelWait = undefined
  }

  const store = createEffectStore(dashboardSwitchReducer, (): DashboardSwitchState => ({ kind: 'idle' }), {
    'cancel-wait': () => {
      clearWait()
      return undefined
    },
    'wait-for-target': (_state, effect, dispatch) => {
      clearWait()
      const context = activeContext
      if (!context) return undefined
      const { filterState, queryClient } = context
      dependencies.prefetch(queryClient, effect.id, filterState)
      const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.query.queryKey[0] !== queryKeys.dashboard.all[0]) return
        if (dashboardReadyInCache(queryClient, effect.id, filterState)) {
          dispatch({ type: 'target-ready', id: effect.id })
        }
      })
      const cancelTimeout = dependencies.scheduleTimeout(
        () => dispatch({ type: 'wait-ran-out', id: effect.id }),
        SKELETON_DELAY_MS,
      )
      cancelWait = () => {
        cancelTimeout()
        unsubscribe()
      }
      return undefined
    },
  })

  return {
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    viewChanged(
      nextDashboardId: string | null,
      previousDashboardId: string | null,
      queryClient: QueryClient,
    ) {
      if (nextDashboardId === null) {
        activeContext = undefined
        store.dispatch({ type: 'dashboard-left' })
        return
      }
      const filterState = dependencies.readFilterState(nextDashboardId)
      const ready = dashboardReadyInCache(queryClient, nextDashboardId, filterState)
      activeContext = { filterState, queryClient }
      store.dispatch({ type: 'dashboard-opened', id: nextDashboardId, fromId: previousDashboardId, ready })
    },
    dispose() {
      activeContext = undefined
      store.dispatch({ type: 'dashboard-left' })
    },
  }
}

export const dashboardSwitchStore = createDashboardSwitchStore()
