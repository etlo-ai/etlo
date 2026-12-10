import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { adaptCalculationForGrain, type ExploreState } from '~/features/explore/explore-state'
import type { Exec } from '~/lib/effect-store'
import type {
  ExploreCalculation,
  ExploreComparison,
  ExploreNarrowing,
  ExplorePoint,
  FilterValue,
  Grain,
  WidgetType,
} from '~/lib/engine'

export interface ExploreUrlState {
  dashboardId: string
  widgetId: string
  cut: ExploreState
  suspendedComparison: ExploreComparison | null
  unreadable: string[]
}

export interface FilterTransition {
  nextGrain: Grain | null
  periodBounded: boolean | null
}

export type ExploreUrlEvent =
  | { type: 'filters-replaced'; filters: FilterState; transition?: FilterTransition }
  | { type: 'filter-applied'; filterId: string; value: FilterValue; transition?: FilterTransition }
  | { type: 'filters-drilled'; values: FilterState; transition?: FilterTransition }
  | { type: 'breakdown-picked'; breakdown: string | null; periodBounded?: boolean }
  | { type: 'comparison-picked'; comparison: ExploreComparison | null }
  | { type: 'calculation-picked'; calculation: ExploreCalculation | null }
  | { type: 'narrowing-kept'; narrowing: ExploreNarrowing }
  | { type: 'narrowing-removed'; column: string }
  | { type: 'type-picked'; chartType: WidgetType }
  | { type: 'point-opened'; point: ExplorePoint }
  | { type: 'point-closed' }
  | { type: 'stale-parts-dismissed'; settled: ExploreState }

export type ExploreUrlEffect = { type: 'watch-url' } | { type: 'replace-url' }

export function startExploreUrl(
  dashboardId: string,
  widgetId: string,
  cut: ExploreState,
  unreadable: string[],
  exec: Exec<ExploreUrlEffect>,
): ExploreUrlState {
  exec({ type: 'watch-url' })
  return { dashboardId, widgetId, cut, suspendedComparison: null, unreadable }
}

const sameColumn = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

function withoutNarrowing(narrowings: ExploreNarrowing[], column: string) {
  return narrowings.filter((narrowing) => !sameColumn(narrowing.column, column))
}

function transitionComparison(
  active: ExploreComparison | null,
  suspended: ExploreComparison | null,
  blocked: boolean,
): { comparison: ExploreComparison | null; suspendedComparison: ExploreComparison | null } {
  if (blocked) {
    return { comparison: null, suspendedComparison: active ?? suspended }
  }
  if (active === null && suspended !== null) {
    return { comparison: suspended, suspendedComparison: null }
  }
  return { comparison: active, suspendedComparison: suspended }
}

function applyFilterTransition(
  state: ExploreUrlState,
  filters: FilterState,
  transition: FilterTransition | undefined,
): { cut: ExploreState; suspendedComparison: ExploreComparison | null } {
  const calculation =
    transition === undefined
      ? state.cut.calculation
      : adaptCalculationForGrain(state.cut.calculation, transition.nextGrain)
  const blocked = state.cut.breakdown !== null || transition?.periodBounded === false
  const nextComp =
    transition === undefined || transition.periodBounded === null
      ? { comparison: state.cut.comparison, suspendedComparison: state.suspendedComparison }
      : transitionComparison(state.cut.comparison, state.suspendedComparison, blocked)
  return {
    cut: { ...state.cut, filters, calculation, comparison: nextComp.comparison, point: undefined },
    suspendedComparison: nextComp.suspendedComparison,
  }
}

function applyBreakdownTransition(
  state: ExploreUrlState,
  breakdown: string | null,
  periodBounded: boolean | undefined,
): { cut: ExploreState; suspendedComparison: ExploreComparison | null } {
  const blocked = breakdown !== null || periodBounded === false
  const nextComp = transitionComparison(state.cut.comparison, state.suspendedComparison, blocked)
  return {
    cut: { ...state.cut, breakdown, comparison: nextComp.comparison, point: undefined },
    suspendedComparison: nextComp.suspendedComparison,
  }
}

function nextState(
  state: ExploreUrlState,
  event: ExploreUrlEvent,
): { cut: ExploreState; suspendedComparison: ExploreComparison | null } {
  const { cut, suspendedComparison } = state
  switch (event.type) {
    case 'filters-replaced':
      return applyFilterTransition(state, event.filters, event.transition)
    case 'filter-applied':
      return applyFilterTransition(state, { ...cut.filters, [event.filterId]: event.value }, event.transition)
    case 'filters-drilled':
      return applyFilterTransition(state, { ...cut.filters, ...event.values }, event.transition)
    case 'breakdown-picked':
      return applyBreakdownTransition(state, event.breakdown, event.periodBounded)
    case 'comparison-picked':
      return {
        cut: { ...cut, comparison: event.comparison, point: undefined },
        suspendedComparison: null,
      }
    case 'calculation-picked':
      return {
        cut: { ...cut, calculation: event.calculation, point: undefined },
        suspendedComparison,
      }
    case 'narrowing-kept':
      return {
        cut: {
          ...cut,
          narrowings: [...withoutNarrowing(cut.narrowings, event.narrowing.column), event.narrowing],
          point: undefined,
        },
        suspendedComparison,
      }
    case 'narrowing-removed':
      return {
        cut: { ...cut, narrowings: withoutNarrowing(cut.narrowings, event.column) },
        suspendedComparison,
      }
    case 'type-picked':
      return { cut: { ...cut, type: event.chartType }, suspendedComparison }
    case 'point-opened':
      return { cut: { ...cut, point: event.point }, suspendedComparison }
    case 'point-closed':
      return { cut: { ...cut, point: undefined }, suspendedComparison }
    case 'stale-parts-dismissed':
      return { cut: event.settled, suspendedComparison: null }
  }
}

export interface ExploreTransitionResolver {
  forFilters: (filters: FilterState) => FilterTransition
  currentFilters: () => FilterState
}

export function createExploreUrlActions(
  store: { dispatch: (event: ExploreUrlEvent) => void },
  resolver?: ExploreTransitionResolver,
) {
  const transitionOf = (filters: FilterState): FilterTransition | undefined => resolver?.forFilters(filters)
  return {
    replaceFilters: (filters: FilterState) =>
      store.dispatch({ type: 'filters-replaced', filters, transition: transitionOf(filters) }),
    applyFilter: (filterId: string, value: FilterValue) => {
      const nextFilters = { ...resolver?.currentFilters(), [filterId]: value }
      store.dispatch({ type: 'filter-applied', filterId, value, transition: transitionOf(nextFilters) })
    },
    drillInto: (values: FilterState) => {
      const nextFilters = { ...resolver?.currentFilters(), ...values }
      store.dispatch({ type: 'filters-drilled', values, transition: transitionOf(nextFilters) })
    },
    pickBreakdown: (breakdown: string | null) => {
      const current = resolver?.currentFilters()
      const bounded = current ? resolver?.forFilters(current).periodBounded : null
      store.dispatch({
        type: 'breakdown-picked',
        breakdown,
        ...(bounded === null || bounded === undefined ? {} : { periodBounded: bounded }),
      })
    },
    pickComparison: (comparison: ExploreComparison | null) =>
      store.dispatch({ type: 'comparison-picked', comparison }),
    pickCalculation: (calculation: ExploreCalculation | null) =>
      store.dispatch({ type: 'calculation-picked', calculation }),
    keepOnly: (narrowing: ExploreNarrowing) => store.dispatch({ type: 'narrowing-kept', narrowing }),
    removeNarrowing: (column: string) => store.dispatch({ type: 'narrowing-removed', column }),
    pickType: (chartType: WidgetType) => store.dispatch({ type: 'type-picked', chartType }),
    openPoint: (point: ExplorePoint) => store.dispatch({ type: 'point-opened', point }),
    closePoint: () => store.dispatch({ type: 'point-closed' }),
    dismissStaleParts: (settled: ExploreState) => store.dispatch({ type: 'stale-parts-dismissed', settled }),
  }
}

export type ExploreUrlActions = ReturnType<typeof createExploreUrlActions>

export function exploreUrlReducer(
  state: ExploreUrlState,
  event: ExploreUrlEvent,
  exec: Exec<ExploreUrlEffect>,
): ExploreUrlState {
  const unreadable = event.type === 'stale-parts-dismissed' ? [] : state.unreadable
  exec({ type: 'replace-url' })
  const updated = nextState(state, event)
  return { ...state, cut: updated.cut, suspendedComparison: updated.suspendedComparison, unreadable }
}
