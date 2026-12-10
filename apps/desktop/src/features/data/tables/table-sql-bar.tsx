import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDownIcon, ChevronUpIcon } from 'lucide-react'
import { CopyIcon, SqlIcon } from '~/components/icons'
import { CodeEditor } from '~/components/code-editor'
import { Shortcut } from '~/components/shortcut'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { FOCUS_RING } from '~/components/ui/focus'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { Skeleton } from '~/components/ui/skeleton'
import { SqlDiagnosticsPanel, SqlProfileButton } from '~/features/data/sql/sql-diagnostics-panel'
import {
  activeSql,
  canRun,
  runsSelection,
  type SqlEditorEvent,
  type SqlEditorState,
} from '~/features/data/sql/sql-editor-reducer'
import { duckdbSql } from '~/features/data/sql/sql-language'
import { useSqlDiagnostics } from '~/features/data/sql/use-sql-diagnostics'
import { extractSqlAnatomy, singleLineSql, type SqlClauseChip } from '~/features/data/tables/sql-anatomy'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { client, type ColumnFilter } from '~/lib/engine'
import { formatSql } from '~/lib/format-sql'
import { cn } from '~/lib/cn'
import { queryKeys } from '~/lib/query-keys'

interface TableSqlBarProps {
  table: string
  sqlText: string
  loading: boolean
  durationMs: number | undefined
  filters: readonly ColumnFilter[]
  sortCount: number
  columns: readonly { name: string }[]
  open: boolean
  customSql: boolean
  editor: SqlEditorState | undefined
  onOpen: () => void
  onClose: () => void
  onClearCustom: () => void
  onEditorEvent: (event: SqlEditorEvent) => void
}

const SKELETON_DELAY_MS = 150

function SqlBarCollapsedPreview({ loading, sqlText }: { loading: boolean; sqlText: string }) {
  const showSkeleton = useDelayedFlag(loading, SKELETON_DELAY_MS)
  if (loading) return showSkeleton ? <Skeleton className="h-3 w-64" /> : null
  return (
    <code className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-2xs">
      {singleLineSql(sqlText)}
    </code>
  )
}

function SqlBarHeader({
  sqlText,
  loading,
  copyValue,
  durationMs,
  anatomy,
  open,
  customSql,
  onFormat,
  onToggle,
}: {
  sqlText: string
  loading: boolean
  copyValue: string
  durationMs: number | undefined
  anatomy: readonly SqlClauseChip[]
  open: boolean
  customSql: boolean
  onFormat?: () => void
  onToggle: () => void
}) {
  return (
    <PanelHeader border="none" className="py-2">
      <CollapsibleTrigger
        className={cn('flex min-w-0 flex-[1_1_10rem] items-center gap-2 rounded-sm text-left', FOCUS_RING)}
      >
        <SqlIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="text-foreground shrink-0 text-xs font-medium">
          {customSql ? 'Custom SQL' : 'Query SQL'}
        </span>
        {durationMs !== undefined && (
          <Badge variant="success" mono className="tabular-nums">
            {durationMs} ms
          </Badge>
        )}
        {!open && <SqlBarCollapsedPreview loading={loading} sqlText={sqlText} />}
      </CollapsibleTrigger>

      {!open && anatomy.length > 0 && (
        <div className="hidden items-center gap-1.5 md:flex">
          {anatomy.slice(0, 3).map((chip) => (
            <Badge key={chip.clause} variant="outline" mono>
              <span className="text-muted-foreground me-1">{chip.clause}</span>
              {chip.summary}
            </Badge>
          ))}
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1.5">
        {open && onFormat && (
          <Button variant="plain" size="sm" onClick={onFormat}>
            Format
          </Button>
        )}
        <Button
          variant="plain"
          size="icon-sm"
          aria-label="Copy SQL"
          tooltip="Copy SQL"
          onClick={() => void navigator.clipboard.writeText(copyValue)}
        >
          <CopyIcon />
        </Button>
        <Button variant={open ? 'plain' : 'outline'} size="sm" onClick={onToggle}>
          {open ? (
            <>
              <ChevronUpIcon data-icon="inline-start" />
              Hide editor
            </>
          ) : (
            <>
              <ChevronDownIcon data-icon="inline-start" />
              Edit SQL
            </>
          )}
        </Button>
      </div>
    </PanelHeader>
  )
}

function SqlBarEditor({
  table,
  editor,
  columns,
  customSql,
  profileButton,
  onClearCustom,
  onEditorEvent,
}: {
  table: string
  editor: SqlEditorState
  columns: readonly { name: string }[]
  customSql: boolean
  profileButton: ReactNode
  onClearCustom: () => void
  onEditorEvent: (event: SqlEditorEvent) => void
}) {
  const schema = useQuery({ queryKey: queryKeys.schema, queryFn: client.schema })
  const language = duckdbSql(schema.data ?? {}, table)
  const runLabel = runsSelection(editor) ? 'Run selection' : 'Run'

  return (
    <div className="border-divider border-t">
      <CodeEditor
        variant="embedded"
        value={editor.draft}
        onChange={(draft) => onEditorEvent({ type: 'draft-edited', draft })}
        onSubmit={(sql) => onEditorEvent({ type: 'mod-enter-pressed', sql })}
        onSelectionChange={(selection) => onEditorEvent({ type: 'selection-changed', selection })}
        extensions={language}
        aria-label="SQL query"
        className="max-h-64 min-h-36"
      />
      <PanelFooter>
        <Button
          disabled={!canRun(editor)}
          tooltip={
            <>
              {runLabel}
              <Shortcut keys="Mod-Enter" />
            </>
          }
          onClick={() => onEditorEvent({ type: 'run-clicked' })}
        >
          {runLabel}
        </Button>
        {profileButton}
        {customSql && (
          <Button variant="outline" onClick={onClearCustom}>
            Back to table browse
          </Button>
        )}

        {columns.length > 0 && (
          <div className="ms-auto hidden min-w-0 items-center gap-1 overflow-x-auto lg:flex">
            <span className="text-muted-foreground shrink-0 text-2xs">Insert:</span>
            {columns.slice(0, 6).map((column) => (
              <Button
                key={column.name}
                variant="outline"
                size="xs"
                className="font-mono"
                aria-label={`Insert ${column.name}`}
                onClick={() =>
                  onEditorEvent({ type: 'draft-edited', draft: `${editor.draft} ${column.name}` })
                }
              >
                {column.name}
              </Button>
            ))}
          </div>
        )}
      </PanelFooter>
    </div>
  )
}

function ActiveSqlBarDiagnostics({
  table,
  sql,
  columns,
  customSql,
  editor,
  onClearCustom,
  onEditorEvent,
}: {
  table: string
  sql: string
  columns: readonly { name: string }[]
  customSql: boolean
  editor: SqlEditorState | undefined
  onClearCustom: () => void
  onEditorEvent: (event: SqlEditorEvent) => void
}) {
  const diagnostics = useSqlDiagnostics(sql, true)
  const profileButton = (
    <SqlProfileButton
      disabled={!diagnostics.canProfile}
      loading={diagnostics.profileLoading}
      onClick={diagnostics.runProfile}
    />
  )

  return (
    <>
      <CollapsibleContent>
        {editor && (
          <SqlBarEditor
            table={table}
            editor={editor}
            columns={columns}
            customSql={customSql}
            profileButton={profileButton}
            onClearCustom={onClearCustom}
            onEditorEvent={onEditorEvent}
          />
        )}
      </CollapsibleContent>
      <SqlDiagnosticsPanel
        surface="attached"
        warnings={diagnostics.warnings}
        profileState={diagnostics.profileState}
        lintLoading={diagnostics.lintLoading}
        onDismissProfile={diagnostics.clearProfile}
      />
    </>
  )
}

function barSqlState(input: {
  sqlText: string
  loading: boolean
  open: boolean
  customSql: boolean
  editor: SqlEditorState | undefined
  filters: readonly ColumnFilter[]
  sortCount: number
}) {
  const editing = input.open && input.editor !== undefined
  return {
    anatomy: input.loading
      ? []
      : extractSqlAnatomy(input.sqlText, input.customSql ? [] : input.filters, input.sortCount),
    copyValue: editing && input.editor ? input.editor.draft : input.sqlText,
    activeBarSql: editing && input.editor ? activeSql(input.editor) : input.sqlText,
    showActive: !input.loading && (input.open || input.customSql),
  }
}

export function TableSqlBar({
  table,
  sqlText,
  loading,
  durationMs,
  filters,
  sortCount,
  columns,
  open,
  customSql,
  editor,
  onOpen,
  onClose,
  onClearCustom,
  onEditorEvent,
}: TableSqlBarProps) {
  const { anatomy, copyValue, activeBarSql, showActive } = barSqlState({
    sqlText,
    loading,
    open,
    customSql,
    editor,
    filters,
    sortCount,
  })

  return (
    <div className="px-6 py-3">
      <Panel surface="card">
        <Collapsible open={open} onOpenChange={(next) => (next ? onOpen() : onClose())}>
          <SqlBarHeader
            sqlText={sqlText}
            loading={loading}
            copyValue={copyValue}
            durationMs={durationMs}
            anatomy={anatomy}
            open={open}
            customSql={customSql}
            onFormat={
              editor
                ? () => onEditorEvent({ type: 'draft-edited', draft: formatSql(editor.draft) })
                : undefined
            }
            onToggle={open ? onClose : onOpen}
          />
          {showActive && (
            <ActiveSqlBarDiagnostics
              table={table}
              sql={activeBarSql}
              columns={columns}
              customSql={customSql}
              editor={editor}
              onClearCustom={onClearCustom}
              onEditorEvent={onEditorEvent}
            />
          )}
        </Collapsible>
      </Panel>
    </div>
  )
}
