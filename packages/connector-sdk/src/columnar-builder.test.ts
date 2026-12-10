import { describe, expect, test } from 'bun:test'
import {
  buildColumnBatchFromStrings,
  decodeColumnarFrame,
  encodeColumnarFrame,
  isRawJson,
  rawJsonText,
  wireBatchToRecords,
} from './index.ts'

describe('buildColumnBatchFromStrings', () => {
  test('builds Postgres-style columnar batches preserving exact microsecond timestamps, decimals, hex blobs, rawJson, empty strings, and misfit fallbacks', () => {
    const batch = buildColumnBatchFromStrings(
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
          'Grüße',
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
        [null, null, null, null, null, null, null, null, null, null, null],
      ],
      { emptyStringIsNull: false, exactDoubleIntegers: true },
    )

    const decoded = decodeColumnarFrame(encodeColumnarFrame(batch)).batch
    const records = wireBatchToRecords(decoded)
    expect(records[0]!.id).toBe(9223372036854775807n)
    expect(records[1]!.id).toBe(-9223372036854775808n)
    expect(records[2]!.id).toBeNull()
    expect(records[0]!.amount).toBe(12.75)
    expect(records[1]!.amount).toBe('NaN')
    expect(records[0]!.flag).toBe(true)
    expect(records[1]!.flag).toBe(false)
    expect(records[0]!.ts).toBe('2026-03-03T23:36:07.123456Z')
    expect(records[1]!.ts).toBe('infinity')
    expect(records[0]!.day).toBe('2024-02-29')
    expect(records[1]!.day).toBe('-infinity')
    expect(records[0]!.clock).toBe('23:59:59.999999')
    expect(records[1]!.clock).toBe('00:00:00')
    expect(records[0]!.price).toBe('12345678901234567890123456789.123456789')
    expect(records[1]!.price).toBe('NaN')
    expect(records[0]!.uid).toBe('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11')
    expect(records[1]!.uid).toBeNull()
    expect([...(records[0]!.bytes as Uint8Array)]).toEqual([0, 255, 16])
    expect([...(records[1]!.bytes as Uint8Array)]).toEqual([])
    expect(records[0]!.note).toBe('Grüße')
    expect(records[1]!.note).toBe('')
    expect(records[2]!.note).toBeNull()
    expect(isRawJson(records[0]!.doc)).toBe(true)
    expect(rawJsonText(records[0]!.doc as never)).toBe('{"big":12345678901234567890}')
    expect(isRawJson(records[1]!.doc)).toBe(true)
    expect(rawJsonText(records[1]!.doc as never)).toBe('null')
    expect(records[2]!.doc).toBeNull()
  })

  test('builds CSV-style columnar batches treating empty strings as null and passing misfits via fallbacks', () => {
    const batch = buildColumnBatchFromStrings(
      [
        { name: 'id', type: 'BIGINT', sourceIndex: 0 },
        { name: 'amount', type: 'DOUBLE', sourceIndex: 1 },
        { name: 'name', type: 'VARCHAR', sourceIndex: 2 },
        { name: 'when', type: 'TIMESTAMP', sourceIndex: 3 },
      ],
      [
        ['1', '12.5', 'Ada', '2026-10-02T10:00:00.123456Z'],
        ['lots', 'bad', '', 'not a date'],
      ],
      { emptyStringIsNull: true, exactDoubleIntegers: false },
    )
    const records = wireBatchToRecords(batch)
    expect(records).toEqual([
      { id: 1, amount: 12.5, name: 'Ada', when: '2026-10-02T10:00:00.123456Z' },
      { id: 'lots', amount: 'bad', name: null, when: 'not a date' },
    ])
  })

  test('preserves leading UTF-8 BOM in text cells without collapsing distinct values', () => {
    const batch = buildColumnBatchFromStrings(
      [
        { name: 'id', type: 'VARCHAR', sourceIndex: 0 },
        { name: 'note', type: 'VARCHAR', sourceIndex: 1 },
      ],
      [
        ['\uFEFFx', '\uFEFFhello'],
        ['x', 'hello'],
      ],
      { emptyStringIsNull: false, exactDoubleIntegers: false },
    )
    const decoded = decodeColumnarFrame(encodeColumnarFrame(batch)).batch
    const records = wireBatchToRecords(decoded)
    expect(records).toEqual([
      { id: '\uFEFFx', note: '\uFEFFhello' },
      { id: 'x', note: 'hello' },
    ])
    expect(records[0]!.id).not.toBe(records[1]!.id)
  })

  test('routes Object.prototype property names in boolean columns to raw fallbacks instead of booleans', () => {
    const batch = buildColumnBatchFromStrings(
      [{ name: 'flag', type: 'BOOLEAN', sourceIndex: 0 }],
      [['true'], ['false'], ['constructor'], ['toString'], ['__proto__'], ['valueOf']],
      { emptyStringIsNull: true, exactDoubleIntegers: false },
    )
    const decoded = decodeColumnarFrame(encodeColumnarFrame(batch)).batch
    const records = wireBatchToRecords(decoded)
    expect(records).toEqual([
      { flag: true },
      { flag: false },
      { flag: 'constructor' },
      { flag: 'toString' },
      { flag: '__proto__' },
      { flag: 'valueOf' },
    ])
  })

  test('routes non-breaking whitespace in DOUBLE columns to raw fallbacks instead of zero', () => {
    const batch = buildColumnBatchFromStrings(
      [{ name: 'amount', type: 'DOUBLE', sourceIndex: 0 }],
      [['\u00a0'], ['\uFEFF'], ['42.5']],
      { emptyStringIsNull: false, exactDoubleIntegers: false },
    )
    const decoded = decodeColumnarFrame(encodeColumnarFrame(batch)).batch
    const records = wireBatchToRecords(decoded)
    expect(records).toEqual([{ amount: '\u00a0' }, { amount: '\uFEFF' }, { amount: 42.5 }])
  })
})
