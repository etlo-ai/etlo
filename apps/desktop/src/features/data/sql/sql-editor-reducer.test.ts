import { expect, test } from 'bun:test'
import {
  activeSql,
  canRun,
  hasRun,
  runsSelection,
  sqlEditorReducer,
  sqlEditorState,
  type SqlEditorEvent,
} from '~/features/data/sql/sql-editor-reducer'

const after = (events: SqlEditorEvent[], sql = 'select 1') =>
  events.reduce(sqlEditorReducer, sqlEditorState(sql))
const typed = (draft: string): SqlEditorEvent => ({ type: 'draft-edited', draft })
const selected = (selection: string): SqlEditorEvent => ({ type: 'selection-changed', selection })
const sorted: SqlEditorEvent = { type: 'sort-changed', sort: [{ column: 'n', desc: true }] }
const hid: SqlEditorEvent = { type: 'columns-hidden', hidden: ['n'] }
const thirdPage: SqlEditorEvent = { type: 'page-changed', page: { pageIndex: 2, pageSize: 25 } }

test('the editor opens with its query in the editor and run, unsorted, every column shown', () => {
  expect(after([])).toEqual({
    draft: 'select 1',
    selection: '',
    ran: 'select 1',
    grid: { sort: [], page: { pageIndex: 0, pageSize: 50 }, hidden: [] },
  })
})

test('typing changes the draft and not what was run', () => {
  expect(after([typed('select 2')])).toMatchObject({ draft: 'select 2', ran: 'select 1' })
})

test('Run runs the draft when nothing is selected', () => {
  expect(after([typed('select 2'), { type: 'run-clicked' }]).ran).toBe('select 2')
})

test('Run runs the selection when there is one', () => {
  const state = after([typed('select 2; select 3'), selected('select 3')])
  expect(runsSelection(state)).toBe(true)
  expect(sqlEditorReducer(state, { type: 'run-clicked' }).ran).toBe('select 3')
})

test('a selection of only blanks is no selection: Run runs the draft', () => {
  const state = after([typed('select 2'), selected('  ')])
  expect(runsSelection(state)).toBe(false)
  expect(sqlEditorReducer(state, { type: 'run-clicked' }).ran).toBe('select 2')
})

test('⌘↵ runs the text the editor hands over, selection or whole query', () => {
  expect(after([typed('select 2'), { type: 'mod-enter-pressed', sql: 'select 9' }]).ran).toBe('select 9')
})

test('running a query shows its result unsorted, with every column, from the first page at the same size', () => {
  const state = after([sorted, hid, thirdPage, { type: 'run-clicked' }])
  expect(state.grid).toEqual({ sort: [], page: { pageIndex: 0, pageSize: 25 }, hidden: [] })
})

test('running the same query again still starts its result over', () => {
  expect(after([sorted, { type: 'run-clicked' }]).grid.sort).toEqual([])
})

test('running keeps the draft and the selection as they were', () => {
  expect(after([typed('select 2; select 3'), selected('select 3'), { type: 'run-clicked' }])).toMatchObject({
    draft: 'select 2; select 3',
    selection: 'select 3',
  })
})

test('a query opened in the editor while another is typed takes its place and runs, at the same page size', () => {
  const state = after([typed('select 2'), sorted, hid, thirdPage, { type: 'query-opened', sql: 'select 3' }])
  expect(state).toMatchObject({ draft: 'select 3', ran: 'select 3' })
  expect(state.grid).toEqual({ sort: [], page: { pageIndex: 0, pageSize: 25 }, hidden: [] })
})

test('sorting the result goes back to its first page', () => {
  expect(after([thirdPage, sorted]).grid.page).toEqual({ pageIndex: 0, pageSize: 25 })
})

test('Run needs a draft that is more than blanks', () => {
  expect(canRun(after([typed(' \n ')]))).toBe(false)
  expect(canRun(after([]))).toBe(true)
})

test('a blank query run leaves the editor asking for one', () => {
  expect(hasRun(after([], ''))).toBe(false)
  expect(hasRun(after([typed('select 2'), { type: 'mod-enter-pressed', sql: ' ' }]))).toBe(false)
  expect(hasRun(after([]))).toBe(true)
})

test('activeSql returns the selection when non-blank and the draft otherwise', () => {
  expect(activeSql(after([typed('select 1; select 2')]))).toBe('select 1; select 2')
  expect(activeSql(after([typed('select 1; select 2'), selected('  ')]))).toBe('select 1; select 2')
  expect(activeSql(after([typed('select 1; select 2'), selected('select 2')]))).toBe('select 2')
})
