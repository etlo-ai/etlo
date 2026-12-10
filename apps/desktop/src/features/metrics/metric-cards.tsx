import { GroupLabel } from '~/components/group-label'
import { Card } from '~/components/ui/card'
import {
  categoryColor,
  formatMetricValue,
  groupCardsByCategory,
  isDerivedMetricDef,
  metricTimeOf,
} from '~/features/metrics/metrics-model'
import {
  CARD_BUTTON,
  CategoryDot,
  DerivedBadge,
  MetricDelta,
  MetricSpark,
  PulseSkeleton,
  TargetNote,
} from '~/features/metrics/metric-visuals'
import { useMetricPulse } from '~/features/metrics/use-metric-pulse'
import type { MetricCatalog, MetricDef, MetricTimeInfo } from '~/lib/engine'

function MetricScoreCard({
  metric,
  time,
  color,
  onOpen,
}: {
  metric: MetricDef
  time: MetricTimeInfo
  color: string
  onOpen: () => void
}) {
  const { pulse, pending, showSkeleton, error, hasTime } = useMetricPulse(metric, time)
  return (
    <Card
      render={<button type="button" aria-label={metric.label} onClick={onOpen} />}
      className={CARD_BUTTON}
    >
      <span data-slot="card-content" className="flex flex-col gap-3 px-(--card-spacing)">
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-ui">
            <CategoryDot color={color} />
            <span className="truncate">{metric.label}</span>
            {isDerivedMetricDef(metric) && <DerivedBadge compact />}
          </span>
          <TargetNote metric={metric} pulse={pulse} hasTime={hasTime} />
        </span>
        {pending ? (
          <PulseSkeleton show={showSkeleton} className="h-8 w-28" />
        ) : error ? (
          <span className="text-destructive-foreground flex h-8 items-center text-xs">
            Couldn't load this metric
          </span>
        ) : (
          <span className="flex items-baseline gap-2">
            <span className="font-heading text-2xl font-semibold tracking-[-0.01em] tabular-nums">
              {formatMetricValue(metric, pulse.value, true)}
            </span>
            <MetricDelta metric={metric} pulse={pulse} />
          </span>
        )}
        <MetricSpark
          metric={metric}
          pulse={pulse}
          pending={pending}
          showSkeleton={showSkeleton}
          hasTime={hasTime}
          color={color}
          heightPx={36}
        />
      </span>
    </Card>
  )
}

export function MetricCards({
  metrics,
  catalog,
  categories,
  activeCategory,
  onOpenMetric,
}: {
  metrics: readonly MetricDef[]
  catalog: MetricCatalog
  categories: readonly string[]
  activeCategory: string
  onOpenMetric: (metricId: string) => void
}) {
  const groups = groupCardsByCategory(metrics, categories, activeCategory)
  return (
    <div className="flex flex-col gap-6">
      {groups.map((group) => (
        <div key={group.label || '__all__'} className="flex flex-col gap-3">
          {group.label !== '' && (
            <div className="flex items-center gap-1.5">
              <CategoryDot color={categoryColor(categories, group.category ?? undefined)} />
              <GroupLabel as="h3" count={group.metrics.length}>
                {group.label}
              </GroupLabel>
            </div>
          )}
          <div className="grid grid-cols-[repeat(auto-fill,minmax(18rem,1fr))] gap-3">
            {group.metrics.map((metric) => (
              <MetricScoreCard
                key={metric.id}
                metric={metric}
                time={metricTimeOf(catalog, metric.id)}
                color={categoryColor(categories, metric.category)}
                onOpen={() => onOpenMetric(metric.id)}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
