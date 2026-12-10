import { DerivedBadge } from '~/features/metrics/metric-visuals'
import type { ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Trash2Icon } from 'lucide-react'
import { AgentIcon } from '~/components/agent-icon'
import { BackButton } from '~/components/back-button'
import { KeyValueRow } from '~/components/key-value-row'
import { PageTitle } from '~/components/page-title'
import { Button } from '~/components/ui/button'
import { CodeBlock, CodeBlockContent, CodeBlockCopyButton, CodeBlockLine } from '~/components/ui/code-block'
import { PageBody } from '~/components/page-body'
import { PageHeader, PageHeaderLeading } from '~/components/ui/page-header'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { DateRangeFilter } from '~/features/dashboard/filters/date-range-filter'
import { useProjectToday } from '~/features/dashboard/filters/project-today'
import { DimensionBadges } from '~/features/metrics/dimension-badges'
import { HeroPulseCard } from '~/features/metrics/metric-detail-hero'
import {
  prefetchMetricExplore,
  prefetchMetricPulse,
  prefetchMetricsCatalogPulses,
} from '~/features/metrics/metrics-queries'
import {
  categoryColorToken,
  DEFAULT_METRICS_PERIOD,
  editMetricPrompt,
  formatMetricValue,
  formatReaderLabel,
  isDerivedMetricDef,
  metricDefinitionSql,
  metricTimeOf,
} from '~/features/metrics/metrics-model'
import { metricsViewStore, type DeleteMetricTarget } from '~/features/metrics/metrics-store'
import { useMetricPulse } from '~/features/metrics/use-metric-pulse'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import { cn } from '~/lib/cn'
import { useSelector } from '~/lib/effect-store'
import type {
  DashboardFilter,
  MetricCatalog,
  MetricDef,
  MetricTimeInfo,
  Overview,
  Reader,
} from '~/lib/engine'
import { formatSql } from '~/lib/format-sql'
import { useKeymap } from '~/lib/keymap'

const PERIOD_FILTER: DashboardFilter = { id: 'period', label: 'Period', type: 'date_range' }

function PanelTitle({ children }: { children: ReactNode }) {
  return <span className="font-heading text-sm font-medium">{children}</span>
}

function DetailPanel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Panel>
      <PanelHeader className="min-h-11">
        <PanelTitle>{title}</PanelTitle>
      </PanelHeader>
      <div className="flex flex-col gap-3 p-4">{children}</div>
    </Panel>
  )
}

function ValueText({ children, mono }: { children: ReactNode; mono?: boolean }) {
  return <span className={cn(mono && 'font-mono text-xs')}>{children}</span>
}

function LinkChip({
  label,
  children,
  mono,
  onClick,
  onWarm,
}: {
  label: string
  children?: ReactNode
  mono?: boolean
  onClick: () => void
  onWarm?: () => void
}) {
  return (
    <Button
      variant="link"
      size="inline"
      aria-label={label}
      onClick={onClick}
      onPointerEnter={onWarm}
      onFocus={onWarm}
      className="max-w-full min-w-0"
    >
      <span className={cn('min-w-0 truncate', mono && 'font-mono text-xs')}>{children ?? label}</span>
    </Button>
  )
}

function LinkGroup({ children }: { children: ReactNode }) {
  return <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">{children}</span>
}

function ModelLink({ model, onOpenTable }: { model: string; onOpenTable: (table: string) => void }) {
  return (
    <LinkChip label={`models.${model}`} mono onClick={() => onOpenTable(`models.${model}`)}>
      models.{model}
    </LinkChip>
  )
}

function EmptyValue({ children = 'None' }: { children?: ReactNode }) {
  return <span className="text-muted-foreground">{children}</span>
}

function DimensionsRow({ dimensions }: { dimensions: readonly string[] }) {
  return (
    <KeyValueRow label="Dimensions">
      {dimensions.length === 0 ? (
        <EmptyValue />
      ) : (
        <DimensionBadges key={dimensions.join('\0')} dimensions={dimensions} />
      )}
    </KeyValueRow>
  )
}

function derivedTimeColumns(
  metric: Extract<MetricDef, { metrics: Record<string, string> }>,
  catalog: MetricCatalog,
  seen = new Set<string>(),
): string[] {
  const columns = new Set<string>()
  for (const id of Object.values(metric.metrics)) {
    if (seen.has(id)) continue
    seen.add(id)
    const legTime = metricTimeOf(catalog, id)
    if (legTime.kind === 'column') {
      columns.add(legTime.column)
      continue
    }
    const leg = catalog.metrics.find((candidate) => candidate.id === id)
    if (leg && isDerivedMetricDef(leg)) {
      for (const column of derivedTimeColumns(leg, catalog, seen)) columns.add(column)
    }
  }
  return [...columns]
}

function DerivedTimeRow({
  metric,
  catalog,
  time,
}: {
  metric: Extract<MetricDef, { metrics: Record<string, string> }>
  catalog: MetricCatalog
  time: MetricTimeInfo
}) {
  const columns = time.kind === 'derived' ? derivedTimeColumns(metric, catalog) : []
  return (
    <KeyValueRow label="Time">
      {columns.length > 0 ? (
        <ValueText mono>{columns.join(', ')}</ValueText>
      ) : time.kind === 'derived' ? (
        <ValueText>From inputs</ValueText>
      ) : (
        <EmptyValue />
      )}
    </KeyValueRow>
  )
}

function DerivedDefinitionRows({
  metric,
  catalog,
  time,
  onOpenTable,
  onWarmMetric,
}: {
  metric: Extract<MetricDef, { metrics: Record<string, string> }>
  catalog: MetricCatalog
  time: MetricTimeInfo
  onOpenTable: (table: string) => void
  onWarmMetric: (metric: MetricDef) => void
}) {
  const leafModels = catalog.leafModels[metric.id] ?? []
  return (
    <>
      <KeyValueRow label="Built from">
        <LinkGroup>
          {Object.values(metric.metrics).map((id) => {
            const leg = catalog.metrics.find((candidate) => candidate.id === id)
            const label = leg?.label ?? id
            return leg ? (
              <LinkChip
                key={id}
                label={label}
                onClick={() => metricsViewStore.navigateMetric(leg.id)}
                onWarm={() => onWarmMetric(leg)}
              />
            ) : (
              <ValueText key={id}>{label}</ValueText>
            )
          })}
        </LinkGroup>
      </KeyValueRow>
      <KeyValueRow label="Formula">
        <ValueText mono>{metric.sql}</ValueText>
      </KeyValueRow>
      <KeyValueRow label="Models">
        {leafModels.length === 0 ? (
          <EmptyValue />
        ) : (
          <LinkGroup>
            {leafModels.map((model) => (
              <ModelLink key={model} model={model} onOpenTable={onOpenTable} />
            ))}
          </LinkGroup>
        )}
      </KeyValueRow>
      <DerivedTimeRow metric={metric} catalog={catalog} time={time} />
    </>
  )
}

function SingleModelDefinitionRows({
  metric,
  time,
  onOpenTable,
}: {
  metric: Exclude<MetricDef, { metrics: Record<string, string> }>
  time: MetricTimeInfo
  onOpenTable: (table: string) => void
}) {
  return (
    <>
      <KeyValueRow label="Model">
        <LinkGroup>
          <ModelLink model={metric.model} onOpenTable={onOpenTable} />
        </LinkGroup>
      </KeyValueRow>
      <KeyValueRow label="Value">
        <ValueText mono>{metric.sql}</ValueText>
      </KeyValueRow>
      <KeyValueRow label="Time">
        {time.kind === 'column' ? (
          <ValueText mono>
            {time.column}
            {metric.timeMode === 'latest' && (
              <span className="text-muted-foreground ms-1.5 font-sans">latest</span>
            )}
          </ValueText>
        ) : (
          <EmptyValue />
        )}
      </KeyValueRow>
      <KeyValueRow label="Filter">
        {metric.rows ? <ValueText mono>{metric.rows}</ValueText> : <EmptyValue />}
      </KeyValueRow>
    </>
  )
}

function DefinitionCard({
  metric,
  catalog,
  time,
  onOpenTable,
  onWarmMetric,
}: {
  metric: MetricDef
  catalog: MetricCatalog
  time: MetricTimeInfo
  onOpenTable: (table: string) => void
  onWarmMetric: (metric: MetricDef) => void
}) {
  const dimensions = catalog.dimensions[metric.id] ?? []
  return (
    <DetailPanel title="Definition">
      {isDerivedMetricDef(metric) ? (
        <DerivedDefinitionRows
          metric={metric}
          catalog={catalog}
          time={time}
          onOpenTable={onOpenTable}
          onWarmMetric={onWarmMetric}
        />
      ) : (
        <SingleModelDefinitionRows metric={metric} time={time} onOpenTable={onOpenTable} />
      )}
      <DimensionsRow dimensions={dimensions} />
    </DetailPanel>
  )
}

function ReaderLink({
  reader,
  label,
  catalog,
  onOpenTable,
  onOpenDashboard,
  onWarmMetric,
}: {
  reader: Reader
  label: string
  catalog: MetricCatalog
  onOpenTable: (table: string) => void
  onOpenDashboard: (dashboardId: string) => void
  onWarmMetric: (metric: MetricDef) => void
}) {
  function handleClick() {
    if (reader.kind === 'metric') {
      metricsViewStore.navigateMetric(reader.id)
      return
    }
    if (reader.kind === 'dashboard') onOpenDashboard(reader.id)
    else onOpenTable(`models.${reader.id}`)
  }
  const targetMetric =
    reader.kind === 'metric' ? catalog.metrics.find((candidate) => candidate.id === reader.id) : undefined
  return (
    <LinkChip
      label={label}
      onClick={handleClick}
      onWarm={targetMetric ? () => onWarmMetric(targetMetric) : undefined}
    />
  )
}

function DetailsCard({
  metric,
  catalog,
  dashboards,
  hasTime,
  onOpenTable,
  onOpenDashboard,
  onWarmMetric,
}: {
  metric: MetricDef
  catalog: MetricCatalog
  dashboards: Overview['dashboards']
  hasTime: boolean
  onOpenTable: (table: string) => void
  onOpenDashboard: (dashboardId: string) => void
  onWarmMetric: (metric: MetricDef) => void
}) {
  const readers = catalog.readers[metric.id] ?? []
  const synonyms = metric.synonyms ?? []
  return (
    <DetailPanel title="Details">
      <KeyValueRow label="Used in">
        {readers.length === 0 ? (
          <EmptyValue>Nothing yet</EmptyValue>
        ) : (
          <LinkGroup>
            {readers.map((reader) => (
              <ReaderLink
                key={`${reader.kind}:${reader.id}`}
                reader={reader}
                label={formatReaderLabel(reader, dashboards, catalog.metrics).title}
                catalog={catalog}
                onOpenTable={onOpenTable}
                onOpenDashboard={onOpenDashboard}
                onWarmMetric={onWarmMetric}
              />
            ))}
          </LinkGroup>
        )}
      </KeyValueRow>
      <KeyValueRow label="Target">
        {metric.target !== undefined ? (
          <ValueText>
            {formatMetricValue(metric, metric.target, true)}
            {hasTime ? ' a month' : ''}
          </ValueText>
        ) : (
          <EmptyValue />
        )}
      </KeyValueRow>
      <KeyValueRow label="Good direction">
        <ValueText>{metric.lowerIsBetter ? 'Lower is better' : 'Higher is better'}</ValueText>
      </KeyValueRow>
      <KeyValueRow label="Also called">
        {synonyms.length === 0 ? <EmptyValue /> : <ValueText>{synonyms.join(', ')}</ValueText>}
      </KeyValueRow>
      <KeyValueRow label="ID">
        <ValueText mono>{metric.id}</ValueText>
      </KeyValueRow>
    </DetailPanel>
  )
}

function QueryPanel({ sql: raw, compiled }: { sql: string; compiled: boolean }) {
  const formatted = compiled ? formatSql(raw.trim()) : raw
  const lines = useHighlightedCode(formatted, 'sql')
  return (
    <Panel>
      <PanelHeader className="min-h-11 justify-between">
        <PanelTitle>{compiled ? 'Compiled SQL' : 'Query'}</PanelTitle>
        <CodeBlockCopyButton value={formatted} size="icon" tooltip="Copy SQL" />
      </PanelHeader>
      <CodeBlock className="rounded-none border-0">
        <CodeBlockContent lineNumbers wrap className="max-h-72 px-4 py-3">
          {lines.map((line, index) => (
            <CodeBlockLine key={index}>{line}</CodeBlockLine>
          ))}
        </CodeBlockContent>
      </CodeBlock>
    </Panel>
  )
}

export function MetricDetailPage({
  metric,
  previousMetric,
  catalog,
  dashboards,
  categories,
  editable,
  onExploreMetric,
  onPrefillInNewChat,
  onOpenTable,
  onOpenDashboard,
  onRequestDelete,
}: {
  metric: MetricDef
  previousMetric: MetricDef | undefined
  catalog: MetricCatalog
  dashboards: Overview['dashboards']
  categories: readonly string[]
  editable: boolean
  onExploreMetric: (metricId: string) => void
  onPrefillInNewChat: (text: string) => void
  onOpenTable: (table: string) => void
  onOpenDashboard: (dashboardId: string) => void
  onRequestDelete: (target: DeleteMetricTarget) => void
}) {
  const queryClient = useQueryClient()
  const today = useProjectToday()
  const period = useSelector(metricsViewStore, (state) => state.period)
  const time = metricTimeOf(catalog, metric.id)
  const { pulse, hasTime } = useMetricPulse(metric, time)
  const colorToken = categoryColorToken(categories, metric.category)
  const query = pulse.sql ?? metricDefinitionSql(metric, time)

  function warmMetric(target: MetricDef) {
    prefetchMetricPulse(queryClient, target, metricTimeOf(catalog, target.id), period, today)
  }

  function warmBack() {
    if (previousMetric) {
      warmMetric(previousMetric)
      return
    }
    prefetchMetricsCatalogPulses(queryClient, catalog, period, today)
  }

  function warmExplore() {
    prefetchMetricExplore(queryClient, metric.id)
  }

  useKeymap('view', (event, { typing, popupOpen }) => {
    if (typing || popupOpen) return false
    const isBackChord = (event.metaKey || event.ctrlKey) && !event.altKey && event.key === '['
    if (event.key !== 'Escape' && !isBackChord) return false
    metricsViewStore.backMetric()
    return true
  })

  return (
    <div data-slot="metric-detail" className="flex h-full min-h-0 flex-col">
      <PageHeader width="wide">
        <PageHeaderLeading hasBack onPointerEnter={warmBack} onFocus={warmBack}>
          <BackButton
            labelled
            to={previousMetric ? previousMetric.label : 'Metrics'}
            onClick={metricsViewStore.backMetric}
          />
        </PageHeaderLeading>
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
        <PageBody className="pb-16">
          <PageTitle
            eyebrow={
              <>
                <span>{metric.category ?? 'Uncategorized'}</span>
                {isDerivedMetricDef(metric) && <DerivedBadge />}
              </>
            }
            description={metric.description ?? 'No description yet.'}
            actions={
              <>
                {hasTime && (
                  <DateRangeFilter
                    filter={PERIOD_FILTER}
                    value={period}
                    onChange={(value) =>
                      metricsViewStore.setPeriod(typeof value === 'string' ? value : DEFAULT_METRICS_PERIOD)
                    }
                  />
                )}
                <Button
                  onClick={() => onExploreMetric(metric.id)}
                  onPointerEnter={warmExplore}
                  onPointerDown={warmExplore}
                  onFocus={warmExplore}
                >
                  Explore
                </Button>
                {editable && (
                  <>
                    <Button variant="outline" onClick={() => onPrefillInNewChat(editMetricPrompt(metric))}>
                      <AgentIcon data-icon="inline-start" />
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete ${metric.label}`}
                      tooltip="Delete metric"
                      onClick={() =>
                        onRequestDelete({ id: metric.id, label: metric.label, unreadable: false })
                      }
                    >
                      <Trash2Icon />
                    </Button>
                  </>
                )}
              </>
            }
          >
            {metric.label}
          </PageTitle>

          <div className="flex flex-col gap-6">
            <HeroPulseCard metric={metric} time={time} colorToken={colorToken} period={period} />

            <div className="grid gap-6 md:grid-cols-2">
              <DefinitionCard
                metric={metric}
                catalog={catalog}
                time={time}
                onOpenTable={onOpenTable}
                onWarmMetric={warmMetric}
              />
              <DetailsCard
                metric={metric}
                catalog={catalog}
                dashboards={dashboards}
                hasTime={hasTime}
                onOpenTable={onOpenTable}
                onOpenDashboard={onOpenDashboard}
                onWarmMetric={warmMetric}
              />
            </div>

            <QueryPanel sql={query} compiled={pulse.sql !== null} />
          </div>
        </PageBody>
      </div>
    </div>
  )
}
