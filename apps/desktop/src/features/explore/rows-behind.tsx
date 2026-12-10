import { keepPreviousData, queryOptions, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { XIcon } from 'lucide-react'
import { filterLabel } from '~/components/data-grid/column-header'
import { Section } from '~/components/section'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { TabCount, Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { ResultsPane } from '~/features/data/sql/results-pane'
import {
  createRowsBehindStore,
  legViewOf,
  resolveRowsBehindView,
  type RowsBehindTableState,
} from '~/features/explore/rows-behind-store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import {
  client,
  type BrowseInput,
  type BrowseResult,
  type ColumnFilter,
  type ExploreCut,
  type ExplorePoint,
  type ExploreRowsInput,
  type ExploreRowsLeg,
} from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'

export type RowsBehindTarget =
  | { kind: 'dashboard'; dashboardId: string }
  | { kind: 'metric'; metricId: string }

interface RowsBehindProps {
  target: RowsBehindTarget
  cut: ExploreCut
  point: ExplorePoint
  legs: readonly ExploreRowsLeg[]
  title: string
  onClose: () => void
}

function browseOf(table: RowsBehindTableState): BrowseInput {
  const { sort, page } = table.grid
  return {
    sort,
    filters: table.filters,
    offset: page.pageIndex * page.pageSize,
    limit: page.pageSize,
  }
}

function rowsQueryOptions(
  target: RowsBehindTarget,
  cut: ExploreCut,
  point: ExplorePoint,
  browse: BrowseInput,
  leg?: string,
) {
  const input: ExploreRowsInput = {
    ...cut,
    point,
    ...(leg !== undefined ? { leg } : {}),
    browse,
  }
  if (target.kind === 'metric') {
    const { widgetId: _widgetId, ...metricInput } = input
    return queryOptions<BrowseResult>({
      queryKey: queryKeys.metrics.exploreRows(target.metricId, metricInput),
      queryFn: () => client.metrics.exploreRows(target.metricId, metricInput),
      placeholderData: keepPreviousData,
    })
  }
  return queryOptions<BrowseResult>({
    queryKey: queryKeys.dashboard.exploreRows(target.dashboardId, input),
    queryFn: () => client.exploreRows(target.dashboardId, input),
    placeholderData: keepPreviousData,
  })
}

function rowCountText(total: number): string {
  return `${formatValue(total)} ${total === 1 ? 'row' : 'rows'}`
}

function FilterBadges({
  filters,
  data,
  onChange,
}: {
  filters: readonly ColumnFilter[]
  data: BrowseResult | undefined
  onChange: (next: ColumnFilter[]) => void
}) {
  const kinds = new Map(data?.columns.map((column) => [column.name, column.kind]))
  const without = (column: string) => filters.filter((filter) => filter.column !== column)
  return filters.map((filter) => (
    <Badge key={filter.column} mono>
      {filterLabel(filter, kinds.get(filter.column))}
      <Button
        data-icon="inline-end"
        variant="ghost"
        size="icon-xs"
        aria-label={`Remove filter on ${filter.column}`}
        tooltip="Remove filter"
        onClick={() => onChange(without(filter.column))}
      >
        <XIcon />
      </Button>
    </Badge>
  ))
}

function rowsScopeKey(target: RowsBehindTarget, cut: ExploreCut, point: ExplorePoint): string {
  return JSON.stringify([target, cut, point])
}

function SingleLegRowsBehind({ target, cut, point, title, onClose }: Omit<RowsBehindProps, 'legs'>) {
  const scopeKey = rowsScopeKey(target, cut, point)
  const store = useLocalStore(() => createRowsBehindStore(null, scopeKey))
  const state = resolveRowsBehindView(useStore(store), scopeKey)
  const { sort, page, hidden } = state.grid
  const query = useQuery(rowsQueryOptions(target, cut, point, browseOf(state)))

  return (
    <div data-slot="rows-behind">
      <Section
        title={`Rows behind ${title}`}
        description={query.data ? rowCountText(query.data.total) : undefined}
        action={
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        }
      >
        <ResultsPane
          flush
          className="h-[34rem] flex-none"
          query={query}
          page={page}
          onPageChange={(next) => store.report({ type: 'page-changed', page: next }, scopeKey)}
          sort={sort}
          onSortChange={(next) => store.report({ type: 'sort-changed', sort: next }, scopeKey)}
          filters={state.filters}
          onFiltersChange={(next) => store.filter(next, scopeKey)}
          hidden={hidden}
          onHiddenChange={(next) => store.report({ type: 'columns-hidden', hidden: next }, scopeKey)}
          emptyMessage={state.filters.length > 0 ? 'No rows match these filters' : 'This point has no rows'}
          toolbar={
            <FilterBadges
              filters={state.filters}
              data={query.data}
              onChange={(next) => store.filter(next, scopeKey)}
            />
          }
        />
      </Section>
    </div>
  )
}

function MultiLegRowsBehind({ target, cut, point, legs, title, onClose }: RowsBehindProps) {
  const scopeKey = rowsScopeKey(target, cut, point)
  const firstLegId = legs[0]?.id ?? null
  const store = useLocalStore(() => createRowsBehindStore(firstLegId, scopeKey))
  const state = resolveRowsBehindView(useStore(store), scopeKey)
  const queryClient = useQueryClient()
  const activeLeg = legs.find((leg) => leg.id === state.activeLeg) ?? legs[0]
  const activeLegId = activeLeg?.id ?? ''
  const activeTable = legViewOf(state, activeLegId)

  const activeQuery = useQuery({
    ...rowsQueryOptions(target, cut, point, browseOf(activeTable), activeLegId),
    enabled: activeLegId !== '',
  })
  const legQueries = useQueries({
    queries: legs.map((leg) => ({
      ...rowsQueryOptions(target, cut, point, browseOf(legViewOf(state, leg.id)), leg.id),
      placeholderData: undefined,
      enabled: false,
    })),
  })
  const prefetchLeg = (legId: string) => {
    if (legId === activeLegId) return
    void queryClient.prefetchQuery(
      rowsQueryOptions(target, cut, point, browseOf(legViewOf(state, legId)), legId),
    )
  }
  const { sort, page, hidden } = activeTable.grid

  return (
    <div data-slot="rows-behind">
      <Section
        title={`Rows behind ${title}`}
        action={
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Tabs
            value={activeLegId}
            onValueChange={(next) => {
              if (typeof next === 'string') store.selectLeg(next, scopeKey)
            }}
            className="min-w-0 gap-0"
          >
            <TabsList variant="bar" aria-label="Metric legs" className="max-w-full overflow-x-auto">
              {legs.map((leg, index) => {
                const total =
                  leg.id === activeLegId ? activeQuery.data?.total : legQueries[index]?.data?.total
                return (
                  <TabsTrigger
                    key={leg.id}
                    value={leg.id}
                    onMouseEnter={() => prefetchLeg(leg.id)}
                    onFocus={() => prefetchLeg(leg.id)}
                  >
                    {leg.label}
                    {total !== undefined && <TabCount>{formatValue(total)}</TabCount>}
                  </TabsTrigger>
                )
              })}
            </TabsList>
          </Tabs>
          {activeLeg && (
            <span className="text-muted-foreground ms-auto font-mono text-xs">models.{activeLeg.model}</span>
          )}
        </div>
        {activeLeg && (
          <ResultsPane
            flush
            className="h-[34rem] flex-none"
            query={activeQuery}
            page={page}
            onPageChange={(next) =>
              store.reportFor(activeLegId, { type: 'page-changed', page: next }, scopeKey)
            }
            sort={sort}
            onSortChange={(next) =>
              store.reportFor(activeLegId, { type: 'sort-changed', sort: next }, scopeKey)
            }
            filters={activeTable.filters}
            onFiltersChange={(next) => store.filterFor(activeLegId, next, scopeKey)}
            hidden={hidden}
            onHiddenChange={(next) =>
              store.reportFor(activeLegId, { type: 'columns-hidden', hidden: next }, scopeKey)
            }
            emptyMessage={
              activeTable.filters.length > 0 ? 'No rows match these filters' : 'This point has no rows'
            }
            toolbar={
              <FilterBadges
                filters={activeTable.filters}
                data={activeQuery.data}
                onChange={(next) => store.filterFor(activeLegId, next, scopeKey)}
              />
            }
          />
        )}
      </Section>
    </div>
  )
}

export function RowsBehind(props: RowsBehindProps) {
  if (props.legs.length > 1) return <MultiLegRowsBehind {...props} />
  return <SingleLegRowsBehind {...props} />
}
