import type { Day, Grain } from '@etlo/calendar'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useProjectToday } from '~/features/dashboard/filters/project-today'
import {
  coarserDefaultGrain,
  extractNumericSeries,
  metricHasTime,
  needsCoarserSeries,
  sparkGrainForPeriod,
  type MetricPulseData,
} from '~/features/metrics/metrics-model'
import {
  METRICS_SKELETON_DELAY_MS,
  metricSeriesQuery,
  metricTargetQuery,
  metricTotalQuery,
} from '~/features/metrics/metrics-queries'
import { metricsViewStore } from '~/features/metrics/metrics-store'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { useSelector } from '~/lib/effect-store'
import type { MetricDef, MetricTimeInfo } from '~/lib/engine'

function firstValue(rows: readonly Record<string, unknown>[] | undefined): number | null {
  const value = rows?.[0]?.value
  return typeof value === 'number' ? value : null
}

interface PulseAssembly {
  total:
    | {
        rows?: readonly Record<string, unknown>[]
        comparisonRows?: readonly Record<string, unknown>[]
        sql?: string
      }
    | undefined
  seriesRows: readonly Record<string, unknown>[] | undefined
  lastMonthRows: readonly Record<string, unknown>[] | undefined
  hasTime: boolean
  grain: Grain
  today: Day
}

function buildPulseData(input: PulseAssembly): MetricPulseData {
  const bucketed = input.hasTime
    ? extractNumericSeries(input.seriesRows ?? [], input.grain, input.today)
    : { values: [], periods: [] }
  return {
    value: firstValue(input.total?.rows),
    previous: firstValue(input.total?.comparisonRows),
    completeBucketSeries: bucketed.values,
    seriesPeriods: bucketed.periods,
    seriesGrain: input.hasTime ? input.grain : null,
    lastMonth: firstValue(input.lastMonthRows),
    sql: input.total?.sql ?? null,
  }
}

export interface MetricPulseResult {
  pulse: MetricPulseData
  pending: boolean
  showSkeleton: boolean
  error: Error | null
  hasTime: boolean
  usedCoarserGrain: boolean
}

interface SeriesQueryState {
  data?: { rows?: readonly Record<string, unknown>[]; grain?: Grain | null }
  isPending: boolean
  isPlaceholderData: boolean
  error: Error | null
}

function coarserSeriesState(
  series: SeriesQueryState,
  coarser: SeriesQueryState,
  defaultGrain: Grain,
  coarserEnabled: boolean,
) {
  return {
    grain: coarser.data?.grain ?? defaultGrain,
    rows: coarser.data?.rows,
    pending: series.isPending || (coarserEnabled && coarser.isPending),
    error: series.error ?? (coarserEnabled ? coarser.error : null),
  }
}

function pickActiveSeries(
  series: SeriesQueryState,
  coarser: SeriesQueryState,
  baseGrain: Grain,
  fallbackGrain: Grain | null,
  showingCoarser: boolean,
  coarserEnabled: boolean,
) {
  if (showingCoarser) {
    return coarserSeriesState(series, coarser, fallbackGrain ?? baseGrain, coarserEnabled)
  }
  return {
    grain: series.data?.grain ?? baseGrain,
    rows: series.data?.rows,
    pending: series.isPending,
    error: series.error,
  }
}

function shouldShowCoarserSeries(
  seriesNeedsCoarser: boolean,
  series: SeriesQueryState,
  coarser: SeriesQueryState,
) {
  if (!seriesNeedsCoarser) return false
  if (!series.isPlaceholderData) return true
  return coarser.data !== undefined
}

function assemblePulseResult(
  total: {
    data?: PulseAssembly['total']
    isPending: boolean
    error: Error | null
  },
  active: ReturnType<typeof pickActiveSeries>,
  lastMonthRows: readonly Record<string, unknown>[] | undefined,
  hasTime: boolean,
  today: Day,
  usedCoarserGrain: boolean,
  showSkeleton: boolean,
): MetricPulseResult {
  const pulse = buildPulseData({
    total: total.data,
    seriesRows: active.rows,
    lastMonthRows,
    hasTime,
    grain: active.grain,
    today,
  })
  return {
    pulse,
    pending: total.isPending || (hasTime && active.pending),
    showSkeleton,
    error: total.error ?? (hasTime ? active.error : null),
    hasTime,
    usedCoarserGrain,
  }
}

export function useMetricPulse(metric: MetricDef, time: MetricTimeInfo): MetricPulseResult {
  const period = useSelector(metricsViewStore, (state) => state.period)
  const today = useProjectToday()
  const hasTime = metricHasTime(time)
  const baseGrain = sparkGrainForPeriod(period, today)
  const fallbackGrain = coarserDefaultGrain(baseGrain, metric.defaultGrain)

  const total = useQuery({
    ...metricTotalQuery(metric.id, period, hasTime),
    placeholderData: keepPreviousData,
  })
  const series = useQuery({
    ...metricSeriesQuery(metric.id, period, baseGrain),
    enabled: hasTime,
    placeholderData: keepPreviousData,
  })
  const seriesNeedsCoarser =
    hasTime &&
    fallbackGrain !== null &&
    needsCoarserSeries(series.data?.rows, baseGrain, today, metric.defaultGrain)
  const useFallback = seriesNeedsCoarser && !series.isPlaceholderData
  const coarser = useQuery({
    ...metricSeriesQuery(metric.id, period, fallbackGrain),
    enabled: useFallback,
    placeholderData: keepPreviousData,
  })
  const lastMonth = useQuery({
    ...metricTargetQuery(metric.id),
    enabled: hasTime && metric.target !== undefined,
  })

  const showingCoarser = shouldShowCoarserSeries(seriesNeedsCoarser, series, coarser)
  const active = pickActiveSeries(series, coarser, baseGrain, fallbackGrain, showingCoarser, useFallback)
  const pending = total.isPending || (hasTime && active.pending)
  const showSkeleton = useDelayedFlag(pending, METRICS_SKELETON_DELAY_MS)
  return assemblePulseResult(
    total,
    active,
    lastMonth.data?.rows,
    hasTime,
    today,
    showingCoarser,
    showSkeleton,
  )
}
