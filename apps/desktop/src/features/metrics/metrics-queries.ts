import { UTC, type Day, type Grain, type Timezone } from '@etlo/calendar'
import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { projectToday } from '~/features/dashboard/filters/project-today'
import {
  coarserDefaultGrain,
  metricHasTime,
  metricTimeOf,
  needsCoarserSeries,
  sparkGrainForPeriod,
} from '~/features/metrics/metrics-model'
import { metricsViewStore } from '~/features/metrics/metrics-store'
import { client, type MetricCatalog, type MetricDef, type MetricTimeInfo } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { preloadWorkspaceView } from '~/workspace-content'

export const METRICS_SKELETON_DELAY_MS = 150
const MAX_PREFETCHED_METRICS = 24
const INITIAL_METRIC_EXPLORE_CUT = { filters: {}, narrowings: [] }

function totalQueryInput(period: string, hasTime: boolean) {
  if (!hasTime) return { period: 'all_time', grain: null }
  if (period === 'all_time') return { period, grain: null }
  return { period, grain: null, compare: 'previous' as const }
}

export function metricsCatalogQuery() {
  return queryOptions({
    queryKey: queryKeys.metrics.list,
    queryFn: client.metrics.list,
  })
}

export function projectTimezoneQuery() {
  return queryOptions({
    queryKey: queryKeys.projectTimezone,
    queryFn: client.projectTimezone.get,
  })
}

export function metricTotalQuery(metricId: string, period: string, hasTime: boolean) {
  const queryPeriod = hasTime ? period : 'all_time'
  return queryOptions({
    queryKey: queryKeys.metrics.pulse(metricId, 'total', queryPeriod),
    queryFn: () => client.metrics.query(metricId, totalQueryInput(period, hasTime)),
    retry: false,
  })
}

export function metricSeriesQuery(metricId: string, period: string, grain: Grain | null) {
  return queryOptions({
    queryKey: queryKeys.metrics.pulse(metricId, 'series', period, grain),
    queryFn: () => client.metrics.query(metricId, { period, grain }),
    retry: false,
  })
}

export function metricTargetQuery(metricId: string) {
  return queryOptions({
    queryKey: queryKeys.metrics.pulse(metricId, 'target', 'last_month'),
    queryFn: () => client.metrics.query(metricId, { period: 'last_month', grain: null }),
    retry: false,
  })
}

export function prefetchMetricPulse(
  queryClient: QueryClient,
  metric: MetricDef,
  time: MetricTimeInfo,
  period: string,
  today: Day,
) {
  const hasTime = metricHasTime(time)
  void queryClient.prefetchQuery(metricTotalQuery(metric.id, period, hasTime))
  if (!hasTime) return
  const baseGrain = sparkGrainForPeriod(period, today)
  const fallbackGrain = coarserDefaultGrain(baseGrain, metric.defaultGrain)
  const seriesQuery = metricSeriesQuery(metric.id, period, baseGrain)
  void queryClient
    .prefetchQuery(seriesQuery)
    .then(() => {
      if (fallbackGrain === null) return
      const result = queryClient.getQueryData(seriesQuery.queryKey)
      if (needsCoarserSeries(result?.rows, baseGrain, today, metric.defaultGrain)) {
        void queryClient.prefetchQuery(metricSeriesQuery(metric.id, period, fallbackGrain))
      }
    })
    .catch(() => {})
  if (metric.target !== undefined) {
    void queryClient.prefetchQuery(metricTargetQuery(metric.id))
  }
}

export function prefetchMetricsCatalogPulses(
  queryClient: QueryClient,
  catalog: MetricCatalog,
  period: string,
  today: Day,
) {
  for (const metric of catalog.metrics.slice(0, MAX_PREFETCHED_METRICS)) {
    prefetchMetricPulse(queryClient, metric, metricTimeOf(catalog, metric.id), period, today)
  }
}

export function prefetchMetricExplore(queryClient: QueryClient, metricId: string) {
  preloadWorkspaceView('explore-metric')
  void queryClient
    .prefetchQuery({
      queryKey: queryKeys.metrics.explore(metricId, INITIAL_METRIC_EXPLORE_CUT),
      queryFn: () => client.metrics.explore(metricId, INITIAL_METRIC_EXPLORE_CUT),
    })
    .catch(() => {})
}

export function prefetchMetrics(queryClient: QueryClient) {
  preloadWorkspaceView('metrics')
  void Promise.all([
    queryClient.prefetchQuery(metricsCatalogQuery()),
    queryClient.prefetchQuery(projectTimezoneQuery()),
  ])
    .then(() => {
      const catalog = queryClient.getQueryData<MetricCatalog>(queryKeys.metrics.list)
      if (!catalog) return
      const timezone = queryClient.getQueryData<{ timezone: Timezone }>(queryKeys.projectTimezone)?.timezone
      const today = projectToday(timezone ?? UTC)
      prefetchMetricsCatalogPulses(queryClient, catalog, metricsViewStore.getSnapshot().period, today)
    })
    .catch(() => {})
}
