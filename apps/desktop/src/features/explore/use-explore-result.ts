import { keepPreviousData, queryOptions, useQuery } from '@tanstack/react-query'
import {
  ownBreakdown,
  settleExplore,
  type ExploreOffer,
  type ExploreState,
} from '~/features/explore/explore-state'
import type { RowsBehindTarget } from '~/features/explore/rows-behind'
import {
  client,
  type DashboardFilter,
  type ExploreCut,
  type ExploreData,
  type MetricExploreInput,
  type WidgetDef,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

function metricCutOf(cut: ExploreCut, defaultBreakdown: string | null): MetricExploreInput {
  const { widgetId: _widgetId, breakdown, ...rest } = cut
  return breakdown === defaultBreakdown ? rest : { ...rest, breakdown }
}

function exploreQuery(target: RowsBehindTarget, cut: ExploreCut, defaultBreakdown: string | null) {
  if (target.kind === 'metric') {
    const metricCut = metricCutOf(cut, defaultBreakdown)
    return queryOptions<ExploreData>({
      queryKey: queryKeys.metrics.explore(target.metricId, metricCut),
      queryFn: () => client.metrics.explore(target.metricId, metricCut),
    })
  }
  return queryOptions<ExploreData>({
    queryKey: queryKeys.dashboard.explore(target.dashboardId, cut),
    queryFn: () => client.explore(target.dashboardId, cut),
  })
}

const answered = (data: ExploreData | undefined) =>
  data !== undefined && data.widget.error === null ? data : undefined

function requiresProbe(declared: ExploreState): boolean {
  return declared.narrowings.length > 0 || declared.comparison !== null || declared.calculation !== null
}

function buildExploreCut(probeCut: ExploreCut, settledCut: ExploreState): ExploreCut {
  return {
    ...probeCut,
    narrowings: settledCut.narrowings,
    ...(settledCut.comparison !== null ? { comparison: settledCut.comparison } : {}),
    ...(settledCut.calculation !== null ? { calculation: settledCut.calculation } : {}),
  }
}

function availabilityFrom(primary: ExploreData | undefined, fallback: ExploreData | undefined) {
  return {
    comparisonAvailability: primary?.comparisonAvailability ?? fallback?.comparisonAvailability,
    calculationAvailability: primary?.calculationAvailability ?? fallback?.calculationAvailability,
  }
}

function initialExploreOffer(widget: WidgetDef, filters: readonly DashboardFilter[]): ExploreOffer {
  const isMetric = widget.metric !== undefined || (widget.metrics?.length ?? 0) > 0
  return {
    filters,
    breakdowns: isMetric ? undefined : (widget.breakdowns ?? []).map((entry) => entry.column),
    ownBreakdown: isMetric ? (widget.breakdown ?? null) : ownBreakdown(widget),
    rowsColumns: undefined,
    types: undefined,
  }
}

function breakdownColumnsOf(data: ExploreData | undefined): string[] | undefined {
  return data?.breakdowns.map((entry) => entry.column)
}

function resolveExploreError(
  exploredError: Error | null,
  needsProbe: boolean,
  probeError: Error | null,
): Error | null {
  if (exploredError !== null) return exploredError
  return needsProbe ? probeError : null
}

export function useExploreResult(
  target: RowsBehindTarget,
  widget: WidgetDef,
  filters: readonly DashboardFilter[],
  raw: ExploreState,
) {
  const offer = initialExploreOffer(widget, filters)
  const declared = settleExplore(raw, offer).state
  const probeCut: ExploreCut = {
    widgetId: widget.id,
    filters: declared.filters,
    breakdown: declared.breakdown,
    narrowings: [],
  }
  const needsProbe = requiresProbe(declared)
  const probe = useQuery({ ...exploreQuery(target, probeCut, offer.ownBreakdown), enabled: needsProbe })
  const probeData = needsProbe ? answered(probe.data) : undefined
  const rowsColumns = declared.narrowings.length > 0 ? probeData?.rowsColumns : []
  const probeBreakdowns = breakdownColumnsOf(probeData) ?? offer.breakdowns
  const settledCut = settleExplore(raw, {
    ...offer,
    breakdowns: probeBreakdowns,
    rowsColumns,
    ...availabilityFrom(probeData, undefined),
  }).state
  const cut = buildExploreCut(probeCut, settledCut)
  const explored = useQuery({
    ...exploreQuery(target, cut, offer.ownBreakdown),
    enabled: !needsProbe || probe.isFetched,
    placeholderData: keepPreviousData,
  })
  const answeredExplored = answered(explored.data)
  const settled = settleExplore(raw, {
    ...offer,
    breakdowns: breakdownColumnsOf(answeredExplored) ?? probeBreakdowns,
    rowsColumns,
    types: answeredExplored?.types,
    ...availabilityFrom(probeData, answeredExplored),
  })
  const ofThisCut = explored.isPlaceholderData ? undefined : explored.data
  const error = resolveExploreError(explored.error, needsProbe, probe.error)
  return { cut, explored, answered: ofThisCut, settled, error }
}
