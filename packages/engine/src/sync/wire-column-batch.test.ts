import { describe, expect, test } from 'bun:test'
import {
  buildColumnBatchFromStrings,
  misfit,
  normalizeStream,
  wireBatchToRecords,
  type ColumnType,
  type StreamSchema,
  type WireColumnBatch,
} from '@etlo/connector-sdk'
import { compileColumnBatchTyper, typeColumnBatch } from './column-batch.ts'
import { typeWireColumnBatch } from './wire-column-batch.ts'

function compilerFor(schema: StreamSchema, storedOverrides?: Record<string, ColumnType>) {
  const layout = normalizeStream(schema)
  expect(layout.directFields).not.toBeNull()
  const columns = (Object.entries(layout.table.columns) as [string, ColumnType][]).map(
    ([name, type]): [string, ColumnType] => [name, storedOverrides?.[name] ?? type],
  )
  return compileColumnBatchTyper(columns, layout.table.primaryKey, layout.directFields!, (field) =>
    layout.column(field),
  )
}

describe('typeWireColumnBatch', () => {
  test('matches typeColumnBatch across all 11 Etlo column types, nulls, fallbacks, arrived errors, and tombstones', () => {
    const schema: StreamSchema = {
      name: 'events',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: {
        id: 'BIGINT',
        amount: 'DOUBLE',
        flag: 'BOOLEAN',
        ts: 'TIMESTAMP',
        day: 'DATE',
        clock: 'TIME',
        price: 'DECIMAL(38,9)',
        uid: 'UUID',
        bytes: 'BLOB',
        note: 'VARCHAR',
        doc: 'JSON',
      },
    }
    const compiled = compilerFor(schema)
    const wire: WireColumnBatch = {
      ...buildColumnBatchFromStrings(
        [
          { name: 'id', type: 'BIGINT', sourceIndex: 0 },
          { name: 'amount', type: 'DOUBLE', sourceIndex: 1 },
          { name: 'flag', type: 'BOOLEAN', sourceIndex: 2 },
          { name: 'ts', type: 'TIMESTAMP', sourceIndex: 3 },
          { name: 'day', type: 'DATE', sourceIndex: 4 },
          { name: 'clock', type: 'TIME', sourceIndex: 5 },
          { name: 'price', type: 'DECIMAL(38,9)', sourceIndex: 6 },
          { name: 'uid', type: 'UUID', sourceIndex: 7 },
          { name: 'bytes', type: 'BLOB', sourceIndex: 8 },
          { name: 'note', type: 'VARCHAR', sourceIndex: 9 },
          { name: 'doc', type: 'JSON', sourceIndex: 10, rawJson: true },
        ],
        [
          [
            '9223372036854775807',
            '12.75',
            't',
            '2026-03-04 05:06:07.123456+05:30',
            '2024-02-29',
            '23:59:59.999999',
            '12345678901234567890123456789.123456789',
            'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11',
            '\\x00ff10',
            'Grüße, "quoted"',
            '{"big":12345678901234567890}',
          ],
          [
            '-9223372036854775808',
            'NaN',
            'f',
            'infinity',
            '-infinity',
            '00:00',
            'NaN',
            null,
            '\\x',
            '',
            'null',
          ],
          ['3', null, null, null, null, null, '100000000000000000000000000000', null, null, null, null],
        ],
        { emptyStringIsNull: false, exactDoubleIntegers: true },
      ),
      tombstones: [1],
      errors: new Map([[2, [misfit('note', 'arrived', 'VARCHAR: arrived')]]]),
    }

    const fromWire = typeWireColumnBatch(compiled, wire, 0, wire.rowCount, Infinity)
    const rows = wireBatchToRecords(wire)
    const fromRows = typeColumnBatch(compiled, rows, 0, rows.length, Infinity)!

    expect(fromWire.consumed).toBe(fromRows.consumed)
    expect(fromWire.batch.rowCount).toBe(fromRows.batch.rowCount)
    expect(fromWire.batch.tombstones).toEqual(fromRows.batch.tombstones)
    expect(fromWire.batch.errors).toEqual(fromRows.batch.errors)
    expect(fromWire.batch.columns.length).toBe(fromRows.batch.columns.length)
    const decoder = new TextDecoder()
    for (let c = 0; c < fromRows.batch.columns.length; c++) {
      const a = fromWire.batch.columns[c]!
      const b = fromRows.batch.columns[c]!
      if (a.kind === 'utf8' && b.kind === 'text') {
        const decoded: (string | null)[] = []
        for (let i = 0; i < fromWire.batch.rowCount; i++) {
          if (a.nulls !== null && a.nulls[i] === 1) {
            decoded.push(null)
          } else {
            const idx = a.start + i
            decoded.push(decoder.decode(a.bytes.subarray(a.offsets[idx]!, a.offsets[idx + 1]!)))
          }
        }
        expect(decoded).toEqual(b.data)
        continue
      }
      expect(a.kind).toBe(b.kind)
      if (a.kind === 'bigint' && b.kind === 'bigint') {
        expect(Array.from(a.data)).toEqual(Array.from(b.data))
        expect(a.nulls ? Array.from(a.nulls) : null).toEqual(b.nulls ? Array.from(b.nulls) : null)
      } else if (a.kind === 'double' && b.kind === 'double') {
        expect(Array.from(a.data)).toEqual(Array.from(b.data))
        expect(a.nulls ? Array.from(a.nulls) : null).toEqual(b.nulls ? Array.from(b.nulls) : null)
      } else if (a.kind === 'int32' && b.kind === 'int32') {
        expect(Array.from(a.data)).toEqual(Array.from(b.data))
        expect(a.nulls ? Array.from(a.nulls) : null).toEqual(b.nulls ? Array.from(b.nulls) : null)
      } else if (a.kind === 'boolean' && b.kind === 'boolean') {
        expect(Array.from(a.data)).toEqual(Array.from(b.data))
        expect(a.nulls ? Array.from(a.nulls) : null).toEqual(b.nulls ? Array.from(b.nulls) : null)
      } else {
        expect(a).toEqual(b)
      }
    }
  })

  test('enforces key misfits, all-null keys, byte budget cutoff, and storedType != wireType conversion', () => {
    const schema: StreamSchema = {
      name: 'items',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', body: 'VARCHAR', count: 'BIGINT' },
    }
    const compiled = compilerFor(schema, { count: 'DOUBLE' })
    const batch = buildColumnBatchFromStrings(
      [
        { name: 'id', type: 'BIGINT', sourceIndex: 0 },
        { name: 'body', type: 'VARCHAR', sourceIndex: 1 },
        { name: 'count', type: 'BIGINT', sourceIndex: 2 },
      ],
      [
        ['1', 'a'.repeat(1000), '10'],
        ['2', 'b'.repeat(1000), '20'],
        ['not-an-int', 'c'.repeat(1000), '30'],
      ],
      { emptyStringIsNull: true, exactDoubleIntegers: false },
    )

    const sliced = typeWireColumnBatch(compiled, batch, 0, batch.rowCount, 2000)
    expect(sliced.consumed).toBe(2)
    expect(sliced.batch.columns[2]!.kind).toBe('double')
    if (sliced.batch.columns[2]!.kind === 'double') {
      expect(Array.from(sliced.batch.columns[2]!.data)).toEqual([10, 20])
    }

    expect(() => typeWireColumnBatch(compiled, batch, 2, 1, 2000)).toThrow(/The key column id is BIGINT/)

    const nullKeyBatch = buildColumnBatchFromStrings(
      [
        { name: 'id', type: 'BIGINT', sourceIndex: 0 },
        { name: 'body', type: 'VARCHAR', sourceIndex: 1 },
        { name: 'count', type: 'BIGINT', sourceIndex: 2 },
      ],
      [[null, 'x', '1']],
      { emptyStringIsNull: true, exactDoubleIntegers: false },
    )
    expect(() => typeWireColumnBatch(compiled, nullKeyBatch, 0, 1, Infinity)).toThrow(
      /A record's key \(id\) is null/,
    )
  })
})
