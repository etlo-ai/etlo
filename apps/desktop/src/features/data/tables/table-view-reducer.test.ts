import { expect, test } from 'bun:test'
import type { ColumnFilter } from '~/lib/engine'
import type { SqlEditorEvent } from '~/features/data/sql/sql-editor-reducer'
import {
  editorSql,
  tableViewReducer,
  tableViewState,
  type TableViewEvent,
} from '~/features/data/tables/table-view-reducer'

const acme: ColumnFilter = { column: 'name', op: 'eq', value: 'acme' }
const recent: ColumnFilter = { column: 'created', op: 'gt', value: '2026-01-01' }
const after = (events: TableViewEvent[], filters: ColumnFilter[] = []) =>
  events.reduce(tableViewReducer, { ...tableViewState(), filters })
const thirdPage: TableViewEvent = { type: 'page-changed', page: { pageIndex: 2, pageSize: 50 } }
const byName: TableViewEvent = { type: 'sort-changed', sort: [{ column: 'name', desc: false }] }
const inEditor = (event: SqlEditorEvent): TableViewEvent => ({ type: 'in-editor', event })
const typed = (draft: string): SqlEditorEvent => ({ type: 'draft-edited', draft })
const editorPage = { type: 'page-changed', page: { pageIndex: 3, pageSize: 25 } } satisfies SqlEditorEvent

test('a table opens on its data, unfiltered, with the sync columns hidden and inline SQL closed', () => {
  expect(after([])).toEqual({
    tab: 'data',
    filters: [],
    grid: { sort: [], page: { pageIndex: 0, pageSize: 50 }, hidden: ['_sync_errors', '_synced_at'] },
    sql: { kind: 'untouched' },
    lineageColumn: null,
  })
})

test('a new filter goes back to the first page and keeps the sort', () => {
  const state = after([byName, thirdPage, { type: 'filters-changed', filters: [acme] }])
  expect(state.filters).toEqual([acme])
  expect(state.grid).toMatchObject({ sort: [{ column: 'name', desc: false }], page: { pageIndex: 0 } })
})

test('removing one filter keeps the others and goes back to the first page', () => {
  const state = after([thirdPage, { type: 'filter-removed', filter: acme }], [acme, recent])
  expect(state.filters).toEqual([recent])
  expect(state.grid.page.pageIndex).toBe(0)
})

test('Clear filters drops them all and goes back to the first page', () => {
  const state = after([thirdPage, { type: 'filters-cleared' }], [acme, recent])
  expect(state.filters).toEqual([])
  expect(state.grid.page.pageIndex).toBe(0)
})

test('a new sort on a later page goes back to the first page and keeps the filters', () => {
  const state = after([thirdPage, byName], [acme])
  expect(state.grid.page.pageIndex).toBe(0)
  expect(state.filters).toEqual([acme])
})

test('opening the inline SQL editor seeds it with the table query while staying on the Data tab', () => {
  const state = after([{ type: 'sql-editor-opened', sql: 'select * from t' }])
  expect(state).toMatchObject({
    tab: 'data',
    sql: {
      kind: 'browse',
      open: true,
      editor: { draft: 'select * from t', ran: 'select * from t' },
    },
  })
})

test('closing and reopening the inline SQL editor preserves the draft and editor grid state', () => {
  const state = after([
    { type: 'sql-editor-opened', sql: 'select * from t' },
    inEditor(typed('select 2')),
    inEditor(editorPage),
    { type: 'sql-editor-closed' },
    byName,
    { type: 'sql-editor-opened', sql: 'select * from t order by name' },
  ])
  expect(state.tab).toBe('data')
  expect(state.sql).toMatchObject({
    kind: 'browse',
    open: true,
    editor: {
      draft: 'select 2',
      ran: 'select * from t',
      grid: { page: editorPage.page },
    },
  })
})

test('running a query in the inline editor switches the grid to custom SQL results and clearing returns to table browse', () => {
  const ran = after([
    { type: 'sql-editor-opened', sql: 'select * from t' },
    inEditor(typed('select 42 as answer')),
    inEditor({ type: 'run-clicked' }),
  ])
  expect(ran.sql).toMatchObject({
    kind: 'custom',
    editor: { ran: 'select 42 as answer' },
  })

  const cleared = tableViewReducer(ran, { type: 'custom-sql-cleared', sql: 'select * from t' })
  expect(cleared.sql).toMatchObject({
    kind: 'browse',
    editor: { draft: 'select * from t' },
  })
})

test('closing or reopening the inline SQL editor clears stale selection and blank submits do not enter custom SQL', () => {
  const withSelection = after([
    { type: 'sql-editor-opened', sql: 'select * from t' },
    inEditor({ type: 'selection-changed', selection: 'select 1' }),
    { type: 'sql-editor-closed' },
    { type: 'sql-editor-opened', sql: 'select * from t' },
  ])
  expect(withSelection.sql).toMatchObject({ editor: { selection: '' } })

  const afterBlankSubmit = after([
    { type: 'sql-editor-opened', sql: 'select * from t' },
    inEditor(typed('   ')),
    inEditor({ type: 'mod-enter-pressed', sql: '   ' }),
    inEditor({ type: 'run-clicked' }),
  ])
  expect(afterBlankSubmit.sql.kind).toBe('browse')
})

test("the editor's grid and the table's are apart: a sort or a page in one leaves the other as it was", () => {
  const state = after([
    thirdPage,
    { type: 'sql-editor-opened', sql: 'select 1' },
    inEditor({ type: 'sort-changed', sort: [{ column: 'n' }] }),
  ])
  expect(state.grid).toMatchObject({ sort: [], page: { pageIndex: 2 } })
  expect(state.sql).toMatchObject({ editor: { grid: { sort: [{ column: 'n' }] } } })
  expect(tableViewReducer(state, byName).sql).toBe(state.sql)
})

test('what happens in an editor that is not open changes nothing', () => {
  const before = after([byName])
  expect(tableViewReducer(before, inEditor(typed('select 2')))).toBe(before)
})

test('the editor opens on the query the table ran, or on the whole table before it has run one', () => {
  expect(editorSql('raw.users', 'select * from raw.users where name = 1')).toBe(
    'select * from raw.users where name = 1',
  )
  expect(editorSql('raw.users', undefined)).toBe('select *\nfrom raw.users')
})

test('the Lineage tab switches to lineage without dropping filters, sort, page or editor', () => {
  const before = after([byName, thirdPage, { type: 'sql-editor-opened', sql: 'select 1' }], [acme])
  const state = tableViewReducer(before, { type: 'lineage-tab-clicked' })
  expect(state).toEqual({ ...before, tab: 'lineage' })
  expect(state.lineageColumn).toBeNull()
})

test('picking a lineage column opens the Lineage tab focused on that column and preserves it across tab switches', () => {
  const state = after([
    { type: 'lineage-column-picked', column: 'amount' },
    { type: 'data-tab-clicked' },
    { type: 'lineage-tab-clicked' },
  ])
  expect(state.tab).toBe('lineage')
  expect(state.lineageColumn).toBe('amount')
})

test('picking null for lineage column resets to table-level lineage', () => {
  const state = after([
    { type: 'lineage-column-picked', column: 'amount' },
    { type: 'lineage-column-picked', column: null },
  ])
  expect(state.tab).toBe('lineage')
  expect(state.lineageColumn).toBeNull()
})

test('the Checks tab switches to checks without dropping filters, sort, page, editor, or lineage column', () => {
  const before = after(
    [
      byName,
      thirdPage,
      { type: 'sql-editor-opened', sql: 'select 1' },
      { type: 'lineage-column-picked', column: 'id' },
    ],
    [acme],
  )
  const state = tableViewReducer(before, { type: 'checks-tab-clicked' })
  expect(state).toEqual({ ...before, tab: 'checks' })
})
