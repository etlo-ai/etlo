import { expect, test } from 'bun:test'
import {
  clauseLabel,
  lineageHasTable,
  partialNodeTarget,
  selectableLineageColumns,
} from '~/features/data/tables/lineage-panel-model'

test('selectableLineageColumns merges grid and lineage columns without case duplicates and keeps the selected column', () => {
  expect(
    selectableLineageColumns(
      [{ name: 'id' }, { name: 'Amount' }],
      [
        { column: 'amount', upstream: [] },
        { column: 'created_at', upstream: [] },
      ],
      'custom_col',
    ),
  ).toEqual(['id', 'Amount', 'created_at', 'custom_col'])
})

test('selectableLineageColumns does not duplicate the selected column when already present', () => {
  expect(selectableLineageColumns([{ name: 'amount' }], undefined, 'AMOUNT')).toEqual(['amount'])
})

test('clauseLabel formats every SQL filter clause for display', () => {
  expect(clauseLabel('where')).toBe('WHERE')
  expect(clauseLabel('join')).toBe('JOIN')
  expect(clauseLabel('group_by')).toBe('GROUP BY')
  expect(clauseLabel('having')).toBe('HAVING')
  expect(clauseLabel('qualify')).toBe('QUALIFY')
  expect(clauseLabel('order_by')).toBe('ORDER BY')
})

test('partialNodeTarget resolves models to tables and widgets to their dashboards', () => {
  expect(
    partialNodeTarget({
      kind: 'model',
      id: 'models.deals',
      label: 'models.deals',
      dashboardId: null,
      reason: 'SQL failed to parse',
    }),
  ).toEqual({ kind: 'table', table: 'models.deals' })

  expect(
    partialNodeTarget({
      kind: 'widget',
      id: 'revenue',
      label: 'Sales / Revenue',
      dashboardId: 'sales',
      reason: 'Dynamic query()',
    }),
  ).toEqual({ kind: 'dashboard', id: 'sales' })

  expect(
    partialNodeTarget({
      kind: 'widget',
      id: 'orphan',
      label: 'Orphan',
      dashboardId: null,
      reason: 'Dynamic query()',
    }),
  ).toBeNull()
})

test('a project lineage read before a table existed does not have it, and is asked for again', () => {
  const project = { tables: [{ target: { table: 'models.deals' } }] }

  expect(lineageHasTable(project, 'models.deals')).toBe(true)
  expect(lineageHasTable(project, 'models.made_a_moment_ago')).toBe(false)
  expect(lineageHasTable(undefined, 'models.deals')).toBe(false)
})
