import type { Day } from '@etlo/calendar'
import { readFilterState } from '~/features/dashboard/dashboard-data'
import {
  metricInUrl,
  readExplore,
  resolveFilterContext,
  urlWithExplore,
  urlWithMetricExplore,
  urlWithoutExplore,
  type ExploreState,
  type FilterRefs,
} from '~/features/explore/explore-state'
import {
  createExploreUrlActions,
  exploreUrlReducer,
  startExploreUrl,
  type ExploreUrlActions,
  type ExploreUrlState,
} from '~/features/explore/explore-url-reducer'
import type { RowsBehindTarget } from '~/features/explore/rows-behind'
import { useEffectStore, useStore } from '~/lib/effect-store'
import type { DashboardFilter, ExplorePoint } from '~/lib/engine'

export type { ExploreUrlActions }

function openingCut(
  target: RowsBehindTarget,
  widgetId: string,
  widgetBreakdown: string | null,
  openingPoint: ExplorePoint | undefined,
): { cut: ExploreState; unreadable: string[] } {
  const initialFilters = target.kind === 'dashboard' ? readFilterState(target.dashboardId) : {}
  const linked = readExplore(window.location.search, initialFilters, widgetBreakdown)
  const matches = target.kind === 'metric' ? metricInUrl() === target.metricId : linked.widgetId === widgetId
  if (matches) return { cut: linked.state, unreadable: linked.dropped }
  const cut: ExploreState = {
    filters: initialFilters,
    breakdown: widgetBreakdown,
    narrowings: [],
    type: undefined,
    point: openingPoint,
    comparison: null,
    calculation: null,
  }
  return { cut, unreadable: [] }
}

function writeUrl(target: RowsBehindTarget, state: ExploreUrlState) {
  const url =
    target.kind === 'metric'
      ? urlWithMetricExplore(window.location.href, target.metricId, state.cut)
      : urlWithExplore(window.location.href, state.dashboardId, state.widgetId, state.cut)
  window.history.replaceState(window.history.state, '', url)
}

export function useExploreUrl(
  target: RowsBehindTarget,
  widgetId: string,
  widgetBreakdown: string | null,
  openingPoint: ExplorePoint | undefined,
  filters: readonly DashboardFilter[],
  getToday: () => Day,
) {
  const store = useEffectStore(
    exploreUrlReducer,
    (exec) => {
      const { cut, unreadable } = openingCut(target, widgetId, widgetBreakdown, openingPoint)
      const ownerId = target.kind === 'dashboard' ? target.dashboardId : target.metricId
      return startExploreUrl(ownerId, widgetId, cut, unreadable, exec)
    },
    {
      'watch-url': () => {
        writeUrl(target, store.getSnapshot())
        return () => {
          window.history.replaceState(window.history.state, '', urlWithoutExplore(window.location.href))
        }
      },
      'replace-url': (state) => {
        writeUrl(target, state)
        return undefined
      },
    },
  )
  const state = useStore(store)
  const actionsFor = (refs: FilterRefs) =>
    createExploreUrlActions(store, {
      currentFilters: () => store.getSnapshot().cut.filters,
      forFilters: (nextFilters) => {
        const context = resolveFilterContext(filters, nextFilters, getToday(), refs)
        return { nextGrain: context.grain, periodBounded: context.periodBounded }
      },
    })
  return {
    cut: state.cut,
    unreadable: state.unreadable,
    actionsFor,
  }
}
