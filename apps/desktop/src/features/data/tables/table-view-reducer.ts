import type { ColumnFilter } from '~/lib/engine'
import {
  sqlEditorReducer,
  sqlEditorState,
  type SqlEditorEvent,
  type SqlEditorState,
} from '~/features/data/sql/sql-editor-reducer'
import {
  gridView,
  gridViewReducer,
  onFirstPage,
  type GridView,
  type GridViewEvent,
} from '~/features/data/tables/grid-view-reducer'

export type TableTab = 'data' | 'checks' | 'lineage'

type TableSqlState =
  | { kind: 'untouched' }
  | { kind: 'browse'; open: boolean; editor: SqlEditorState }
  | { kind: 'custom'; open: boolean; editor: SqlEditorState }

export type TableViewState = {
  tab: TableTab
  filters: ColumnFilter[]
  grid: GridView
  sql: TableSqlState
  lineageColumn: string | null
}

export type TableViewEvent =
  | GridViewEvent
  | { type: 'filters-changed'; filters: ColumnFilter[] }
  | { type: 'filter-removed'; filter: ColumnFilter }
  | { type: 'filters-cleared' }
  | { type: 'data-tab-clicked' }
  | { type: 'checks-tab-clicked' }
  | { type: 'lineage-tab-clicked' }
  | { type: 'lineage-column-picked'; column: string | null }
  | { type: 'sql-editor-opened'; sql: string }
  | { type: 'sql-editor-closed' }
  | { type: 'custom-sql-cleared'; sql: string }
  | { type: 'in-editor'; event: SqlEditorEvent }

export const tableViewState = (): TableViewState => ({
  tab: 'data',
  filters: [],
  grid: gridView(['_sync_errors', '_synced_at']),
  sql: { kind: 'untouched' },
  lineageColumn: null,
})

export function tableViewReducer(state: TableViewState, event: TableViewEvent): TableViewState {
  switch (event.type) {
    case 'sort-changed':
    case 'page-changed':
    case 'columns-hidden':
      return { ...state, grid: gridViewReducer(state.grid, event) }
    case 'filters-changed':
      return filtered(state, event.filters)
    case 'filter-removed':
      return filtered(
        state,
        state.filters.filter((filter) => filter !== event.filter),
      )
    case 'filters-cleared':
      return filtered(state, [])
    case 'data-tab-clicked':
      return { ...state, tab: 'data' }
    case 'checks-tab-clicked':
      return { ...state, tab: 'checks' }
    case 'lineage-tab-clicked':
      return { ...state, tab: 'lineage' }
    case 'lineage-column-picked':
      return { ...state, tab: 'lineage', lineageColumn: event.column }
    case 'sql-editor-opened':
      return openedSqlEditor(state, event.sql)
    case 'sql-editor-closed':
      return closedSqlEditor(state)
    case 'custom-sql-cleared':
      return clearedCustomSql(state, event.sql)
    case 'in-editor':
      return updatedEditor(state, event.event)
  }
}

function openedSqlEditor(state: TableViewState, sql: string): TableViewState {
  if (state.sql.kind === 'untouched') {
    return { ...state, tab: 'data', sql: { kind: 'browse', open: true, editor: sqlEditorState(sql) } }
  }
  const editor = sqlEditorReducer(state.sql.editor, { type: 'selection-changed', selection: '' })
  return { ...state, tab: 'data', sql: { ...state.sql, open: true, editor } }
}

function closedSqlEditor(state: TableViewState): TableViewState {
  if (state.sql.kind === 'untouched') return state
  const editor = sqlEditorReducer(state.sql.editor, { type: 'selection-changed', selection: '' })
  return { ...state, sql: { ...state.sql, open: false, editor } }
}

function clearedCustomSql(state: TableViewState, sql: string): TableViewState {
  if (state.sql.kind === 'untouched') return state
  const editor = sqlEditorReducer(state.sql.editor, { type: 'draft-edited', draft: sql })
  return { ...state, sql: { kind: 'browse', open: state.sql.open, editor } }
}

function isBlankRun(editor: SqlEditorState, event: SqlEditorEvent): boolean {
  if (event.type === 'mod-enter-pressed') return event.sql.trim() === ''
  if (event.type === 'run-clicked') return editor.draft.trim() === ''
  return false
}

function updatedEditor(state: TableViewState, event: SqlEditorEvent): TableViewState {
  if (state.sql.kind === 'untouched' || isBlankRun(state.sql.editor, event)) return state
  const editor = sqlEditorReducer(state.sql.editor, event)
  const ran = event.type === 'run-clicked' || event.type === 'mod-enter-pressed'
  return { ...state, sql: { kind: ran ? 'custom' : state.sql.kind, open: state.sql.open, editor } }
}

const filtered = (state: TableViewState, filters: ColumnFilter[]): TableViewState => ({
  ...state,
  filters,
  grid: onFirstPage(state.grid),
})

export const editorSql = (table: string, baseSql: string | undefined) => baseSql ?? `select *\nfrom ${table}`
