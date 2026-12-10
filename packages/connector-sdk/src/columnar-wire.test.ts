import { describe, expect, test } from 'bun:test'
import {
  ColumnarFrameReader,
  decodeColumnarFrame,
  encodeColumnarFrame,
  encodeColumnarPipeFrame,
  isRawJson,
  misfit,
  rawJsonText,
  wireBatchToRecords,
  type WireColumnBatch,
} from './index.ts'

const encoder = new TextEncoder()

function packedText(values: (string | null)[]) {
  const offsets = new Uint32Array(values.length + 1)
  const parts: Uint8Array[] = []
  let total = 0
  let nulls: Uint8Array | null = null
  let ascii = true
  for (let i = 0; i < values.length; i++) {
    offsets[i] = total
    const value = values[i]!
    if (value === null) {
      nulls ??= new Uint8Array(values.length)
      nulls[i] = 1
      continue
    }
    const encoded = encoder.encode(value)
    if (encoded.byteLength !== value.length) ascii = false
    parts.push(encoded)
    total += encoded.byteLength
  }
  offsets[values.length] = total
  const bytes = new Uint8Array(total)
  let pos = 0
  for (const part of parts) {
    bytes.set(part, pos)
    pos += part.byteLength
  }
  return { kind: 'text' as const, offsets, bytes, nulls, ascii }
}

function packedBlob(values: (Uint8Array | null)[]) {
  const offsets = new Uint32Array(values.length + 1)
  let total = 0
  let nulls: Uint8Array | null = null
  for (let i = 0; i < values.length; i++) {
    offsets[i] = total
    const value = values[i]!
    if (value === null) {
      nulls ??= new Uint8Array(values.length)
      nulls[i] = 1
      continue
    }
    total += value.byteLength
  }
  offsets[values.length] = total
  const bytes = new Uint8Array(total)
  let pos = 0
  for (const value of values) {
    if (value === null) continue
    bytes.set(value, pos)
    pos += value.byteLength
  }
  return { kind: 'blob' as const, offsets, bytes, nulls }
}

function fullBatch(): WireColumnBatch {
  const uuidLoHi = new BigUint64Array(6)
  const uuid0 = 0xa0eebc999c0b4ef8bb6d6bb9bd380a11n
  uuidLoHi[0] = BigInt.asUintN(64, uuid0)
  uuidLoHi[1] = BigInt.asUintN(64, uuid0 >> 64n)
  const uuidNulls = new Uint8Array([0, 1, 0])
  const uuid2 = 0x00000000000000000000000000000001n
  uuidLoHi[4] = BigInt.asUintN(64, uuid2)
  uuidLoHi[5] = BigInt.asUintN(64, uuid2 >> 64n)

  return {
    rowCount: 3,
    columns: [
      {
        name: 'id',
        type: 'BIGINT',
        data: {
          kind: 'bigint',
          values: new BigInt64Array([9223372036854775807n, -9223372036854775808n, 0n]),
          nulls: null,
        },
        fallbacks: new Map([[2, 'oops']]),
      },
      {
        name: 'amount',
        type: 'DOUBLE',
        data: {
          kind: 'double',
          values: new Float64Array([12.75, 0, -1e300]),
          nulls: new Uint8Array([0, 1, 0]),
        },
      },
      {
        name: 'flag',
        type: 'BOOLEAN',
        data: {
          kind: 'boolean',
          values: new Uint8Array([1, 0, 0]),
          nulls: new Uint8Array([0, 0, 1]),
        },
      },
      {
        name: 'ts',
        type: 'TIMESTAMP',
        data: {
          kind: 'bigint',
          values: new BigInt64Array([1772360430123456n, -1n, 0n]),
          nulls: new Uint8Array([0, 0, 1]),
        },
        fallbacks: new Map([[2, 'infinity']]),
      },
      {
        name: 'day',
        type: 'DATE',
        data: {
          kind: 'int32',
          values: new Int32Array([19782, 0, -1]),
          nulls: new Uint8Array([0, 1, 0]),
        },
      },
      {
        name: 'clock',
        type: 'TIME',
        data: {
          kind: 'bigint',
          values: new BigInt64Array([86399999999n, 0n, 0n]),
          nulls: new Uint8Array([0, 0, 1]),
        },
      },
      {
        name: 'price',
        type: 'DECIMAL(38,9)',
        data: packedText(['12345678901234567890123456789.123456789', null, '-0.01']),
      },
      {
        name: 'uid',
        type: 'UUID',
        data: { kind: 'uuid', values: uuidLoHi, nulls: uuidNulls },
      },
      {
        name: 'bytes',
        type: 'BLOB',
        data: packedBlob([new Uint8Array([0, 255, 16]), new Uint8Array([]), null]),
      },
      {
        name: 'note',
        type: 'VARCHAR',
        data: packedText(['Grüße, "quoted" 🚀', '', null]),
      },
      {
        name: 'doc',
        type: 'JSON',
        rawJson: true,
        data: packedText(['{"big":12345678901234567890}', 'null', null]),
      },
    ],
    tombstones: [1],
    errors: new Map([[2, [misfit('note', 'bad', 'VARCHAR: bad')]]]),
  }
}

describe('columnar binary wire format', () => {
  test('round-trips every Etlo column type, nulls, UTF-8, rawJson, fallbacks, tombstones, errors, and stream name', () => {
    const batch = fullBatch()
    const frame = encodeColumnarFrame(batch, 'public_events')
    expect(frame.byteLength % 8).toBe(0)

    const decoded = decodeColumnarFrame(frame)
    expect(decoded.stream).toBe('public_events')
    expect(decoded.batch.rowCount).toBe(3)
    expect(decoded.batch.tombstones).toEqual([1])
    expect(decoded.batch.errors).toEqual(batch.errors)
    expect(decoded.batch.columns.map((c) => [c.name, c.type, c.data.kind])).toEqual(
      batch.columns.map((c) => [c.name, c.type, c.data.kind]),
    )

    const records = wireBatchToRecords(decoded.batch)
    expect(records).toHaveLength(3)
    expect(records[0]!.id).toBe(9223372036854775807n)
    expect(records[1]!.id).toBe(-9223372036854775808n)
    expect(records[2]!.id).toBe('oops')
    expect(records[0]!.amount).toBe(12.75)
    expect(records[1]!.amount).toBeNull()
    expect(records[2]!.amount).toBe(-1e300)
    expect(records[0]!.flag).toBe(true)
    expect(records[1]!.flag).toBe(false)
    expect(records[2]!.flag).toBeNull()
    expect(records[0]!.ts).toBe('2026-03-01T10:20:30.123456Z')
    expect(records[1]!.ts).toBe('1969-12-31T23:59:59.999999Z')
    expect(records[2]!.ts).toBe('infinity')
    expect(records[0]!.day).toBe('2024-02-29')
    expect(records[1]!.day).toBeNull()
    expect(records[2]!.day).toBe('1969-12-31')
    expect(records[0]!.clock).toBe('23:59:59.999999')
    expect(records[1]!.clock).toBe('00:00:00')
    expect(records[2]!.clock).toBeNull()
    expect(records[0]!.price).toBe('12345678901234567890123456789.123456789')
    expect(records[1]!.price).toBeNull()
    expect(records[2]!.price).toBe('-0.01')
    expect(records[0]!.uid).toBe('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11')
    expect(records[1]!.uid).toBeNull()
    expect(records[2]!.uid).toBe('00000000-0000-0000-0000-000000000001')
    expect([...(records[0]!.bytes as Uint8Array)]).toEqual([0, 255, 16])
    expect([...(records[1]!.bytes as Uint8Array)]).toEqual([])
    expect(records[2]!.bytes).toBeNull()
    expect(records[0]!.note).toBe('Grüße, "quoted" 🚀')
    expect(records[1]!.note).toBe('')
    expect(records[2]!.note).toBeNull()
    expect(isRawJson(records[0]!.doc)).toBe(true)
    expect(rawJsonText(records[0]!.doc as never)).toBe('{"big":12345678901234567890}')
    expect(isRawJson(records[1]!.doc)).toBe(true)
    expect(rawJsonText(records[1]!.doc as never)).toBe('null')
    expect(records[2]!.doc).toBeNull()
    expect(records[1]!._deleted).toBe(true)
    expect(records[2]!._sync_errors).toEqual([misfit('note', 'bad', 'VARCHAR: bad')])
  })

  test('decodes frames even when incoming Uint8Array has an unaligned byteOffset', () => {
    const frame = encodeColumnarFrame(fullBatch())
    const shifted = new Uint8Array(frame.byteLength + 3)
    shifted.set(frame, 3)
    const unaligned = shifted.subarray(3)
    expect(unaligned.byteOffset % 8).toBe(3)

    const decoded = decodeColumnarFrame(unaligned)
    expect(decoded.batch.rowCount).toBe(3)
    const idCol = decoded.batch.columns[0]!
    expect(idCol.data.kind === 'bigint' && idCol.data.values[0]).toBe(9223372036854775807n)
  })

  test('round-trips an empty batch (0 rows)', () => {
    const empty: WireColumnBatch = {
      rowCount: 0,
      columns: [
        { name: 'id', type: 'BIGINT', data: { kind: 'bigint', values: new BigInt64Array(0), nulls: null } },
        { name: 'name', type: 'VARCHAR', data: packedText([]) },
      ],
    }
    const decoded = decodeColumnarFrame(encodeColumnarFrame(empty))
    expect(decoded.batch.rowCount).toBe(0)
    expect(decoded.stream).toBeUndefined()
    expect(wireBatchToRecords(decoded.batch)).toEqual([])
  })

  test('ColumnarFrameReader reassembles multiple frames split across arbitrary 1-byte and prime-sized chunks', () => {
    const e1 = encodeColumnarPipeFrame(7, 1, fullBatch(), 's1')
    const e2 = encodeColumnarPipeFrame(
      7,
      2,
      {
        rowCount: 2,
        columns: [
          {
            name: 'id',
            type: 'BIGINT',
            data: { kind: 'bigint', values: new BigInt64Array([10n, 20n]), nulls: null },
          },
        ],
      },
      's2',
    )
    const combined = new Uint8Array(e1.byteLength + e2.byteLength)
    combined.set(e1, 0)
    combined.set(e2, e1.byteLength)

    for (const chunkSize of [1, 3, 7, 13, 64, combined.byteLength]) {
      const reader = new ColumnarFrameReader()
      const frames: { callId: number; seq: number; stream: string | undefined; rows: number }[] = []
      for (let i = 0; i < combined.byteLength; i += chunkSize) {
        for (const frame of reader.push(combined.subarray(i, Math.min(i + chunkSize, combined.byteLength)))) {
          expect(frame.payload.byteOffset % 8).toBe(0)
          const decoded = decodeColumnarFrame(frame.payload)
          frames.push({
            callId: frame.callId,
            seq: frame.seq,
            stream: decoded.stream,
            rows: decoded.batch.rowCount,
          })
        }
      }
      expect(reader.hasPendingBytes).toBe(false)
      expect(frames).toEqual([
        { callId: 7, seq: 1, stream: 's1', rows: 3 },
        { callId: 7, seq: 2, stream: 's2', rows: 2 },
      ])
    }
  })
})
