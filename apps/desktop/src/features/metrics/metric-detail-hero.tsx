import { Card, CardContent } from '~/components/ui/card'
import { dateLabel } from '~/features/dashboard/filters/filter-reading'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { ChartWidget } from '~/features/dashboard/widgets/widget-charts'
import { formatMetricValue, targetProgress, type MetricPulseData } from '~/features/metrics/metrics-model'
import { MetricDelta, metricChange, PulseSkeleton } from '~/features/metrics/metric-visuals'
import { useMetricPulse } from '~/features/metrics/use-metric-pulse'
import { cn } from '~/lib/cn'
import type { Grain, MetricDef, MetricTimeInfo, WidgetDef } from '~/lib/engine'

const GRAIN_NOTE: Record<Grain, string> = {
  day: 'daily',
  week: 'weekly',
  month: 'monthly',
  quarter: 'quarterly',
  year: 'yearly',
}

function heroReferenceLines(metric: MetricDef, grain: Grain | null): WidgetDef['referenceLines'] | undefined {
  const target = metric.target
  if (target === undefined) return undefined
  if (grain !== 'month' && metric.format !== 'percent') return undefined
  return [{ value: target, label: `Target ${formatMetricValue(metric, target, true)}` }]
}

function buildHeroChartWidget(metric: MetricDef, colorToken: string | null, grain: Grain | null): WidgetDef {
  return {
    id: `metric-detail-${metric.id}`,
    title: metric.label,
    type: 'line',
    x: 'period',
    y: 'value',
    format: metric.format,
    decimals: metric.decimals,
    compact: metric.compact,
    unit: metric.unit,
    lowerIsBetter: metric.lowerIsBetter,
    referenceLines: heroReferenceLines(metric, grain),
    columns: {
      value: {
        label: metric.label,
        color: colorToken ?? 'chart-1',
        format: metric.format,
        decimals: metric.decimals,
        compact: metric.compact,
        unit: metric.unit,
      },
    },
  }
}

function buildHeroChartResult(pulse: MetricPulseData): Result {
  return {
    columns: [
      { name: 'period', type: 'DATE', kind: 'date' },
      { name: 'value', type: 'DOUBLE', kind: 'number' },
    ],
    rows: pulse.completeBucketSeries.map((value, index) => ({
      period: pulse.seriesPeriods[index],
      value,
    })),
  }
}

function HeroTargetSummary({
  metric,
  pulse,
  hasTime,
}: {
  metric: MetricDef
  pulse: MetricPulseData
  hasTime: boolean
}) {
  const progress = targetProgress(metric, pulse, hasTime)
  if (!progress || metric.target === undefined) return null
  return (
    <>
      <span aria-hidden className="text-faint-foreground">
        ·
      </span>
      <span className={cn('tabular-nums', progress.hit && 'text-success-foreground')}>
        {hasTime ? 'Last month ' : ''}
        {Math.round(progress.share * 100)}% of {formatMetricValue(metric, metric.target, true)} target
      </span>
    </>
  )
}

function HeroChartBody({
  metric,
  pulse,
  pending,
  showSkeleton,
  error,
  hasTime,
  colorToken,
}: {
  metric: MetricDef
  pulse: MetricPulseData
  pending: boolean
  showSkeleton: boolean
  error: Error | null
  hasTime: boolean
  colorToken: string | null
}) {
  if (error) {
    return <p className="text-destructive-foreground text-xs">Couldn't load this metric: {error.message}</p>
  }
  if (!hasTime) {
    return <p className="text-muted-foreground text-xs">No time column — showing overall value.</p>
  }
  if (pending) {
    return <PulseSkeleton show={showSkeleton} className="h-56 w-full" />
  }
  if (pulse.completeBucketSeries.length < 2) {
    return <p className="text-muted-foreground text-xs">Not enough periods in this range to plot a trend.</p>
  }
  return (
    <div className="h-56">
      <ChartWidget
        widget={buildHeroChartWidget(metric, colorToken, pulse.seriesGrain)}
        result={buildHeroChartResult(pulse)}
        grain={pulse.seriesGrain}
      />
    </div>
  )
}

export function HeroPulseCard({
  metric,
  time,
  colorToken,
  period,
}: {
  metric: MetricDef
  time: MetricTimeInfo
  colorToken: string | null
  period: string
}) {
  const { pulse, pending, showSkeleton, error, hasTime, usedCoarserGrain } = useMetricPulse(metric, time)
  const grainSuffix = usedCoarserGrain && pulse.seriesGrain ? ` · ${GRAIN_NOTE[pulse.seriesGrain]}` : ''
  const periodLabel = hasTime ? `${dateLabel(period)}${grainSuffix}` : 'All time'
  const compared = hasTime && period !== 'all_time' && metricChange(metric, pulse) !== null

  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {pending ? (
            <PulseSkeleton show={showSkeleton} className="h-8 w-36" />
          ) : (
            <div className="flex flex-wrap items-baseline gap-3">
              <span className="font-heading text-2xl font-semibold tracking-[-0.01em] tabular-nums">
                {formatMetricValue(metric, pulse.value)}
              </span>
              {compared && (
                <span className="inline-flex items-baseline gap-1.5">
                  <MetricDelta metric={metric} pulse={pulse} />
                  <span className="text-muted-foreground text-xs">vs previous period</span>
                </span>
              )}
            </div>
          )}
          <span className="text-muted-foreground flex flex-wrap items-center gap-1.5 text-xs">
            <span>{periodLabel}</span>
            {!pending && <HeroTargetSummary metric={metric} pulse={pulse} hasTime={hasTime} />}
          </span>
        </div>
        <HeroChartBody
          metric={metric}
          pulse={pulse}
          pending={pending}
          showSkeleton={showSkeleton}
          error={error}
          hasTime={hasTime}
          colorToken={colorToken}
        />
      </CardContent>
    </Card>
  )
}
