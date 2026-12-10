import { expect, test } from 'bun:test'
import {
  buildPreviewTables,
  createCommunityTablesStore,
  formatColumnType,
  resolveActiveTable,
} from '~/features/community/community-tables-store'
import type { CommunityConnectorDetail } from '~/lib/engine'

type Stream = CommunityConnectorDetail['streams'][number]

function stream(overrides: Partial<Stream> & Pick<Stream, 'name'>): Stream {
  return {
    syncMode: 'snapshot',
    primaryKey: ['id'],
    columns: 2,
    parent: null,
    script: null,
    problems: [],
    columnList: [
      { name: 'id', type: 'VARCHAR', role: 'pk', description: null },
      { name: 'name', type: 'VARCHAR', role: null, description: null },
    ],
    childTables: [],
    ...overrides,
  }
}

test('a connector tables store starts unselected and selects a table without redundant notifications', () => {
  const tables = createCommunityTablesStore()
  const seen: (string | null)[] = []
  tables.subscribe(() => void seen.push(tables.getSnapshot()))

  expect(tables.getSnapshot()).toBeNull()
  tables.select('card')
  tables.select('card')
  tables.select('set')

  expect(tables.getSnapshot()).toBe('set')
  expect(seen).toEqual(['card', 'set'])
})

test('buildPreviewTables includes streams and child tables with join metadata', () => {
  const tables = buildPreviewTables([
    stream({
      name: 'card',
      syncMode: 'incremental',
      childTables: [
        {
          name: 'card_color',
          parentKey: ['card_id'],
          columns: [
            { name: 'card_id', type: 'VARCHAR', role: 'fk', description: null },
            { name: 'value', type: 'VARCHAR', role: null, description: null },
          ],
        },
      ],
    }),
    stream({ name: 'set' }),
  ])

  expect(
    tables.map((table) => ({ name: table.name, syncLabel: table.syncLabel, isChild: table.isChild })),
  ).toEqual([
    { name: 'card', syncLabel: 'incremental', isChild: false },
    { name: 'card_color', syncLabel: 'child of card', isChild: true },
    { name: 'set', syncLabel: 'snapshot', isChild: false },
  ])
  expect(tables[0]?.footer).toBe('Child tables: card_color')
  expect(tables[1]?.footer).toBe('Child table of card (card_id)')
  expect(tables[2]?.footer).toBeNull()
})

test('resolveActiveTable falls back to the first table when unselected or missing', () => {
  const tables = buildPreviewTables([stream({ name: 'set' }), stream({ name: 'card' })])

  expect(resolveActiveTable(tables, null)?.name).toBe('set')
  expect(resolveActiveTable(tables, 'card')?.name).toBe('card')
  expect(resolveActiveTable(tables, 'missing')?.name).toBe('set')
  expect(resolveActiveTable([], 'card')).toBeUndefined()
})

test('formatColumnType maps DuckDB types to readable lowercase labels', () => {
  expect(formatColumnType('VARCHAR')).toBe('text')
  expect(formatColumnType('BIGINT')).toBe('integer')
  expect(formatColumnType('DOUBLE')).toBe('number')
  expect(formatColumnType('BOOLEAN')).toBe('boolean')
  expect(formatColumnType('DATE')).toBe('date')
  expect(formatColumnType('TIMESTAMP')).toBe('timestamp')
  expect(formatColumnType('DECIMAL(18,4)')).toBe('decimal')
})
