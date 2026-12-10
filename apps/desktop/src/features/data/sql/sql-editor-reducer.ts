import {
  gridView,
  gridViewReducer,
  viewOfNewResult,
  type GridView,
  type GridViewEvent,
} from '~/features/data/tables/grid-view-reducer'

export type SqlEditorState = { draft: string; selection: string; ran: string; grid: GridView }

export type SqlEditorEvent =
  | GridViewEvent
  | { type: 'draft-edited'; draft: string }
  | { type: 'selection-changed'; selection: string }
  | { type: 'run-clicked' }
  | { type: 'mod-enter-pressed'; sql: string }
  | { type: 'query-opened'; sql: string }

export const sqlEditorState = (sql: string): SqlEditorState => ({
  draft: sql,
  selection: '',
  ran: sql,
  grid: gridView([]),
})

export function sqlEditorReducer(state: SqlEditorState, event: SqlEditorEvent): SqlEditorState {
  switch (event.type) {
    case 'sort-changed':
    case 'page-changed':
    case 'columns-hidden':
      return { ...state, grid: gridViewReducer(state.grid, event) }
    case 'draft-edited':
      return { ...state, draft: event.draft }
    case 'selection-changed':
      return { ...state, selection: event.selection }
    case 'run-clicked':
      return withRun(state, activeSql(state))
    case 'mod-enter-pressed':
      return withRun(state, event.sql)
    case 'query-opened':
      return withRun({ ...state, draft: event.sql }, event.sql)
  }
}

const withRun = (state: SqlEditorState, sql: string): SqlEditorState => ({
  ...state,
  ran: sql,
  grid: viewOfNewResult(state.grid),
})

export const runsSelection = (state: SqlEditorState) => state.selection.trim() !== ''

export const activeSql = (state: SqlEditorState) => (runsSelection(state) ? state.selection : state.draft)

export const canRun = (state: SqlEditorState) => state.draft.trim() !== ''

export const hasRun = (state: SqlEditorState) => state.ran.trim() !== ''
