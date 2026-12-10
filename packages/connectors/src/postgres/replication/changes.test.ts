import { rawJson } from '@etlo/connector-sdk'
import { describe, expect, test } from 'bun:test'
import type { Table } from '../tables.ts'
import { ChangedRows } from './changes.ts'
import type { ColumnValue, RelationMessage } from './messages.ts'

const orders: Table = {
  schema: 'sales',
  table: 'Orders',
  cursor: null,
  replicaIdentity: 'carries the primary key',
  partitioned: false,
  stream: {
    name: 'sales_orders',
    primaryKey: ['id'],
    columns: { id: 'BIGINT', placed_by: 'VARCHAR', details: 'JSON' },
    syncMode: 'incremental',
  },
  columns: [
    {
      source: 'id',
      name: 'id',
      type: 'BIGINT',
      read: 'as-text',
      pgTypeName: 'int4',
      typeId: 23,
      declaredType: 'integer',
    },
    {
      source: 'Placed By',
      name: 'placed_by',
      type: 'VARCHAR',
      read: 'as-text',
      pgTypeName: 'text',
      typeId: 25,
      declaredType: 'text',
    },
    {
      source: 'details',
      name: 'details',
      type: 'JSON',
      read: 'as-text',
      pgTypeName: 'jsonb',
      typeId: 3802,
      declaredType: 'jsonb',
    },
  ],
}

const relation = (relationId: number, schema: string, name: string): RelationMessage => ({
  type: 'relation',
  relationId,
  schema,
  name,
  replicaIdentity: 'default',
  columns: [
    { name: 'details', isKey: false, typeId: 3802, typeModifier: -1 },
    { name: 'id', isKey: true, typeId: 23, typeModifier: -1 },
    { name: 'Placed By', isKey: false, typeId: 25, typeModifier: -1 },
  ],
})

const text = (value: string): ColumnValue => ({ kind: 'text', text: value })

const NULL: ColumnValue = { kind: 'null' }

function followed() {
  const rows = new ChangedRows([orders])
  rows.relation(relation(7, 'sales', 'Orders'))
  return rows
}

describe('a change to a followed table', () => {
  test('an insert is a record of its table, its columns named as the warehouse names them', () => {
    const [change] = followed().changesOf({
      type: 'insert',
      relationId: 7,
      values: [text('{"lines": 2}'), text('41'), text('Ana')],
    })
    expect(change).toEqual({
      stream: 'sales_orders',
      record: { id: '41', placed_by: 'Ana', details: rawJson('{"lines": 2}') },
    })
  })

  test('of two tables whose names read the same unquoted, a change lands in the one its relation names', () => {
    const dotted = (schema: string, table: string, stream: string): Table => ({
      ...orders,
      schema,
      table,
      stream: { ...orders.stream, name: stream },
    })
    const rows = new ChangedRows([dotted('a.b', 'c', 'a_b_c'), dotted('a', 'b.c', 'a_b_c_2')])
    rows.relation(relation(7, 'a', 'b.c'))
    rows.relation(relation(8, 'a.b', 'c'))
    const insert = (relationId: number) =>
      rows.changesOf({ type: 'insert', relationId, values: [NULL, text('41'), text('Ana')] })
    expect([insert(7), insert(8)].map(([change]) => change?.stream)).toEqual(['a_b_c_2', 'a_b_c'])
  })

  test('an update is the row as it is now', () => {
    const changes = followed().changesOf({
      type: 'update',
      relationId: 7,
      old: { kind: 'not-sent' },
      values: [NULL, text('41'), text('Bea')],
    })
    expect(changes).toEqual([
      { stream: 'sales_orders', record: { id: '41', placed_by: 'Bea', details: null } },
    ])
  })

  test('an update that changed the key is a tombstone for the old key, then the row under the new one', () => {
    const changes = followed().changesOf({
      type: 'update',
      relationId: 7,
      old: { kind: 'key', values: [NULL, text('41'), NULL] },
      values: [NULL, text('42'), text('Bea')],
    })
    expect(changes).toEqual([
      { stream: 'sales_orders', record: { id: '41', _deleted: true } },
      { stream: 'sales_orders', record: { id: '42', placed_by: 'Bea', details: null } },
    ])
  })

  test('an update whose whole old row came, under the same key, is only the row as it is now', () => {
    const changes = followed().changesOf({
      type: 'update',
      relationId: 7,
      old: { kind: 'row', values: [NULL, text('41'), text('Ana')] },
      values: [NULL, text('41'), text('Bea')],
    })
    expect(changes).toEqual([
      { stream: 'sales_orders', record: { id: '41', placed_by: 'Bea', details: null } },
    ])
  })

  test("an update that left a large value out, since it didn't change, asks for the row by its key", () => {
    const changes = followed().changesOf({
      type: 'update',
      relationId: 7,
      old: { kind: 'not-sent' },
      values: [{ kind: 'unchanged' }, text('41'), text('Bea')],
    })
    expect(changes).toEqual([{ stream: 'sales_orders', fetch: { table: orders, key: ['41'] } }])
  })

  test('a change to a table with a column read through a cast asks for its values as a snapshot reads them', () => {
    const priced: Table = {
      ...orders,
      columns: orders.columns.map((column) =>
        column.source === 'details' ? { ...column, type: 'DECIMAL(19,2)', read: 'as-numeric' } : column,
      ),
    }
    const rows = new ChangedRows([priced])
    rows.relation(relation(7, 'sales', 'Orders'))
    const changes = rows.changesOf({
      type: 'insert',
      relationId: 7,
      values: [text('$1,234.00'), text('41'), text('Ana')],
    })
    expect(changes).toEqual([
      {
        stream: 'sales_orders',
        parse: { table: priced, row: ['41', 'Ana', '$1,234.00'], deleted: false },
      },
    ])
  })

  test("a change to a table with a column the relation doesn't carry, such as a generated one, asks for the row by its key", () => {
    const generated: Table = {
      ...orders,
      columns: [
        ...orders.columns,
        {
          source: 'total',
          name: 'total',
          type: 'BIGINT',
          read: 'as-text',
          pgTypeName: 'int4',
          typeId: 23,
          declaredType: 'integer',
        },
      ],
    }
    const rows = new ChangedRows([generated])
    rows.relation(relation(7, 'sales', 'Orders'))
    const changes = rows.changesOf({
      type: 'insert',
      relationId: 7,
      values: [NULL, text('41'), text('Ana')],
    })
    expect(changes).toEqual([{ stream: 'sales_orders', fetch: { table: generated, key: ['41'] } }])
  })

  test('a delete whose key is read through a cast asks for its key as a snapshot reads it', () => {
    const tagged: Table = {
      ...orders,
      columns: orders.columns.map((column) =>
        column.source === 'id' ? { ...column, type: 'JSON', read: 'to-json' } : column,
      ),
    }
    const rows = new ChangedRows([tagged])
    rows.relation(relation(7, 'sales', 'Orders'))
    const changes = rows.changesOf({
      type: 'delete',
      relationId: 7,
      old: { kind: 'row', values: [text('{"lines": 2}'), text('{1,2}'), text('Ana')] },
    })
    expect(changes).toEqual([
      { stream: 'sales_orders', parse: { table: tagged, row: ['{1,2}', null, null], deleted: true } },
    ])
  })

  test('a delete whose whole old row came is a tombstone of the key alone', () => {
    const changes = followed().changesOf({
      type: 'delete',
      relationId: 7,
      old: { kind: 'row', values: [text('{1,2}'), text('41'), text('Ana')] },
    })
    expect(changes).toEqual([{ stream: 'sales_orders', record: { id: '41', _deleted: true } }])
  })

  test('a delete is a tombstone that carries the key', () => {
    const changes = followed().changesOf({
      type: 'delete',
      relationId: 7,
      old: { kind: 'key', values: [NULL, text('41'), NULL] },
    })
    expect(changes).toEqual([{ stream: 'sales_orders', record: { id: '41', _deleted: true } }])
  })

  test("a change to a table the source doesn't follow is no record", () => {
    const rows = followed()
    rows.relation(relation(8, 'sales', 'refunds'))
    expect(rows.changesOf({ type: 'insert', relationId: 8, values: [NULL, text('1'), NULL] })).toEqual([])
  })

  test('a change to a table whose relation never came is refused, as the stream is out of order', () => {
    expect(() => followed().changesOf({ type: 'insert', relationId: 9, values: [] })).toThrow(/relation 9/)
  })
})

describe("a followed table's relation", () => {
  test('is the shape the read was planned for when its columns, their types and its key match', () => {
    expect(new ChangedRows([orders]).relation(relation(7, 'sales', 'Orders'))).toBe('as planned')
  })

  test('is another shape when a column was added, retyped or its key moved', () => {
    const planned = relation(7, 'sales', 'Orders')
    const added = {
      ...planned,
      columns: [...planned.columns, { name: 'color', isKey: false, typeId: 25, typeModifier: -1 }],
    }
    const retyped = {
      ...planned,
      columns: planned.columns.map((column) => (column.name === 'id' ? { ...column, typeId: 20 } : column)),
    }
    const rekeyed = {
      ...planned,
      columns: planned.columns.map((column) =>
        column.name === 'Placed By' ? { ...column, isKey: true } : column,
      ),
    }
    for (const changed of [added, retyped, rekeyed]) {
      expect(new ChangedRows([orders]).relation(changed)).toBe('reshaped')
    }
  })

  test("is no shape at all for a table the source doesn't follow", () => {
    expect(new ChangedRows([orders]).relation(relation(8, 'sales', 'refunds'))).toBe('not followed')
  })
})
