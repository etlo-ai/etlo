import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { XIcon } from 'lucide-react'
import { LineageIcon, ModelCheckIcon, TableIcon, WarningIcon } from '~/components/icons'
import { ColumnsMenu, DataGrid, DataGridSkeleton, QueryError } from '~/components/data-grid'
import { filterLabel } from '~/components/data-grid/column-header'
import type { ColumnKind } from '~/components/data-grid/column-header-store'
import { DataGridPagination } from '~/components/data-grid/pagination'
import { BackButton } from '~/components/back-button'
import { FixWithAgentButton } from '~/components/fix-with-agent-button'
import { Alert, AlertAction, AlertDescription } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderLeading,
  PageHeaderTitle,
} from '~/components/ui/page-header'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { Skeleton } from '~/components/ui/skeleton'
import { Spinner } from '~/components/ui/spinner'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { healthNote, isFailing, tableHealth, updatedLine } from '~/features/data/database/stream-health'
import { hasRun, type SqlEditorEvent } from '~/features/data/sql/sql-editor-reducer'
import { LineagePanel, projectLineageAhead } from '~/features/data/tables/lineage-panel'
import type { LineageTarget } from '~/features/data/tables/lineage-panel-model'
import {
  FixModelWithAgentButton,
  ModelCheckHealthBadge,
  ModelProblemBadge,
} from '~/features/data/tables/model-check-badge'
import { modelNameOf, modelProblem } from '~/features/data/tables/model-checks-model'
import { ModelChecksPanel } from '~/features/data/tables/model-checks-panel'
import { ModelMetadataBar } from '~/features/data/tables/model-metadata-bar'
import { tableRowsQuery } from '~/features/data/tables/table-rows-query'
import { TableSqlBar } from '~/features/data/tables/table-sql-bar'
import { editorSql, type TableTab, type TableViewEvent } from '~/features/data/tables/table-view-reducer'
import { dispatchTableView, useTableView } from '~/features/data/tables/table-view-store'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { useFixWithAgent } from '~/hooks/use-fix-with-agent'
import { client, type ColumnFilter, type ModelStatus } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'
import { cn } from '~/lib/cn'

function useSourceTable(table: string) {
  const overview = useQuery({ queryKey: queryKeys.overview, queryFn: () => client.overview() })
  for (const source of overview.data?.sources ?? []) {
    const found = source.tables.find((entry) => entry.name === table)
    if (found) return { source, table: found }
  }
  return undefined
}

function useModelStatus(modelName: string | null): ModelStatus | undefined {
  const overview = useQuery({ queryKey: queryKeys.overview, queryFn: () => client.overview() })
  if (modelName === null) return undefined
  return overview.data?.models.find((model) => model.name === modelName)
}

function FixStreamButton({ sourceId, stream }: { sourceId: string; stream: string }) {
  const fix = useFixWithAgent()
  return <FixWithAgentButton pending={fix.isPending} onFix={() => fix.mutate({ sourceId, stream })} />
}

function FailingTableNote({ table }: { table: string }) {
  const found = useSourceTable(table)
  if (!found || found.source.syncing) return null
  const { source } = found
  const health = tableHealth(source, found.table)
  if (!health || !isFailing(health)) return null
  return (
    <div className="mx-6 mt-3">
      <Alert variant={health.health === 'needs_you' ? 'destructive' : 'warning'}>
        <WarningIcon />
        <AlertDescription className="line-clamp-3">{healthNote(health)}</AlertDescription>
        {health.fixable && (
          <AlertAction>
            <FixStreamButton sourceId={source.id} stream={health.stream} />
          </AlertAction>
        )}
      </Alert>
    </div>
  )
}

function useModelProblem(model: ModelStatus) {
  const checks = useQuery({
    queryKey: queryKeys.modelChecks.one(model.name),
    queryFn: () => client.models.modelChecks(model.name),
  })
  return modelProblem(model, checks.data)
}

function ModelHealthBadge({ model }: { model: ModelStatus }) {
  const problem = useModelProblem(model)
  if (problem) return <ModelProblemBadge problem={problem} />
  return <ModelCheckHealthBadge status={model.checkStatus} />
}

function FailingModelNote({
  model,
  showChecksLink,
  onOpenChecks,
}: {
  model: ModelStatus
  showChecksLink: boolean
  onOpenChecks: () => void
}) {
  const problem = useModelProblem(model)
  if (!problem) return null
  return (
    <div className="mx-6 mt-3">
      <Alert variant={problem.tone === 'failed' ? 'destructive' : 'warning'}>
        <WarningIcon />
        <Tooltip disabled={problem.detail === null}>
          <TooltipTrigger render={<AlertDescription className="line-clamp-2" />}>
            {problem.summary}
          </TooltipTrigger>
          <TooltipContent className="max-w-sm break-words">{problem.detail}</TooltipContent>
        </Tooltip>
        <AlertAction>
          {showChecksLink && (
            <Button variant="ghost" size="sm" className="shrink-0" onClick={onOpenChecks}>
              View checks
            </Button>
          )}
          <FixModelWithAgentButton model={model.name} />
        </AlertAction>
      </Alert>
    </div>
  )
}

function TableUpdated({ table }: { table: string }) {
  const found = useSourceTable(table)
  const line = found && updatedLine(found.table)
  return line ? <> · {line}</> : null
}

function TableTabBar({
  tab,
  isModel,
  onSelect,
}: {
  tab: TableTab
  isModel: boolean
  onSelect: (tab: TableTab) => void
}) {
  const queryClient = useQueryClient()
  const warmLineage = () => void queryClient.prefetchQuery(projectLineageAhead)
  return (
    <Tabs value={tab} onValueChange={(next) => onSelect(next as TableTab)} className="ms-auto gap-0">
      <TabsList variant="bar">
        <TabsTrigger value="data">
          <TableIcon />
          Data
        </TabsTrigger>
        {isModel && (
          <TabsTrigger value="checks">
            <ModelCheckIcon />
            Checks
          </TabsTrigger>
        )}
        <TabsTrigger value="lineage" onPointerEnter={warmLineage} onFocus={warmLineage}>
          <LineageIcon />
          Lineage
        </TabsTrigger>
      </TabsList>
    </Tabs>
  )
}

const SKELETON_DELAY_MS = 150
const SLOW_RELOAD_DELAY_MS = 300

function RowsNotHere({ failed, showSkeleton }: { failed: boolean; showSkeleton: boolean }) {
  if (!failed) return showSkeleton ? <Skeleton className="my-0.5 h-3 w-44" /> : null
  return <p className="text-muted-foreground text-xs">Its rows couldn't be read</p>
}

function rowCountLabel(customSql: boolean, filterCount: number): string {
  if (customSql) return 'result rows'
  if (filterCount > 0) return 'matching rows'
  return 'rows'
}

function TableFilterBadges({
  customSql,
  filters,
  kinds,
  onClearCustom,
  onRemoveFilter,
  onClearFilters,
}: {
  customSql: boolean
  filters: readonly ColumnFilter[]
  kinds: ReadonlyMap<string, ColumnKind>
  onClearCustom: () => void
  onRemoveFilter: (filter: ColumnFilter) => void
  onClearFilters: () => void
}) {
  if (customSql) {
    return (
      <Badge className="pe-0.5">
        Custom SQL
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Exit custom SQL result"
          tooltip="Exit custom SQL result"
          onClick={onClearCustom}
        >
          <XIcon />
        </Button>
      </Badge>
    )
  }
  return (
    <>
      {filters.map((filter) => (
        <Badge key={filter.column} mono className="pe-0.5">
          {filterLabel(filter, kinds.get(filter.column))}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Remove filter on ${filter.column}`}
            tooltip="Remove filter"
            onClick={() => onRemoveFilter(filter)}
          >
            <XIcon />
          </Button>
        </Badge>
      ))}
      {filters.length > 1 && (
        <Button variant="ghost" size="xs" onClick={onClearFilters}>
          Clear filters
        </Button>
      )}
    </>
  )
}

function emptyTableMessage(customSql: boolean, filterCount: number): string {
  if (customSql) return 'The query returned no rows'
  if (filterCount > 0) return 'No rows match these filters'
  return 'This table is empty'
}

export function TableView({
  table,
  backTo,
  onBack,
  onNavigate,
}: {
  table: string
  backTo: string
  onBack: () => void
  onNavigate: (target: LineageTarget) => void
}) {
  const state = useTableView(table)
  const dispatch = (event: TableViewEvent) => dispatchTableView(table, event)
  const dispatchInEditor = (event: SqlEditorEvent) => dispatch({ type: 'in-editor', event })
  const modelName = modelNameOf(table)
  const modelStatus = useModelStatus(modelName)
  const { tab, filters, grid, sql, lineageColumn } = state
  const { sort, page, hidden } = grid
  const editor = sql.kind === 'untouched' ? undefined : sql.editor
  const sqlOpen = sql.kind !== 'untouched' && sql.open
  const customEditor = sql.kind === 'custom' && hasRun(sql.editor) ? sql.editor : undefined
  const customSql = sql.kind === 'custom'

  const browseQuery = useQuery({ ...tableRowsQuery(table, state), placeholderData: keepPreviousData })

  const editorGrid = customEditor?.grid ?? grid
  const editorRan = customEditor?.ran ?? ''
  const customQuery = useQuery({
    queryKey: queryKeys.sql(editorRan, editorGrid.sort, editorGrid.page),
    queryFn: () =>
      client.query(editorRan, {
        sort: editorGrid.sort,
        offset: editorGrid.page.pageIndex * editorGrid.page.pageSize,
        limit: editorGrid.page.pageSize,
      }),
    enabled: customEditor !== undefined,
    placeholderData: keepPreviousData,
    retry: false,
  })

  const activeQuery = customEditor ? customQuery : browseQuery
  const activeData = activeQuery.data
  const slowFetch = useDelayedFlag(activeData !== undefined && activeQuery.isFetching, SLOW_RELOAD_DELAY_MS)
  const slowReload = useDelayedFlag(activeQuery.isPlaceholderData, SLOW_RELOAD_DELAY_MS)
  const showSkeleton = useDelayedFlag(!activeData && !activeQuery.error, SKELETON_DELAY_MS)
  const browseData = browseQuery.data
  const kinds = new Map(browseData?.columns.map((column) => [column.name, column.kind]))
  const baseSql = editorSql(table, browseData?.baseSql)
  const sqlText = customEditor ? customEditor.ran : (browseData?.sql ?? baseSql)
  const activeSort = customEditor ? customEditor.grid.sort : sort
  const activePage = customEditor ? customEditor.grid.page : page
  const activeHidden = customEditor ? customEditor.grid.hidden : hidden
  const shownPageIndex =
    activeData && activeQuery.isPlaceholderData && activeData.limit > 0
      ? Math.floor(activeData.offset / activeData.limit)
      : activePage.pageIndex

  const selectTab = (next: TableTab) => {
    switch (next) {
      case 'data':
        dispatch({ type: 'data-tab-clicked' })
        break
      case 'checks':
        dispatch({ type: 'checks-tab-clicked' })
        break
      case 'lineage':
        dispatch({ type: 'lineage-tab-clicked' })
        break
    }
  }

  const navigateFromLineage = (target: LineageTarget) => {
    if (target.kind === 'table') {
      dispatchTableView(target.table, { type: 'lineage-tab-clicked' })
    }
    onNavigate(target)
  }

  const emptyMessage = emptyTableMessage(customSql, filters.length)

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader>
        <PageHeaderLeading hasBack>
          <BackButton to={backTo} onClick={onBack} />
          <PageHeaderTitle>{table}</PageHeaderTitle>
          <Badge variant="outline">{modelName !== null ? 'Model' : 'Source'}</Badge>
          {modelStatus && <ModelHealthBadge model={modelStatus} />}
          {modelName !== null && <ModelMetadataBar modelName={modelName} />}
        </PageHeaderLeading>
        <PageHeaderActions>
          <TableTabBar tab={tab} isModel={modelName !== null} onSelect={selectTab} />
        </PageHeaderActions>
      </PageHeader>

      {modelName === null ? (
        <FailingTableNote table={table} />
      ) : (
        modelStatus &&
        tab !== 'checks' && (
          <FailingModelNote
            model={modelStatus}
            showChecksLink
            onOpenChecks={() => dispatch({ type: 'checks-tab-clicked' })}
          />
        )
      )}

      {tab === 'checks' && modelName !== null && (
        <ModelChecksPanel modelName={modelName} modelStatus={modelStatus} />
      )}

      {tab === 'lineage' && (
        <LineagePanel
          table={table}
          column={lineageColumn}
          gridColumns={browseData?.columns}
          onSelectColumn={(column) => dispatch({ type: 'lineage-column-picked', column })}
          onNavigate={navigateFromLineage}
        />
      )}

      <div className={cn('flex min-h-0 flex-1 flex-col', tab !== 'data' && 'hidden')}>
        <TableSqlBar
          table={table}
          sqlText={sqlText}
          loading={!customSql && browseQuery.isPending}
          durationMs={activeData?.durationMs}
          filters={filters}
          sortCount={activeSort.length}
          columns={browseData?.columns ?? []}
          open={sqlOpen}
          customSql={customSql}
          editor={editor}
          onOpen={() => dispatch({ type: 'sql-editor-opened', sql: baseSql })}
          onClose={() => dispatch({ type: 'sql-editor-closed' })}
          onClearCustom={() => dispatch({ type: 'custom-sql-cleared', sql: baseSql })}
          onEditorEvent={dispatchInEditor}
        />

        <Panel className="mx-6 mb-4 min-h-0 flex-1">
          <PanelHeader>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <TableIcon className="text-muted-foreground size-3.5 shrink-0" />
              <span className="text-foreground text-xs font-medium">
                {customSql ? 'Query results' : 'Rows'}
              </span>
              {activeData ? (
                <span className="text-muted-foreground text-2xs tabular-nums">
                  {formatValue(activeData.total)} {rowCountLabel(customSql, filters.length)} ·{' '}
                  {activeData.columns.length} columns
                  {!customSql && <TableUpdated table={table} />}
                </span>
              ) : (
                <RowsNotHere failed={activeQuery.isError} showSkeleton={showSkeleton} />
              )}
              <TableFilterBadges
                customSql={customSql}
                filters={filters}
                kinds={kinds}
                onClearCustom={() => dispatch({ type: 'custom-sql-cleared', sql: baseSql })}
                onRemoveFilter={(filter) => dispatch({ type: 'filter-removed', filter })}
                onClearFilters={() => dispatch({ type: 'filters-cleared' })}
              />
            </div>
            <div className="ms-auto flex min-h-6 items-center gap-1.5">
              {slowFetch && <Spinner className="text-muted-foreground size-3.5" />}
              {activeData && (
                <ColumnsMenu
                  columns={activeData.columns}
                  hidden={activeHidden}
                  onHiddenChange={(next) =>
                    customSql
                      ? dispatchInEditor({ type: 'columns-hidden', hidden: next })
                      : dispatch({ type: 'columns-hidden', hidden: next })
                  }
                />
              )}
            </div>
          </PanelHeader>

          <div className="min-h-0 flex-1 overflow-auto [&_tbody_tr:last-child_td]:border-b-0">
            {activeQuery.error ? (
              <QueryError message={activeQuery.error.message} />
            ) : !activeData ? (
              showSkeleton && <DataGridSkeleton />
            ) : (
              <DataGrid
                columns={activeData.columns}
                rows={activeData.rows}
                offset={activeData.offset}
                stale={slowReload}
                sort={activeSort}
                onSortChange={(next) =>
                  customSql
                    ? dispatchInEditor({ type: 'sort-changed', sort: next })
                    : dispatch({ type: 'sort-changed', sort: next })
                }
                filters={customSql ? undefined : filters}
                onFiltersChange={
                  customSql ? undefined : (next) => dispatch({ type: 'filters-changed', filters: next })
                }
                hidden={activeHidden}
                onHiddenChange={(next) =>
                  customSql
                    ? dispatchInEditor({ type: 'columns-hidden', hidden: next })
                    : dispatch({ type: 'columns-hidden', hidden: next })
                }
                onColumnLineage={
                  customSql ? undefined : (column) => dispatch({ type: 'lineage-column-picked', column })
                }
                emptyMessage={emptyMessage}
              />
            )}
          </div>

          <PanelFooter className={cn('block', !activeData && 'invisible')}>
            <DataGridPagination
              pageIndex={shownPageIndex}
              pageSize={activePage.pageSize}
              total={activeData?.total ?? 0}
              onChange={(next) =>
                customSql
                  ? dispatchInEditor({ type: 'page-changed', page: next })
                  : dispatch({ type: 'page-changed', page: next })
              }
            />
          </PanelFooter>
        </Panel>
      </div>
    </div>
  )
}
