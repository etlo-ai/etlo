import type { ReactNode } from 'react'
import { UTC } from '@etlo/calendar'
import { useQuery } from '@tanstack/react-query'
import { PlusIcon, SearchIcon, Trash2Icon } from 'lucide-react'
import { AgentIcon } from '~/components/agent-icon'
import { CardsIcon, LineageIcon, MetricsIcon, TableIcon, WarningIcon } from '~/components/icons'
import { PageBody } from '~/components/page-body'
import { SearchField } from '~/components/search-field'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { FilterChip } from '~/components/ui/filter-chip'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderLeading,
  PageHeaderTitle,
} from '~/components/ui/page-header'
import { Skeleton } from '~/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { DateRangeFilter } from '~/features/dashboard/filters/date-range-filter'
import { ProjectTimezoneProvider } from '~/features/dashboard/filters/project-today'
import { DeleteMetricDialog } from '~/features/metrics/delete-metric-dialog'
import { MetricCards } from '~/features/metrics/metric-cards'
import { MetricDetailPage } from '~/features/metrics/metric-detail-page'
import { MetricMap } from '~/features/metrics/metric-map'
import { MetricTable } from '~/features/metrics/metric-table'
import {
  ALL_CATEGORIES,
  categoryColor,
  CREATE_METRIC_REQUEST,
  DEFAULT_METRICS_PERIOD,
  filterMetrics,
  fixUnreadableMetricPrompt,
  metricCategories,
  orderedCategoryNames,
  UNCATEGORIZED,
  type MetricCategoryOption,
} from '~/features/metrics/metrics-model'
import {
  METRICS_SKELETON_DELAY_MS,
  metricsCatalogQuery,
  projectTimezoneQuery,
} from '~/features/metrics/metrics-queries'
import {
  createMetricDeleteDialogStore,
  metricsViewStore,
  type DeleteMetricTarget,
  type MetricsLens,
} from '~/features/metrics/metrics-store'
import { CategoryDot } from '~/features/metrics/metric-visuals'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { canEdit, useMe } from '~/lib/auth'
import { useLocalStore, useSelector, useStore } from '~/lib/effect-store'
import type { DashboardFilter, MetricCatalog, MetricDef, Overview, UnreadableMetric } from '~/lib/engine'

const PERIOD_FILTER: DashboardFilter = { id: 'period', label: 'Period', type: 'date_range' }

function isLens(value: string | null): value is MetricsLens {
  return value === 'cards' || value === 'table' || value === 'map'
}

function MetricsPage({
  editable,
  onNew,
  children,
}: {
  editable: boolean
  onNew: () => void
  children: ReactNode
}) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader width="wide">
        <PageHeaderLeading>
          <PageHeaderTitle>Metrics</PageHeaderTitle>
        </PageHeaderLeading>
        {editable && (
          <PageHeaderActions>
            <Button onClick={onNew}>
              <PlusIcon data-icon="inline-start" />
              New metric
            </Button>
          </PageHeaderActions>
        )}
      </PageHeader>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable_both-edges]">
        {children}
      </div>
    </div>
  )
}

function UnreadableMetricsList({
  entries,
  editable,
  onPrefillInNewChat,
  onRequestDelete,
}: {
  entries: readonly UnreadableMetric[]
  editable: boolean
  onPrefillInNewChat: (text: string) => void
  onRequestDelete: (target: DeleteMetricTarget) => void
}) {
  if (entries.length === 0) return null
  return (
    <div className="flex flex-col gap-3">
      {entries.map((entry) => (
        <Alert key={entry.id} variant="destructive">
          <WarningIcon />
          <AlertTitle className="font-mono">metrics/{entry.id}.json</AlertTitle>
          <AlertDescription>{entry.problem}</AlertDescription>
          {editable && (
            <AlertAction>
              <Button
                variant="outline"
                size="sm"
                aria-label={`Fix ${entry.id}`}
                onClick={() => onPrefillInNewChat(fixUnreadableMetricPrompt(entry))}
              >
                <AgentIcon data-icon="inline-start" />
                Edit
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Delete ${entry.id}`}
                tooltip="Delete metric file"
                onClick={() =>
                  onRequestDelete({ id: entry.id, label: `metrics/${entry.id}.json`, unreadable: true })
                }
              >
                <Trash2Icon />
              </Button>
            </AlertAction>
          )}
        </Alert>
      ))}
    </div>
  )
}

function CategoryMark({ categories, value }: { categories: readonly string[]; value: string }) {
  if (value === ALL_CATEGORIES) return null
  return <CategoryDot color={categoryColor(categories, value === UNCATEGORIZED ? undefined : value)} />
}

function CategoryFilter({
  value,
  options,
  categories,
  onChange,
}: {
  value: string
  options: readonly MetricCategoryOption[]
  categories: readonly string[]
  onChange: (value: string) => void
}) {
  if (options.length === 0) return null
  const active = options.find((option) => option.value === value)
  const filtered = active !== undefined && active.value !== ALL_CATEGORIES
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        render={
          <FilterChip
            aria-label="Filter metrics by category"
            label="Category"
            value={
              <span className="flex items-center gap-1.5">
                <CategoryMark categories={categories} value={filtered ? active.value : ALL_CATEGORIES} />
                {filtered ? active.label : 'All'}
              </span>
            }
            active={filtered}
            trailing="chevron"
          />
        }
      />
      <DropdownMenuContent align="end" className="w-auto min-w-48">
        <DropdownMenuRadioGroup value={value} onValueChange={(next: string) => onChange(next)}>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              <CategoryMark categories={categories} value={option.value} />
              <span>{option.label}</span>
              <span className="text-muted-foreground ms-auto ps-4 text-2xs tabular-nums">{option.count}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function MetricsToolbar({
  lens,
  search,
  category,
  categoryOptions,
  categories,
}: {
  lens: MetricsLens
  search: string
  category: string
  categoryOptions: readonly MetricCategoryOption[]
  categories: readonly string[]
}) {
  const period = useSelector(metricsViewStore, (state) => state.period)
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <Tabs
        value={lens}
        onValueChange={(next: string | null) => {
          if (isLens(next)) metricsViewStore.setLens(next)
        }}
      >
        <TabsList variant="bar" aria-label="Metrics view">
          <TabsTrigger value="cards">
            <CardsIcon />
            Cards
          </TabsTrigger>
          <TabsTrigger value="table">
            <TableIcon />
            Table
          </TabsTrigger>
          <TabsTrigger value="map">
            <LineageIcon />
            Map
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <div className="flex flex-wrap items-center gap-2">
        <SearchField
          aria-label="Search metrics"
          placeholder="Search metrics…"
          value={search}
          onValueChange={metricsViewStore.setSearch}
        />
        <CategoryFilter
          value={category}
          options={categoryOptions}
          categories={categories}
          onChange={metricsViewStore.setCategory}
        />
        <DateRangeFilter
          filter={PERIOD_FILTER}
          value={period}
          onChange={(value) =>
            metricsViewStore.setPeriod(typeof value === 'string' ? value : DEFAULT_METRICS_PERIOD)
          }
        />
      </div>
    </div>
  )
}

function MetricsEmptyState({ editable, onNew }: { editable: boolean; onNew: () => void }) {
  return (
    <Empty variant="bordered" className="py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MetricsIcon />
        </EmptyMedia>
        <EmptyTitle>No metrics yet</EmptyTitle>
        <EmptyDescription>
          Governed metrics live in <code>metrics/</code> so dashboards, Explore view, and MCP clients share
          one definition.
        </EmptyDescription>
      </EmptyHeader>
      {editable && (
        <EmptyContent>
          <Button variant="outline" onClick={onNew}>
            <PlusIcon data-icon="inline-start" />
            New metric
          </Button>
        </EmptyContent>
      )}
    </Empty>
  )
}

function NoMatchingMetrics() {
  return (
    <Empty variant="bordered" className="py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <SearchIcon />
        </EmptyMedia>
        <EmptyTitle>No matching metrics</EmptyTitle>
        <EmptyDescription>Try a different search or category filter.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={metricsViewStore.clearFilters}>
          Clear filters
        </Button>
      </EmptyContent>
    </Empty>
  )
}

function MetricsLensBody({
  lens,
  metrics,
  catalog,
  overview,
  categories,
  activeCategory,
  onOpenTable,
  onOpenDashboard,
}: {
  lens: MetricsLens
  metrics: readonly MetricDef[]
  catalog: MetricCatalog
  overview: Overview
  categories: readonly string[]
  activeCategory: string
  onOpenTable: (table: string) => void
  onOpenDashboard: (dashboardId: string) => void
}) {
  if (metrics.length === 0) return <NoMatchingMetrics />
  if (lens === 'table') {
    return (
      <MetricTable
        metrics={metrics}
        catalog={catalog}
        categories={categories}
        onOpenMetric={metricsViewStore.openMetric}
      />
    )
  }
  if (lens === 'map') {
    return (
      <MetricMap
        metrics={metrics}
        catalog={catalog}
        dashboards={overview.dashboards}
        categories={categories}
        onOpenMetric={metricsViewStore.openMetric}
        onOpenTable={onOpenTable}
        onOpenDashboard={onOpenDashboard}
      />
    )
  }
  return (
    <MetricCards
      metrics={metrics}
      catalog={catalog}
      categories={categories}
      activeCategory={activeCategory}
      onOpenMetric={metricsViewStore.openMetric}
    />
  )
}

function MetricsListing({
  catalog,
  overview,
  categories,
  editable,
  onPrefillInNewChat,
  onOpenTable,
  onOpenDashboard,
  onRequestDelete,
}: {
  catalog: MetricCatalog
  overview: Overview
  categories: readonly string[]
  editable: boolean
  onPrefillInNewChat: (text: string) => void
  onOpenTable: (table: string) => void
  onOpenDashboard: (dashboardId: string) => void
  onRequestDelete: (target: DeleteMetricTarget) => void
}) {
  const lens = useSelector(metricsViewStore, (state) => state.lens)
  const search = useSelector(metricsViewStore, (state) => state.search)
  const selectedCategory = useSelector(metricsViewStore, (state) => state.category)
  const categoryOptions = metricCategories(catalog.metrics)
  const activeCategory = categoryOptions.some((option) => option.value === selectedCategory)
    ? selectedCategory
    : ALL_CATEGORIES
  const filtered = filterMetrics(catalog.metrics, search, activeCategory)

  if (catalog.metrics.length === 0 && catalog.unreadable.length === 0) {
    return (
      <PageBody>
        <MetricsEmptyState editable={editable} onNew={() => onPrefillInNewChat(CREATE_METRIC_REQUEST)} />
      </PageBody>
    )
  }

  return (
    <PageBody className="pb-16">
      <UnreadableMetricsList
        entries={catalog.unreadable}
        editable={editable}
        onPrefillInNewChat={onPrefillInNewChat}
        onRequestDelete={onRequestDelete}
      />
      {catalog.metrics.length > 0 && (
        <div className="flex flex-col gap-4">
          <MetricsToolbar
            lens={lens}
            search={search}
            category={activeCategory}
            categoryOptions={categoryOptions}
            categories={categories}
          />
          <MetricsLensBody
            lens={lens}
            metrics={filtered}
            catalog={catalog}
            overview={overview}
            categories={categories}
            activeCategory={activeCategory}
            onOpenTable={onOpenTable}
            onOpenDashboard={onOpenDashboard}
          />
        </div>
      )}
    </PageBody>
  )
}

function MetricsLoadedBody({
  catalog,
  overview,
  editable,
  onExploreMetric,
  onPrefillInNewChat,
  onOpenTable,
  onOpenDashboard,
  onRequestDelete,
}: {
  catalog: MetricCatalog
  overview: Overview
  editable: boolean
  onExploreMetric: (metricId: string) => void
  onPrefillInNewChat: (text: string) => void
  onOpenTable: (table: string) => void
  onOpenDashboard: (dashboardId: string) => void
  onRequestDelete: (target: DeleteMetricTarget) => void
}) {
  const activeMetricId = useSelector(metricsViewStore, (state) => state.activeMetricId)
  const previousId = useSelector(metricsViewStore, (state) => state.metricHistory.at(-1))
  const categories = orderedCategoryNames(catalog.metrics)
  const activeMetric = catalog.metrics.find((candidate) => candidate.id === activeMetricId)
  const previousMetric = previousId
    ? catalog.metrics.find((candidate) => candidate.id === previousId)
    : undefined

  if (activeMetric) {
    return (
      <MetricDetailPage
        key={activeMetric.id}
        metric={activeMetric}
        previousMetric={previousMetric}
        catalog={catalog}
        dashboards={overview.dashboards}
        categories={categories}
        editable={editable}
        onExploreMetric={onExploreMetric}
        onPrefillInNewChat={onPrefillInNewChat}
        onOpenTable={onOpenTable}
        onOpenDashboard={onOpenDashboard}
        onRequestDelete={onRequestDelete}
      />
    )
  }

  return (
    <MetricsPage editable={editable} onNew={() => onPrefillInNewChat(CREATE_METRIC_REQUEST)}>
      <MetricsListing
        catalog={catalog}
        overview={overview}
        categories={categories}
        editable={editable}
        onPrefillInNewChat={onPrefillInNewChat}
        onOpenTable={onOpenTable}
        onOpenDashboard={onOpenDashboard}
        onRequestDelete={onRequestDelete}
      />
    </MetricsPage>
  )
}

function DeferredMetricsSkeleton() {
  const show = useDelayedFlag(true, METRICS_SKELETON_DELAY_MS)
  if (!show) return null
  return (
    <PageBody>
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <Skeleton className="h-7.5 w-52 rounded-md" />
          <Skeleton className="h-7.5 w-96 rounded-md" />
        </div>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(18rem,1fr))] gap-3">
          <Skeleton className="h-36" />
          <Skeleton className="h-36" />
          <Skeleton className="h-36" />
        </div>
      </div>
    </PageBody>
  )
}

function MetricsLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Empty variant="bordered" className="py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <WarningIcon />
        </EmptyMedia>
        <EmptyTitle>Couldn't load metrics</EmptyTitle>
        <EmptyDescription>{message}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={onRetry}>
          Try again
        </Button>
      </EmptyContent>
    </Empty>
  )
}

export function MetricsView({
  overview,
  onExploreMetric,
  onPrefillInNewChat,
  onOpenTable,
  onOpenDashboard,
}: {
  overview: Overview
  onExploreMetric: (metricId: string) => void
  onPrefillInNewChat: (text: string) => void
  onOpenTable: (table: string) => void
  onOpenDashboard: (dashboardId: string) => void
}) {
  const me = useMe()
  const catalogQuery = useQuery(metricsCatalogQuery())
  const timezoneQuery = useQuery(projectTimezoneQuery())
  const deleteDialog = useLocalStore(createMetricDeleteDialogStore)
  const deleteTarget = useStore(deleteDialog)
  const editable = me.data ? canEdit(me.data.role) : false
  const timezone = timezoneQuery.data?.timezone ?? UTC
  const newMetric = () => onPrefillInNewChat(CREATE_METRIC_REQUEST)

  return (
    <ProjectTimezoneProvider timezone={timezone}>
      {catalogQuery.isPending ? (
        <MetricsPage editable={editable} onNew={newMetric}>
          <DeferredMetricsSkeleton />
        </MetricsPage>
      ) : catalogQuery.isError ? (
        <MetricsPage editable={editable} onNew={newMetric}>
          <PageBody>
            <MetricsLoadError
              message={catalogQuery.error.message}
              onRetry={() => void catalogQuery.refetch()}
            />
          </PageBody>
        </MetricsPage>
      ) : (
        <>
          <MetricsLoadedBody
            catalog={catalogQuery.data}
            overview={overview}
            editable={editable}
            onExploreMetric={onExploreMetric}
            onPrefillInNewChat={onPrefillInNewChat}
            onOpenTable={onOpenTable}
            onOpenDashboard={onOpenDashboard}
            onRequestDelete={deleteDialog.open}
          />
          <DeleteMetricDialog
            target={deleteTarget}
            dashboards={overview.dashboards}
            metrics={catalogQuery.data.metrics}
            onClose={deleteDialog.close}
            onDeleted={metricsViewStore.closeMetricIf}
          />
        </>
      )}
    </ProjectTimezoneProvider>
  )
}
