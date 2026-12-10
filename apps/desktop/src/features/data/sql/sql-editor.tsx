import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { CodeIcon } from 'lucide-react'
import { CopyIcon, SqlIcon } from '~/components/icons'
import { CodeEditor } from '~/components/code-editor'
import { Shortcut } from '~/components/shortcut'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { ResultsPane } from '~/features/data/sql/results-pane'
import { formatWarningCount } from '~/features/data/sql/sql-diagnostics-model'
import { SqlDiagnosticsPanel, SqlProfileButton } from '~/features/data/sql/sql-diagnostics-panel'
import {
  activeSql,
  canRun,
  hasRun,
  runsSelection,
  type SqlEditorEvent,
  type SqlEditorState,
} from '~/features/data/sql/sql-editor-reducer'
import { duckdbSql } from '~/features/data/sql/sql-language'
import { useSqlDiagnostics } from '~/features/data/sql/use-sql-diagnostics'
import { client } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { formatSql } from '~/lib/format-sql'
import { queryKeys } from '~/lib/query-keys'

function countLabel(count: number, singular: string, pluralWord: string) {
  return `${formatValue(count)} ${count === 1 ? singular : pluralWord}`
}

export function SqlEditor({
  table,
  state,
  dispatch,
}: {
  table?: string
  state: SqlEditorState
  dispatch: (event: SqlEditorEvent) => void
}) {
  const { draft, ran } = state
  const asksForQuery = !hasRun(state)
  const { sort, page, hidden } = state.grid
  const schema = useQuery({ queryKey: queryKeys.schema, queryFn: client.schema })
  const language = duckdbSql(schema.data ?? {}, table)
  const diagnostics = useSqlDiagnostics(activeSql(state), true)

  const query = useQuery({
    queryKey: queryKeys.sql(ran, sort, page),
    queryFn: () => client.query(ran, { sort, offset: page.pageIndex * page.pageSize, limit: page.pageSize }),
    enabled: !asksForQuery,
    placeholderData: keepPreviousData,
    retry: false,
  })

  const runLabel = runsSelection(state) ? 'Run selection' : 'Run'

  return (
    <ResultsPane
      query={query}
      page={page}
      onPageChange={(next) => dispatch({ type: 'page-changed', page: next })}
      sort={sort}
      onSortChange={(next) => dispatch({ type: 'sort-changed', sort: next })}
      hidden={hidden}
      onHiddenChange={(next) => dispatch({ type: 'columns-hidden', hidden: next })}
      hideSqlToggle
      emptyMessage="The query returned no rows"
      placeholder={
        asksForQuery ? (
          <Empty size="sm">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <SqlIcon />
              </EmptyMedia>
              <EmptyTitle>No results yet</EmptyTitle>
              <EmptyDescription>Write a query and press Run.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : undefined
      }
      header={
        <Panel surface="card" data-slot="sql-editor-panel">
          <PanelHeader className="justify-between">
            <div className="flex min-w-0 items-center gap-2">
              <CodeIcon className="text-muted-foreground size-3.5 shrink-0" />
              <span className="text-foreground text-xs font-medium">Query SQL</span>
              {query.data && (
                <Badge variant="success" mono className="tabular-nums">
                  {query.data.durationMs} ms
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-1">
              <Button
                variant="plain"
                size="sm"
                disabled={!canRun(state)}
                onClick={() => dispatch({ type: 'draft-edited', draft: formatSql(draft) })}
              >
                Format
              </Button>
              <Button
                variant="plain"
                size="icon-sm"
                aria-label="Copy SQL"
                tooltip="Copy SQL"
                disabled={!canRun(state)}
                onClick={() => void navigator.clipboard.writeText(draft)}
              >
                <CopyIcon />
              </Button>
            </div>
          </PanelHeader>

          <CodeEditor
            variant="embedded"
            value={draft}
            onChange={(next) => dispatch({ type: 'draft-edited', draft: next })}
            onSubmit={(text) => dispatch({ type: 'mod-enter-pressed', sql: text })}
            onSelectionChange={(selection) => dispatch({ type: 'selection-changed', selection })}
            extensions={language}
            aria-label="SQL query"
            className="max-h-72 min-h-40"
          />

          <PanelFooter className="justify-between">
            <div className="flex items-center gap-2">
              <Button
                disabled={!canRun(state)}
                tooltip={
                  <>
                    {runLabel}
                    <Shortcut keys="Mod-Enter" />
                  </>
                }
                onClick={() => dispatch({ type: 'run-clicked' })}
              >
                {runLabel}
              </Button>
              <SqlProfileButton
                disabled={!diagnostics.canProfile}
                loading={diagnostics.profileLoading}
                onClick={diagnostics.runProfile}
              />
            </div>
            {diagnostics.warnings.length > 0 && (
              <Badge variant="warning" className="tabular-nums">
                {formatWarningCount(diagnostics.warnings.length)}
              </Badge>
            )}
          </PanelFooter>

          <SqlDiagnosticsPanel
            surface="attached"
            warnings={diagnostics.warnings}
            profileState={diagnostics.profileState}
            lintLoading={diagnostics.lintLoading}
            onDismissProfile={diagnostics.clearProfile}
          />
        </Panel>
      }
      toolbar={
        query.data ? (
          <span className="text-muted-foreground text-2xs tabular-nums">
            {countLabel(query.data.total, 'row', 'rows')} ·{' '}
            {countLabel(query.data.columns.length, 'column', 'columns')}
          </span>
        ) : undefined
      }
    />
  )
}
