import { describe, expect, test } from 'bun:test'
import { misfit, normalizeStream, rawJson, type ColumnType, type StreamSchema } from '@etlo/connector-sdk'
import { compileColumnBatchTyper, sliceColumnBatch, typeColumnBatch } from './column-batch.ts'
import { typeRecord } from './typing.ts'

function compilerFor(schema: StreamSchema) {
  const layout = normalizeStream(schema)
  expect(layout.directFields).not.toBeNull()
  const columns = Object.entries(layout.table.columns) as [string, ColumnType][]
  return {
    layout,
    columns,
    compiled: compileColumnBatchTyper(columns, layout.table.primaryKey, layout.directFields!, (field) =>
      layout.column(field),
    ),
  }
}

describe('column-batch typing', () => {
  test('StreamLayout.directFields is populated for flat streams and null for nested, child, or prototype fields', () => {
    const flat = normalizeStream({
      name: 'users',
      primaryKey: ['userId'],
      syncMode: 'snapshot',
      columns: { userId: 'BIGINT', displayName: 'VARCHAR' },
    })
    expect(flat.directFields).toEqual(
      new Map([
        ['user_id', 'userId'],
        ['display_name', 'displayName'],
      ]),
    )

    const withNested = normalizeStream({
      name: 'issues',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', owner: 'JSON' },
      jsonSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          owner: { type: 'object', properties: { login: { type: 'string' } } },
        },
      },
    })
    expect(withNested.directFields).toBeNull()

    const withChild = normalizeStream({
      name: 'issues',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', labels: 'JSON' },
      jsonSchema: {
        type: 'object',
        properties: { id: { type: 'integer' }, labels: { type: 'array', items: { type: 'string' } } },
      },
    })
    expect(withChild.directFields).toBeNull()

    const withProto = normalizeStream({
      name: 'proto',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', toString: 'VARCHAR' } as Record<string, ColumnType>,
    })
    expect(withProto.directFields).toBeNull()
  })

  test('non-key misfits land in sparse errors map matching typeRecord and arrived errors precede typing misfits', () => {
    const { columns, compiled } = compilerFor({
      name: 'events',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', count: 'BIGINT', ratio: 'DOUBLE', active: 'BOOLEAN' },
    })
    const arrived = misfit('ratio', 'raw-bad', 'DOUBLE: bad from source')
    const rows = [
      { id: 1, count: 10, ratio: 0.5, active: true },
      { id: 2, count: 'oops', ratio: null, active: 'maybe', _sync_errors: [arrived] },
      { id: 3, count: 30, ratio: 1.5, active: false },
    ]
    const result = typeColumnBatch(compiled, rows, 0, rows.length, Infinity)!
    expect(result.batch.errors.size).toBe(1)
    expect(result.batch.errors.has(0)).toBe(false)
    expect(result.batch.errors.has(2)).toBe(false)

    const expected = typeRecord(columns, rows[1]!, ['id'])
    expect(result.batch.errors.get(1)).toBe(expected.record._sync_errors as string)
    expect(result.bytes).toBe(rows.reduce((sum, raw) => sum + typeRecord(columns, raw, ['id']).bytes, 0))
  })

  test('arrived misfit column names map through layout.column for camelCase fields', () => {
    const { compiled } = compilerFor({
      name: 'orders',
      primaryKey: ['orderId'],
      syncMode: 'snapshot',
      columns: { orderId: 'BIGINT', totalAmount: 'DOUBLE' },
    })
    const arrived = misfit('totalAmount', 'x', 'DOUBLE: invalid')
    const result = typeColumnBatch(
      compiled,
      [{ orderId: 1, totalAmount: null, _sync_errors: [arrived] }],
      0,
      1,
      Infinity,
    )!
    expect(JSON.parse(result.batch.errors.get(0)!)).toEqual([
      { column: 'total_amount', value: 'x', error: 'DOUBLE: invalid' },
    ])
  })

  test('key misfits and all-null keys throw in exact row-then-column order', () => {
    const { compiled } = compilerFor({
      name: 'items',
      primaryKey: ['id', 'code'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', code: 'DECIMAL(5,2)', label: 'VARCHAR' },
    })

    expect(() =>
      typeColumnBatch(
        compiled,
        [
          { id: 1, code: '1.23', label: 'ok' },
          { id: 2, code: '1.234', label: 'rounded-key' },
          { id: 'not-int', code: '1.23', label: 'later-row-first-col' },
        ],
        0,
        3,
        Infinity,
      ),
    ).toThrow(/The key column code is DECIMAL\(5,2\)/)

    expect(() =>
      typeColumnBatch(
        compiled,
        [
          { id: null, code: null, label: 'all-null' },
          { id: 'bad', code: '1.00', label: 'later-bad' },
        ],
        0,
        2,
        Infinity,
      ),
    ).toThrow(/A record's key \(id, code\) is null/)

    expect(() =>
      typeColumnBatch(compiled, [{ id: null, code: '1.00', label: 'partial-null-ok' }], 0, 1, Infinity),
    ).not.toThrow()

    const arrivedKey = misfit('id', 'abc', 'BIGINT: not a number')
    expect(() =>
      typeColumnBatch(
        compiled,
        [{ id: null, code: '1.234', label: 'x', _sync_errors: [arrivedKey] }],
        0,
        1,
        Infinity,
      ),
    ).toThrow(/The key column id is BIGINT/)
  })

  test('byte budget cuts at the exact row boundary and defers key errors past the cutoff', () => {
    const { compiled } = compilerFor({
      name: 'docs',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', body: 'VARCHAR' },
    })
    const rows = [
      { id: 1, body: 'a'.repeat(1000) },
      { id: 2, body: 'b'.repeat(1000) },
      { id: 3, body: 'c'.repeat(1000) },
      { id: 'bad-after-cutoff', body: 'd'.repeat(1000) },
    ]
    const result = typeColumnBatch(compiled, rows, 0, rows.length, 3000)!
    expect(result.consumed).toBe(3)
    expect(result.batch.rowCount).toBe(3)
    expect(result.bytes).toBeGreaterThanOrEqual(3000)

    expect(() => typeColumnBatch(compiled, rows, 3, 1, 3000)).toThrow(/The key column id is BIGINT/)
  })

  test('sliceColumnBatch preserves values, null masks, shifted errors, and shifted tombstones', () => {
    const { compiled } = compilerFor({
      name: 'sliced',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', score: 'DOUBLE', name: 'VARCHAR' },
    })
    const rows = [
      { id: 1, score: 'bad0', name: 'a', _deleted: true },
      { id: 2, score: null, name: 'b' },
      { id: 3, score: 'bad2', name: 'c', _deleted: true },
      { id: 4, score: 4.5, name: 'd' },
    ]
    const full = typeColumnBatch(compiled, rows, 0, rows.length, Infinity)!.batch
    const part = sliceColumnBatch(full, 1, 3)

    expect(part.rowCount).toBe(2)
    expect(part.errors.size).toBe(1)
    expect(part.errors.get(1)).toBe(full.errors.get(2))
    expect(part.tombstones).toEqual([1])
    expect(part.columns[0]!.kind === 'bigint' && Array.from(part.columns[0]!.data)).toEqual([2n, 3n])
    expect(part.columns[1]!.kind === 'double' && Array.from(part.columns[1]!.nulls!)).toEqual([1, 1])
    expect(part.columns[2]!.kind === 'text' && part.columns[2]!.data).toEqual(['b', 'c'])
  })

  test('returns null when a slice contains a non-plain object so callers fall back to layout.split', () => {
    const { compiled } = compilerFor({
      name: 'plain',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT' },
    })
    class CustomRow {
      id = 1
    }
    expect(
      typeColumnBatch(compiled, [new CustomRow() as unknown as Record<string, unknown>], 0, 1, Infinity),
    ).toBeNull()
  })

  test('stores rawJson("null") as SQL null without recording a misfit', () => {
    const { compiled } = compilerFor({
      name: 'docs',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', doc: 'JSON' },
    })
    const result = typeColumnBatch(
      compiled,
      [
        { id: 1, doc: rawJson('null') },
        { id: 2, doc: rawJson('[]') },
      ],
      0,
      2,
      Infinity,
    )!
    expect(result.batch.errors.size).toBe(0)
    expect(result.batch.columns[1]).toEqual({ kind: 'text', data: [null, '[]'] })
  })
})
