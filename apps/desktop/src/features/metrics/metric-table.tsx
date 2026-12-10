import type { KeyboardEvent } from 'react'
import { ArrowDownIcon, ArrowUpIcon, ChevronsUpDownIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { FOCUS_RING } from '~/components/ui/focus'
import { Panel } from '~/components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '~/components/ui/table'
import {
  categoryColor,
  formatMetricValue,
  isDerivedMetricDef,
  metricTimeOf,
  sortMetricsForTable,
  targetProgress,
  type MetricTableSort,
  type TableSortColumn,
} from '~/features/metrics/metrics-model'
import { metricsViewStore } from '~/features/metrics/metrics-store'
import {
  CategoryDot,
  DerivedBadge,
  MetricDelta,
  MetricSpark,
  PulseSkeleton,
} from '~/features/metrics/metric-visuals'
import { useMetricPulse } from '~/features/metrics/use-metric-pulse'
import { cn } from '~/lib/cn'
import { useSelector } from '~/lib/effect-store'
import type { MetricCatalog, MetricDef, MetricTimeInfo } from '~/lib/engine'

function SortableHeader({
  label,
  column,
  sort,
  align = 'left',
}: {
  label: string
  column: TableSortColumn
  sort: MetricTableSort
  align?: 'left' | 'right'
}) {
  const active = sort.column === column
  const ActiveArrow = sort.direction === 'asc' ? ArrowUpIcon : ArrowDownIcon
  return (
    <Button
      type="button"
      variant="plain"
      size="inline"
      onClick={() => metricsViewStore.toggleTableSort(column)}
      className={cn('group/sort', align === 'right' && 'flex-row-reverse')}
    >
      {label}
      {active ? (
        <ActiveArrow />
      ) : (
        <ChevronsUpDownIcon className="opacity-0 group-hover/sort:opacity-100 group-focus-visible/sort:opacity-100" />
      )}
    </Button>
  )
}

function TargetCell({
  metric,
  pulse,
  pending,
  showSkeleton,
  hasTime,
}: {
  metric: MetricDef
  pulse: ReturnType<typeof useMetricPulse>['pulse']
  pending: boolean
  showSkeleton: boolean
  hasTime: boolean
}) {
  if (metric.target === undefined) {
    return <span className="text-muted-foreground">—</span>
  }
  if (pending) {
    return <PulseSkeleton show={showSkeleton} className="ml-auto h-4 w-10" />
  }
  const progress = targetProgress(metric, pulse, hasTime)
  if (!progress) return <span className="text-muted-foreground">—</span>
  return (
    <span className={cn('tabular-nums', progress.hit ? 'text-success-foreground' : 'text-muted-foreground')}>
      {Math.round(progress.share * 100)}%
    </span>
  )
}

function MetricTableRow({
  metric,
  time,
  color,
  readerCount,
  showTarget,
  onOpen,
}: {
  metric: MetricDef
  time: MetricTimeInfo
  color: string
  readerCount: number
  showTarget: boolean
  onOpen: () => void
}) {
  const { pulse, pending, showSkeleton, hasTime } = useMetricPulse(metric, time)
  function handleKeyDown(event: KeyboardEvent<HTMLTableRowElement>) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpen()
    }
  }
  return (
    <TableRow
      tabIndex={0}
      aria-label={metric.label}
      onClick={onOpen}
      onKeyDown={handleKeyDown}
      className={cn(FOCUS_RING, 'h-12 ring-inset')}
    >
      <TableCell className="pl-4">
        <span className="flex items-center gap-1.5 text-ui">
          <span className="truncate">{metric.label}</span>
          {isDerivedMetricDef(metric) && <DerivedBadge />}
        </span>
      </TableCell>
      <TableCell className="text-muted-foreground">
        <span className="flex items-center gap-1.5 text-xs">
          <CategoryDot color={color} />
          <span className="truncate">{metric.category ?? 'Uncategorized'}</span>
        </span>
      </TableCell>
      <TableCell className="text-right text-ui tabular-nums">
        {pending ? (
          <PulseSkeleton show={showSkeleton} className="ml-auto h-4 w-16" />
        ) : (
          formatMetricValue(metric, pulse.value, true)
        )}
      </TableCell>
      <TableCell className="w-24 text-right">
        {pending ? (
          <PulseSkeleton show={showSkeleton} className="ml-auto h-4 w-12" />
        ) : (
          <MetricDelta metric={metric} pulse={pulse} />
        )}
      </TableCell>
      {showTarget && (
        <TableCell className="w-20 text-right text-xs">
          <TargetCell
            metric={metric}
            pulse={pulse}
            pending={pending}
            showSkeleton={showSkeleton}
            hasTime={hasTime}
          />
        </TableCell>
      )}
      <TableCell className="w-40 px-4">
        <MetricSpark
          metric={metric}
          pulse={pulse}
          pending={pending}
          showSkeleton={showSkeleton}
          hasTime={hasTime}
          color={color}
          heightPx={24}
          interactive={false}
        />
      </TableCell>
      <TableCell className="text-muted-foreground w-24 pr-4 text-right tabular-nums">
        {readerCount === 0 ? '—' : readerCount}
      </TableCell>
    </TableRow>
  )
}

export function MetricTable({
  metrics,
  catalog,
  categories,
  onOpenMetric,
}: {
  metrics: readonly MetricDef[]
  catalog: MetricCatalog
  categories: readonly string[]
  onOpenMetric: (metricId: string) => void
}) {
  const sort = useSelector(metricsViewStore, (state) => state.tableSort)
  const ordered = sortMetricsForTable(metrics, catalog.readers, sort)
  const showTarget = metrics.some((metric) => metric.target !== undefined)
  return (
    <Panel>
      <Table>
        <TableHeader>
          <TableRow className="bg-subtle">
            <TableHead className="pl-4">
              <SortableHeader label="Metric" column="name" sort={sort} />
            </TableHead>
            <TableHead>
              <SortableHeader label="Category" column="category" sort={sort} />
            </TableHead>
            <TableHead className="text-right">Value</TableHead>
            <TableHead className="text-right">Change</TableHead>
            {showTarget && <TableHead className="text-right">Target</TableHead>}
            <TableHead className="px-4">Trend</TableHead>
            <TableHead className="pr-4 text-right">
              <SortableHeader label="Used by" column="usage" sort={sort} align="right" />
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {ordered.map((metric) => (
            <MetricTableRow
              key={metric.id}
              metric={metric}
              time={metricTimeOf(catalog, metric.id)}
              color={categoryColor(categories, metric.category)}
              readerCount={catalog.readers[metric.id]?.length ?? 0}
              showTarget={showTarget}
              onOpen={() => onOpenMetric(metric.id)}
            />
          ))}
        </TableBody>
      </Table>
    </Panel>
  )
}
