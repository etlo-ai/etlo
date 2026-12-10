import { ArrowDownRightIcon, ArrowUpRightIcon, PlusIcon, SearchIcon } from 'lucide-react'
import { WorkspaceIcon } from '~/components/icons'
import { AgentIcon } from '~/components/agent-icon'
import { GroupLabel } from '~/components/group-label'
import { PageBody } from '~/components/page-body'
import { SearchField } from '~/components/search-field'
import { Section } from '~/components/section'
import { Status } from '~/components/status'
import { Button } from '~/components/ui/button'
import { Card, CardContent } from '~/components/ui/card'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from '~/components/ui/empty'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderLeading,
  PageHeaderSubtitle,
  PageHeaderTitle,
} from '~/components/ui/page-header'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { Marked, PageFrame, type LegendEntry } from '~/features/specimen/specimen-furniture'
import { ModelPanel } from '~/features/specimen/specimen-parts'
import { SourceCard } from '~/features/specimen/specimen-source-card'
import {
  SAMPLE_METRICS,
  SAMPLE_MODELS,
  SAMPLE_SOURCES,
  type SampleMetric,
  type SampleSource,
  type SampleStatus,
} from '~/features/specimen/specimen-sample'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { formatValue, plural } from '~/lib/format'
import { createStore } from '~/lib/store'

const createFilterStore =
  <Filter extends string>(filter: Filter) =>
  () =>
    createStore({ filter, search: '' }, (read, publish) => ({
      setFilter: (next: Filter) => publish({ ...read(), filter: next }),
      setSearch: (search: string) => publish({ ...read(), search }),
    }))

function NothingFound() {
  return (
    <Empty variant="bordered" size="sm">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <SearchIcon />
        </EmptyMedia>
        <EmptyDescription>Nothing matches. Clear the search or pick another tab.</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

export const LIST_VIEW_LEGEND: readonly LegendEntry[] = [
  { what: 'The 48px bar: title, a quiet action, one filled action', decision: 6 },
  { what: 'The view’s health in one line, then one toolbar row: tabs, then search', decision: 6 },
  { what: 'The heading carries the only count; 12 to its first panel, 12 between panels', decision: 3 },
  {
    what: 'Live work is the one status that moves: a bar on the panel’s top edge, a spinner and a wash on the table being read',
    decision: 7,
  },
  {
    what: 'Sub-tables open from a chip: 36px rows on the parent name’s edge, a guide line, no dividers',
    decision: 2,
  },
  { what: 'A closed source is its header alone: one Status, one action, one menu', decision: 7 },
  { what: 'Rows are 36px in the page body, parted by dividers inside one frame', decision: 4 },
]

type ListFilter = 'all' | 'attention'

const createListStore = createFilterStore<ListFilter>('all')

const needsAttention = (status: SampleStatus) => status.tone === 'warning' || status.tone === 'error'

const OPEN_SOURCES = new Set(['stripe', 'hubspot'])

const SOURCE_MARKER: Record<string, number> = { stripe: 4, hubspot: 5, postgres: 6 }

function sourceMatches(source: SampleSource, needle: string) {
  return (
    source.name.toLowerCase().includes(needle) || source.tables.some((table) => table.name.includes(needle))
  )
}

function DataHealthStrip() {
  const attention =
    SAMPLE_SOURCES.filter((source) => needsAttention(source.status)).length +
    SAMPLE_MODELS.filter((model) => needsAttention(model.status)).length
  const tables = SAMPLE_SOURCES.reduce((sum, source) => sum + source.tables.length, 0)
  return (
    <Panel>
      <PanelHeader border="none" className="justify-between gap-x-4">
        <Status tone="error" label={`${attention} need attention`} />
        <span className="text-muted-foreground text-xs tabular-nums">
          {plural(SAMPLE_SOURCES.length, 'source')} · {plural(tables, 'table')} ·{' '}
          {plural(SAMPLE_MODELS.length, 'model')}
        </span>
      </PanelHeader>
    </Panel>
  )
}

function MarkedSourceCard({ source }: { source: SampleSource }) {
  const card = <SourceCard source={source} defaultOpen={OPEN_SOURCES.has(source.id)} />
  const marker = SOURCE_MARKER[source.id]
  if (marker === undefined) return card
  return <Marked n={marker}>{card}</Marked>
}

export function ListViewFrame() {
  const list = useLocalStore(createListStore)
  const { filter, search } = useStore(list)
  const needle = search.trim().toLowerCase()
  const sources = SAMPLE_SOURCES.filter(
    (source) => (filter === 'all' || needsAttention(source.status)) && sourceMatches(source, needle),
  )
  const models = SAMPLE_MODELS.filter(
    (model) => (filter === 'all' || needsAttention(model.status)) && model.name.includes(needle),
  )
  return (
    <PageFrame>
      <Marked n={1} spot="inset">
        <PageHeader>
          <PageHeaderLeading>
            <PageHeaderTitle>Data</PageHeaderTitle>
          </PageHeaderLeading>
          <PageHeaderActions>
            <Button variant="ghost">
              <WorkspaceIcon data-icon="inline-start" />
              Open folder
            </Button>
            <Button>
              <PlusIcon data-icon="inline-start" />
              Add source
            </Button>
          </PageHeaderActions>
        </PageHeader>
      </Marked>
      <PageBody width="full">
        <Marked n={2} spot="toolbar">
          <div className="flex flex-col gap-4">
            <DataHealthStrip />
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Tabs value={filter} onValueChange={(next) => list.setFilter(next as ListFilter)}>
                <TabsList variant="bar" aria-label="Sources and models shown">
                  <TabsTrigger value="all">All</TabsTrigger>
                  <TabsTrigger value="attention">Needs attention</TabsTrigger>
                </TabsList>
              </Tabs>
              <SearchField
                value={search}
                onValueChange={list.setSearch}
                placeholder="Search sources, tables, models…"
                aria-label="Search sources, tables and models"
              />
            </div>
          </div>
        </Marked>
        {sources.length + models.length === 0 && <NothingFound />}
        {sources.length > 0 && (
          <Marked n={3}>
            <Section title="Sources" count={sources.length}>
              <div className="flex flex-col gap-3">
                {sources.map((source) => (
                  <MarkedSourceCard key={source.id} source={source} />
                ))}
              </div>
            </Section>
          </Marked>
        )}
        {models.length > 0 && (
          <Section
            title="Models"
            count={models.length}
            description={
              <>
                SQL in <code className="font-mono">models/</code>, rebuilt when upstream tables change
              </>
            }
          >
            <Marked n={7}>
              <ModelPanel models={models} />
            </Marked>
          </Section>
        )}
      </PageBody>
    </PageFrame>
  )
}

export const CARD_GRID_LEGEND: readonly LegendEntry[] = [
  { what: 'The same bar; the one filled action is the agent’s, led by its icon', decision: 6 },
  { what: 'A group is named by GroupLabel, with its count', decision: 8 },
  { what: 'Each card is a separate tile with its own radius and shadow', decision: 5 },
  { what: '12 between tiles, 16 inside each', decision: 3 },
  {
    what: 'Label in muted ink, the numeral in foreground; the size steps only for the display numeral',
    decision: 1,
  },
]

function MetricDelta({ changePercent }: { changePercent: number }) {
  const Icon = changePercent >= 0 ? ArrowUpRightIcon : ArrowDownRightIcon
  return (
    <span className="text-muted-foreground inline-flex items-center gap-0.5 text-xs tabular-nums">
      <Icon className="size-3" />
      {formatValue(Math.abs(changePercent), { decimals: 1 })}%
    </span>
  )
}

function MetricTile({ metric }: { metric: SampleMetric }) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <span className="text-muted-foreground truncate text-ui">{metric.label}</span>
        <span className="flex items-baseline gap-2">
          <span className="font-heading text-2xl font-semibold tracking-[-0.01em] tabular-nums">
            {formatValue(metric.value, { format: metric.format })}
          </span>
          <MetricDelta changePercent={metric.changePercent} />
        </span>
      </CardContent>
    </Card>
  )
}

const CATEGORIES = ['Revenue', 'Pipeline'] as const

type CategoryFilter = 'all' | (typeof CATEGORIES)[number]

const createGridStore = createFilterStore<CategoryFilter>('all')

function MetricGroup({ category, marked }: { category: string; marked: boolean }) {
  const metrics = SAMPLE_METRICS.filter((metric) => metric.category === category)
  const grid = (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
      {metrics.map((metric, index) =>
        marked && index === 1 ? (
          <Marked key={metric.id} n={5} spot="corner">
            <MetricTile metric={metric} />
          </Marked>
        ) : (
          <MetricTile key={metric.id} metric={metric} />
        ),
      )}
    </div>
  )
  if (!marked) {
    return (
      <div className="flex flex-col gap-3">
        <GroupLabel as="h3" count={metrics.length}>
          {category}
        </GroupLabel>
        {grid}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <Marked n={2}>
        <GroupLabel as="h3" count={metrics.length}>
          {category}
        </GroupLabel>
      </Marked>
      <Marked n={3}>
        <Marked n={4} spot="right">
          {grid}
        </Marked>
      </Marked>
    </div>
  )
}

export function CardGridFrame() {
  const grid = useLocalStore(createGridStore)
  const { filter } = useStore(grid)
  const shown = CATEGORIES.filter((category) => filter === 'all' || filter === category)
  return (
    <PageFrame>
      <Marked n={1} spot="inset">
        <PageHeader>
          <PageHeaderLeading>
            <PageHeaderTitle>Metrics</PageHeaderTitle>
            <PageHeaderSubtitle>{plural(SAMPLE_METRICS.length, 'metric')}</PageHeaderSubtitle>
          </PageHeaderLeading>
          <PageHeaderActions>
            <Button>
              <AgentIcon data-icon="inline-start" />
              New metric
            </Button>
          </PageHeaderActions>
        </PageHeader>
      </Marked>
      <PageBody width="full">
        <Tabs value={filter} onValueChange={(next) => grid.setFilter(next as CategoryFilter)}>
          <TabsList variant="bar" aria-label="Category shown">
            <TabsTrigger value="all">All</TabsTrigger>
            {CATEGORIES.map((category) => (
              <TabsTrigger key={category} value={category}>
                {category}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex flex-col gap-6">
          {shown.map((category, index) => (
            <MetricGroup key={category} category={category} marked={index === 0} />
          ))}
        </div>
      </PageBody>
    </PageFrame>
  )
}
