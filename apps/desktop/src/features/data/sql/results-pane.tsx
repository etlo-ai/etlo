import type { ReactNode } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import { TableIcon } from '~/components/icons'
import { ColumnsMenu, DataGrid, DataGridSkeleton, QueryError } from '~/components/data-grid'
import { DataGridPagination, type Page } from '~/components/data-grid/pagination'
import { Button } from '~/components/ui/button'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '~/components/ui/code-block'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { Spinner } from '~/components/ui/spinner'
import { createToggleStore } from '~/lib/store'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { BrowseResult, ColumnFilter, SortSpec } from '~/lib/engine'
import { cn } from '~/lib/cn'

const SKELETON_DELAY_MS = 150
const SLOW_RELOAD_DELAY_MS = 300

function SqlPanel({ result, actions }: { result: BrowseResult; actions?: ReactNode }) {
  const lines = useHighlightedCode(result.sql, 'sql')
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle>SQL</CodeBlockTitle>
        <span className="text-muted-foreground text-2xs tabular-nums">
          Ran in {result.durationMs} ms, with a count(*) for the total
        </span>
        <CodeBlockActions>
          {actions}
          <CodeBlockCopyButton value={result.sql} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent className="max-h-56">
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

interface ResultsPaneProps {
  query: UseQueryResult<BrowseResult>
  page: Page
  onPageChange: (page: Page) => void
  sort: SortSpec[]
  onSortChange: (sort: SortSpec[]) => void
  filters?: ColumnFilter[]
  onFiltersChange?: (filters: ColumnFilter[]) => void
  hidden: string[]
  onHiddenChange: (hidden: string[]) => void
  onColumnLineage?: (column: string) => void
  emptyMessage: ReactNode
  placeholder?: ReactNode
  header?: ReactNode
  toolbar?: ReactNode
  diagnostics?: ReactNode
  sqlActions?: ReactNode
  hideSqlToggle?: boolean
  flush?: boolean
  className?: string
}

export function ResultsPane({
  query,
  page,
  onPageChange,
  sort,
  onSortChange,
  filters,
  onFiltersChange,
  hidden,
  onHiddenChange,
  onColumnLineage,
  emptyMessage,
  placeholder,
  header,
  toolbar,
  diagnostics,
  sqlActions,
  hideSqlToggle = false,
  flush = false,
  className,
}: ResultsPaneProps) {
  const sqlPanel = useLocalStore(createToggleStore)
  const showSql = useStore(sqlPanel)
  const data = query.data
  const slowFetch = useDelayedFlag(query.isFetching, SLOW_RELOAD_DELAY_MS)
  const slowReload = useDelayedFlag(query.isPlaceholderData, SLOW_RELOAD_DELAY_MS)
  const showSkeleton = useDelayedFlag(!data && !query.error && placeholder === undefined, SKELETON_DELAY_MS)
  const shownPageIndex =
    data && query.isPlaceholderData && data.limit > 0 ? Math.floor(data.offset / data.limit) : page.pageIndex
  const hasTopSection =
    header !== undefined || diagnostics !== undefined || (!hideSqlToggle && showSql && data)

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      {hasTopSection && (
        <div className={cn('flex flex-col gap-3 pb-3', !flush && 'px-6 pt-3')}>
          {header}
          {diagnostics}
          {!hideSqlToggle && showSql && data && <SqlPanel result={data} actions={sqlActions} />}
        </div>
      )}

      <Panel className={cn('min-h-0 flex-1', !flush && 'mx-6 mb-4', !flush && !hasTopSection && 'mt-3')}>
        <PanelHeader>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <TableIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="text-foreground text-xs font-medium">Results</span>
            {toolbar}
          </div>
          <div className="ms-auto flex items-center gap-1.5">
            {slowFetch && <Spinner className="text-muted-foreground mx-1 size-3.5" />}
            {data && <ColumnsMenu columns={data.columns} hidden={hidden} onHiddenChange={onHiddenChange} />}
            {!hideSqlToggle && (
              <Button
                variant={showSql ? 'secondary' : 'plain'}
                size="sm"
                aria-pressed={showSql}
                disabled={!data}
                onClick={sqlPanel.toggle}
              >
                View SQL
              </Button>
            )}
          </div>
        </PanelHeader>

        <div className="min-h-0 flex-1 overflow-auto [&_tbody_tr:last-child_td]:border-b-0">
          {query.error ? (
            <QueryError message={query.error.message} />
          ) : !data ? (
            (placeholder ?? (showSkeleton ? <DataGridSkeleton /> : null))
          ) : (
            <DataGrid
              columns={data.columns}
              rows={data.rows}
              offset={data.offset}
              stale={slowReload}
              sort={sort}
              onSortChange={onSortChange}
              filters={filters}
              onFiltersChange={onFiltersChange}
              hidden={hidden}
              onHiddenChange={onHiddenChange}
              onColumnLineage={onColumnLineage}
              emptyMessage={emptyMessage}
            />
          )}
        </div>

        <PanelFooter className={cn('block', !data && 'invisible')}>
          <DataGridPagination
            pageIndex={shownPageIndex}
            pageSize={page.pageSize}
            total={data?.total ?? 0}
            onChange={onPageChange}
          />
        </PanelFooter>
      </Panel>
    </div>
  )
}
