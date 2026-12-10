import { useQuery } from '@tanstack/react-query'
import { SearchIcon } from 'lucide-react'
import { DataIcon, WorkspaceIcon } from '~/components/icons'
import { PageBody } from '~/components/page-body'
import { SearchField } from '~/components/search-field'
import { Section } from '~/components/section'
import { Status } from '~/components/status'
import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderLeading,
  PageHeaderSubtitle,
  PageHeaderTitle,
} from '~/components/ui/page-header'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { createDataViewStore, type DataFilter } from '~/features/data/data-view-store'
import { modelHasProblem, ModelsSection } from '~/features/data/models-section'
import { ProjectContextSection } from '~/features/data/project-context-section'
import { AddSourceDialog } from '~/features/data/sources/add-source-dialog'
import { SourceCard } from '~/features/data/sources/source-card'
import { useSourceGroups } from '~/features/data/sources/use-source-groups'
import { desktop } from '~/lib/desktop'
import { useLocalStore, useMount, useStore } from '~/lib/effect-store'
import { preloadWorkspaceView } from '~/workspace-content'
import { client, type ModelChecksDetail, type Overview, type SourceOverview } from '~/lib/engine'
import { formatValue, plural, timeAgo } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'

function latestSyncedAt(sources: readonly SourceOverview[]): string | undefined {
  return sources
    .map((source) => source.syncedAt)
    .filter((at): at is string => at !== null)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0]
}

function DataHealth({
  sources,
  attentionCount,
  hasFailure,
}: {
  sources: readonly SourceOverview[]
  attentionCount: number
  hasFailure: boolean
}) {
  const syncingCount = sources.filter((source) => source.syncing).length
  const latest = latestSyncedAt(sources)
  if (syncingCount > 0) {
    return <Status tone="info" pending label={`Syncing ${plural(syncingCount, 'source')}`} />
  }
  if (attentionCount > 0) {
    return (
      <Status
        tone={hasFailure ? 'error' : 'warning'}
        label={`${attentionCount} ${attentionCount === 1 ? 'needs' : 'need'} attention`}
      />
    )
  }
  if (!latest) return <Status tone="idle" label="Ready to sync" />
  return (
    <span className="flex items-center gap-2">
      <Status tone="ok" label="All healthy" />
      <span className="text-muted-foreground text-xs tabular-nums">
        synced {timeAgo(latest, undefined, 'narrow')}
      </span>
    </span>
  )
}

function DataHealthStrip({
  overview,
  attentionCount,
  hasFailure,
}: {
  overview: Overview
  attentionCount: number
  hasFailure: boolean
}) {
  const { sources, models } = overview
  const tables = sources.flatMap((source) => source.tables)
  const rows = tables.reduce((sum, table) => sum + table.rows, 0)
  const items = [
    plural(sources.length, 'source'),
    plural(tables.length, 'table'),
    `${formatValue(rows, { compact: rows >= 100_000 })} rows`,
    ...(models.length > 0 ? [plural(models.length, 'model')] : []),
  ]
  return (
    <Panel data-slot="data-health-strip">
      <PanelHeader border="none" className="justify-between gap-x-4">
        <DataHealth sources={sources} attentionCount={attentionCount} hasFailure={hasFailure} />
        <span className="text-muted-foreground text-xs tabular-nums">{items.join(' · ')}</span>
      </PanelHeader>
    </Panel>
  )
}

function DataToolbar({
  filter,
  search,
  hasAttention,
  onFilter,
  onSearch,
}: {
  filter: DataFilter
  search: string
  hasAttention: boolean
  onFilter: (filter: DataFilter) => void
  onSearch: (search: string) => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      {hasAttention ? (
        <Tabs value={filter} onValueChange={(next) => onFilter(next as DataFilter)}>
          <TabsList variant="bar">
            <TabsTrigger value="all">All</TabsTrigger>
            <TabsTrigger value="attention">Needs attention</TabsTrigger>
          </TabsList>
        </Tabs>
      ) : (
        <span />
      )}
      <SearchField
        aria-label="Search sources, tables and models"
        placeholder="Search sources, tables, models…"
        value={search}
        onValueChange={onSearch}
      />
    </div>
  )
}

function DataSummary({
  overview,
  attentionCount,
  hasFailure,
  toolbar,
}: {
  overview: Overview
  attentionCount: number
  hasFailure: boolean
  toolbar: React.ReactNode
}) {
  const hasInventory = overview.sources.length > 0 || overview.models.length > 0
  if (!hasInventory && !toolbar) return null
  return (
    <div className="flex flex-col gap-4">
      {hasInventory && (
        <DataHealthStrip overview={overview} attentionCount={attentionCount} hasFailure={hasFailure} />
      )}
      {toolbar}
    </div>
  )
}

function matchesSource(source: SourceOverview, query: string): boolean {
  if (query === '') return true
  if (source.name.toLowerCase().includes(query)) return true
  if (source.connectorName.toLowerCase().includes(query)) return true
  return source.tables.some((table) => table.name.toLowerCase().includes(query))
}

function matchesModel(model: Overview['models'][number], query: string): boolean {
  if (query === '') return true
  if (model.name.toLowerCase().includes(query)) return true
  return model.dependencies.some((dep) => dep.toLowerCase().includes(query))
}

function filterDataItems({
  attention,
  healthy,
  models,
  checks,
  filter,
  search,
}: {
  attention: readonly SourceOverview[]
  healthy: readonly SourceOverview[]
  models: Overview['models']
  checks: readonly ModelChecksDetail[] | undefined
  filter: DataFilter
  search: string
}) {
  const query = search.trim().toLowerCase()
  const visibleAttention = attention.filter((source) => matchesSource(source, query))
  const visibleHealthy =
    filter === 'attention' ? [] : healthy.filter((source) => matchesSource(source, query))
  const visibleModels = models.filter((model) => {
    if (filter === 'attention' && !modelHasProblem(model, checks)) return false
    return matchesModel(model, query)
  })
  const filtering = query !== '' || filter !== 'all'
  const emptyFiltered =
    filtering && visibleAttention.length === 0 && visibleHealthy.length === 0 && visibleModels.length === 0
  return { visibleAttention, visibleHealthy, visibleModels, filtering, emptyFiltered }
}

function attentionSummary(
  attention: readonly SourceOverview[],
  models: Overview['models'],
  checks: readonly ModelChecksDetail[] | undefined,
) {
  const modelProblems = models.filter((model) => modelHasProblem(model, checks) !== null)
  const attentionTotal = attention.length + modelProblems.length
  const hasFailure =
    attention.some((source) => source.state.kind === 'failed') ||
    modelProblems.some((model) => modelHasProblem(model, checks)?.tone === 'failed')
  return { attentionTotal, hasFailure }
}

function DataBody({
  overview,
  checks,
  visibleSources,
  visibleModels,
  filtering,
  emptyFiltered,
  renderSource,
  onOpenTable,
  onBrowseCommunity,
  onClearFilters,
}: {
  overview: Overview
  checks: readonly ModelChecksDetail[] | undefined
  visibleSources: readonly SourceOverview[]
  visibleModels: Overview['models']
  filtering: boolean
  emptyFiltered: boolean
  renderSource: (source: SourceOverview) => React.ReactNode
  onOpenTable: (table: string) => void
  onBrowseCommunity: () => void
  onClearFilters: () => void
}) {
  if (emptyFiltered) {
    return (
      <Empty variant="bordered">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <SearchIcon />
          </EmptyMedia>
          <EmptyTitle>No matching sources or models</EmptyTitle>
          <EmptyDescription>Try a different search or clear the filter.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" onClick={onClearFilters}>
            Clear filters
          </Button>
        </EmptyContent>
      </Empty>
    )
  }
  return (
    <>
      {overview.sources.length === 0 && (
        <Empty variant="bordered">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <DataIcon />
            </EmptyMedia>
            <EmptyTitle>No sources yet</EmptyTitle>
            <EmptyDescription>
              Connect a database, SaaS tool, or CSV file to sync tables locally into DuckDB.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <AddSourceDialog variant="outline" onBrowseCommunity={onBrowseCommunity} />
          </EmptyContent>
        </Empty>
      )}
      {visibleSources.length > 0 && (
        <Section title="Sources" count={visibleSources.length}>
          <div className="flex flex-col gap-3">{visibleSources.map(renderSource)}</div>
        </Section>
      )}
      <ModelsSection models={visibleModels} checks={checks} filtering={filtering} onOpenTable={onOpenTable} />
    </>
  )
}

export function DataView({
  overview,
  onOpenTable,
  onBrowseCommunity,
}: {
  overview: Overview
  onOpenTable: (table: string) => void
  onBrowseCommunity: () => void
}) {
  const connectors = useQuery({
    queryKey: queryKeys.connectors,
    queryFn: client.connectors.list,
  })
  const checks = useQuery({
    queryKey: queryKeys.modelChecks.list,
    queryFn: client.models.checks,
  })
  const viewStore = useLocalStore(createDataViewStore)
  const { filter, search } = useStore(viewStore)
  useMount(() => {
    preloadWorkspaceView('table')
  })
  const connectorOf = (source: SourceOverview) => connectors.data?.find((c) => c.id === source.connector)
  const { attention, healthy } = useSourceGroups(overview.sources)
  const { attentionTotal, hasFailure } = attentionSummary(attention, overview.models, checks.data)

  const activeFilter: DataFilter = attentionTotal === 0 ? 'all' : filter
  const showToolbar =
    overview.sources.length + overview.models.length >= 4 ||
    (attentionTotal > 0 && overview.sources.length >= 2)
  const { visibleAttention, visibleHealthy, visibleModels, filtering, emptyFiltered } = filterDataItems({
    attention,
    healthy,
    models: overview.models,
    checks: checks.data,
    filter: activeFilter,
    search,
  })
  const hasInventory = overview.sources.length > 0 || overview.models.length > 0

  const renderSource = (source: SourceOverview) => (
    <SourceCard
      key={source.id}
      source={source}
      connector={connectorOf(source)}
      dashboards={overview.dashboards}
      defaultOpen={overview.sources.length === 1 || attention.includes(source)}
      searchQuery={search.trim().toLowerCase()}
      onOpenTable={onOpenTable}
    />
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader width="wide">
        <PageHeaderLeading>
          <PageHeaderTitle>Data</PageHeaderTitle>
          {!hasInventory && (
            <PageHeaderSubtitle className="hidden sm:inline">
              Everything your dashboards read, synced into a local DuckDB database
            </PageHeaderSubtitle>
          )}
        </PageHeaderLeading>
        <PageHeaderActions>
          {desktop && (
            <Button
              variant="ghost"
              tooltip={overview.workspace.replace(/^\/Users\/[^/]+/, '~')}
              onClick={() => void desktop?.openWorkspace()}
            >
              <WorkspaceIcon data-icon="inline-start" />
              Open folder
            </Button>
          )}
          <AddSourceDialog onBrowseCommunity={onBrowseCommunity} />
        </PageHeaderActions>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
        <PageBody width="wide" className="pb-12">
          <DataSummary
            overview={overview}
            attentionCount={attentionTotal}
            hasFailure={hasFailure}
            toolbar={
              showToolbar && (
                <DataToolbar
                  filter={activeFilter}
                  search={search}
                  hasAttention={attentionTotal > 0}
                  onFilter={viewStore.setFilter}
                  onSearch={viewStore.setSearch}
                />
              )
            }
          />

          <div className="flex flex-col gap-8">
            <DataBody
              overview={overview}
              checks={checks.data}
              visibleSources={[...visibleAttention, ...visibleHealthy]}
              visibleModels={visibleModels}
              filtering={filtering}
              emptyFiltered={emptyFiltered}
              renderSource={renderSource}
              onOpenTable={onOpenTable}
              onBrowseCommunity={onBrowseCommunity}
              onClearFilters={viewStore.clear}
            />
          </div>

          {!filtering && <ProjectContextSection />}
        </PageBody>
      </div>
    </div>
  )
}
