import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { buildColumnBatchFromStrings, decodeWireTextSlice } from '@etlo/connector-sdk'
import { CopyBinaryReader, type BinaryColumnSpec } from './copy-binary.ts'

const SIGNATURE = new Uint8Array([0x50, 0x47, 0x43, 0x4f, 0x50, 0x59, 0x0a, 0xff, 0x0d, 0x0a, 0x00])
const encoder = new TextEncoder()

function buildBinaryStream(rows: (Uint8Array | null)[][]): Uint8Array {
  const parts: Uint8Array[] = []
  const header = new Uint8Array(19)
  header.set(SIGNATURE, 0)
  parts.push(header)

  for (const row of rows) {
    const count = new Uint8Array(2)
    new DataView(count.buffer).setInt16(0, row.length, false)
    parts.push(count)
    for (const field of row) {
      const lenBuf = new Uint8Array(4)
      const dv = new DataView(lenBuf.buffer)
      if (field === null) {
        dv.setInt32(0, -1, false)
        parts.push(lenBuf)
      } else {
        dv.setInt32(0, field.byteLength, false)
        parts.push(lenBuf, field)
      }
    }
  }
  const trailer = new Uint8Array(2)
  new DataView(trailer.buffer).setInt16(0, -1, false)
  parts.push(trailer)

  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function i16(v: number) {
  const b = new Uint8Array(2)
  new DataView(b.buffer).setInt16(0, v, false)
  return b
}
function i32(v: number) {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setInt32(0, v, false)
  return b
}
function i64(v: bigint) {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigInt64(0, v, false)
  return b
}
function f32(v: number) {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setFloat32(0, v, false)
  return b
}
function f64(v: number) {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setFloat64(0, v, false)
  return b
}
const bool = (v: boolean) => new Uint8Array([v ? 1 : 0])
function jsonb(text: string) {
  const payload = encoder.encode(text)
  const out = new Uint8Array(1 + payload.byteLength)
  out[0] = 1
  out.set(payload, 1)
  return out
}

describe('CopyBinaryReader', () => {
  const specs: BinaryColumnSpec[] = [
    { name: 'id2', type: 'BIGINT', wireKind: 'int2', includeInBatch: true },
    { name: 'id4', type: 'BIGINT', wireKind: 'int4', includeInBatch: true },
    { name: 'id8', type: 'BIGINT', wireKind: 'int8', includeInBatch: true },
    { name: 'f4', type: 'DOUBLE', wireKind: 'float4', includeInBatch: true },
    { name: 'f8', type: 'DOUBLE', wireKind: 'float8', includeInBatch: true },
    { name: 'flag', type: 'BOOLEAN', wireKind: 'bool', includeInBatch: true },
    { name: 'd', type: 'DATE', wireKind: 'date', includeInBatch: true },
    { name: 'ts', type: 'TIMESTAMP', wireKind: 'timestamptz', includeInBatch: true },
    { name: 'tm', type: 'TIME', wireKind: 'time', includeInBatch: true },
    { name: 'uid', type: 'UUID', wireKind: 'uuid', includeInBatch: true },
    { name: 'raw', type: 'BLOB', wireKind: 'bytea', includeInBatch: true },
    { name: 'txt', type: 'VARCHAR', wireKind: 'utf8', includeInBatch: true },
    { name: 'doc', type: 'JSON', wireKind: 'jsonb', rawJson: true, includeInBatch: true },
  ]

  test('decodes all binary column types across arbitrary byte splits and matches text builder encoding', () => {
    const uuidBytes = Uint8Array.fromHex('0123456789abcdeffedcba9876543210')
    const rawBlob = new Uint8Array([0xde, 0xad, 0xbe, 0xef])
    const stream = buildBinaryStream([
      [
        i16(-42),
        i32(-100_000),
        i64(9_007_199_254_740_995n),
        f32(1.5),
        f64(42.25),
        bool(true),
        i32(0),
        i64(0n),
        i64(3_661_000_000n),
        uuidBytes,
        rawBlob,
        encoder.encode('hello 🌍'),
        jsonb('{"a":1}'),
      ],
      [
        null,
        i32(7),
        i64(-1n),
        f32(Number.NaN),
        f64(Number.POSITIVE_INFINITY),
        bool(false),
        i32(0x7fffffff),
        i64(-946_684_800_000_000n - 86_400_000_000n),
        null,
        null,
        null,
        encoder.encode(''),
        null,
      ],
    ])

    const reader = new CopyBinaryReader(specs, 10, true)
    const batches = []
    for (let i = 0; i < stream.byteLength; i += 7) {
      batches.push(...reader.push(stream.subarray(i, Math.min(stream.byteLength, i + 7))))
    }
    const tail = reader.end()
    if (tail) batches.push(tail)

    expect(batches).toHaveLength(1)
    const { batch, lastRow } = batches[0]!
    expect(batch.rowCount).toBe(2)

    const id2 = batch.columns[0]!.data
    expect(id2.kind).toBe('bigint')
    if (id2.kind === 'bigint') {
      expect(id2.values[0]).toBe(-42n)
      expect(id2.nulls?.[0]).toBe(0)
      expect(id2.nulls?.[1]).toBe(1)
    }

    const id4 = batch.columns[1]!.data
    if (id4.kind === 'bigint') expect([...id4.values]).toEqual([-100_000n, 7n])

    const id8 = batch.columns[2]!.data
    if (id8.kind === 'bigint') expect([...id8.values]).toEqual([9_007_199_254_740_995n, -1n])

    expect(batch.columns[3]!.fallbacks?.get(1)).toBe('NaN')
    expect(batch.columns[4]!.fallbacks?.get(1)).toBe('Infinity')

    const d = batch.columns[6]!
    if (d.data.kind === 'int32') expect(d.data.values[0]).toBe(10_957)
    expect(d.fallbacks?.get(1)).toBe('infinity')

    const ts = batch.columns[7]!.data
    if (ts.kind === 'bigint') {
      expect(ts.values[0]).toBe(946_684_800_000_000n)
      expect(ts.values[1]).toBe(-86_400_000_000n)
    }

    const uuidCol = batch.columns[9]!.data
    const textBuiltUuid = buildColumnBatchFromStrings(
      [{ name: 'uid', type: 'UUID', sourceIndex: 0 }],
      [['01234567-89ab-cdef-fedc-ba9876543210']],
      { emptyStringIsNull: false, exactDoubleIntegers: true },
    ).columns[0]!.data
    if (uuidCol.kind === 'uuid' && textBuiltUuid.kind === 'uuid') {
      expect(uuidCol.values[0]).toBe(textBuiltUuid.values[0])
      expect(uuidCol.values[1]).toBe(textBuiltUuid.values[1])
    }

    const blobCol = batch.columns[10]!.data
    if (blobCol.kind === 'blob') {
      expect(Array.from(blobCol.bytes.subarray(0, blobCol.offsets[1]))).toEqual([0xde, 0xad, 0xbe, 0xef])
    }

    const txtCol = batch.columns[11]!.data
    if (txtCol.kind === 'text') {
      expect(decodeWireTextSlice(txtCol, 0, 2)).toEqual(['hello 🌍', ''])
      expect(txtCol.nulls).toBeNull()
    }

    const docCol = batch.columns[12]!
    expect(docCol.rawJson).toBe(true)
    if (docCol.data.kind === 'text') expect(decodeWireTextSlice(docCol.data, 0, 1)).toEqual(['{"a":1}'])

    expect(lastRow?.[0]).toBeNull()
    expect(lastRow?.[1]).toBe('7')
    expect(lastRow?.[2]).toBe('-1')
    expect(lastRow?.[5]).toBe('f')
    expect(lastRow?.[6]).toBe('infinity')
    expect(lastRow?.[7]).toBe('1969-12-31 00:00:00+00')
    expect(lastRow?.[11]).toBe('')
  })

  test('throws when stream terminates without EOF trailer', () => {
    const truncated = buildBinaryStream([[i32(1)]]).subarray(0, 20)
    const reader = new CopyBinaryReader(
      [{ name: 'id', type: 'BIGINT', wireKind: 'int4', includeInBatch: true }],
      10,
      false,
    )
    reader.push(truncated)
    expect(() => reader.end()).toThrow(/COPY ended inside a row/)
  })

  test('rejects corrupt signatures, negative header extensions, wrong column counts, and handles header extensions and hidden cursor columns', () => {
    const badSig = buildBinaryStream([[i32(1)]])
    badSig[0] = 0x00
    expect(() =>
      new CopyBinaryReader(
        [{ name: 'id', type: 'BIGINT', wireKind: 'int4', includeInBatch: true }],
        10,
        false,
      ).push(badSig),
    ).toThrow(/unexpected header signature/)

    const negExt = buildBinaryStream([[i32(1)]])
    new DataView(negExt.buffer, negExt.byteOffset, negExt.byteLength).setInt32(15, -4, false)
    expect(() =>
      new CopyBinaryReader(
        [{ name: 'id', type: 'BIGINT', wireKind: 'int4', includeInBatch: true }],
        10,
        false,
      ).push(negExt),
    ).toThrow(/negative header extension length/)

    const wrongCols = buildBinaryStream([[i32(1), i32(2)]])
    expect(() =>
      new CopyBinaryReader(
        [{ name: 'id', type: 'BIGINT', wireKind: 'int4', includeInBatch: true }],
        10,
        false,
      ).push(wrongCols),
    ).toThrow(/expected 1/)

    const withExt = new Uint8Array(19 + 4 + 2 + 4 + 4 + 2)
    withExt.set(buildBinaryStream([]).subarray(0, 15), 0)
    const dv = new DataView(withExt.buffer)
    dv.setInt32(15, 4, false)
    withExt.set([1, 2, 3, 4], 19)
    dv.setInt16(23, 1, false)
    dv.setInt32(25, 4, false)
    dv.setInt32(29, 42, false)
    dv.setInt16(33, -1, false)
    const extReader = new CopyBinaryReader(
      [{ name: 'id', type: 'BIGINT', wireKind: 'int4', includeInBatch: false }],
      10,
      true,
    )
    const batches = extReader.push(withExt)
    const tail = extReader.end()
    if (tail) batches.push(tail)
    expect(batches).toHaveLength(1)
    expect(batches[0]?.batch.columns).toHaveLength(0)
    expect(batches[0]?.lastRow).toEqual(['42'])
  })

  test('property: arbitrary chunk boundaries produce identical decoded batches for mixed types and batch sizes', () => {
    const specs: BinaryColumnSpec[] = [
      { name: 'id', type: 'BIGINT', wireKind: 'int4', includeInBatch: true },
      { name: 'note', type: 'VARCHAR', wireKind: 'utf8', includeInBatch: true },
      { name: 'flag', type: 'BOOLEAN', wireKind: 'bool', includeInBatch: true },
    ]
    const enc = new TextEncoder()
    const rawRows: (Uint8Array | null)[][] = Array.from({ length: 17 }, (_, i) => [
      i % 5 === 0 ? null : i32(i * 13 - 40),
      i % 4 === 0 ? null : enc.encode(i % 2 === 0 ? `row_${i}` : `utf8_🌍_${'x'.repeat(i * 3)}`),
      i % 3 === 0 ? null : new Uint8Array([i % 2 === 1 ? 1 : 0]),
    ])
    const full = buildBinaryStream(rawRows)

    const decodeWithSplits = (splits: number[], batchRows: number) => {
      const reader = new CopyBinaryReader(specs, batchRows, true)
      const out: {
        ids: (number | null)[]
        notes: (string | null)[]
        flags: (boolean | null)[]
        lastRow: (string | null)[] | null
      }[] = []
      let pos = 0
      const collect = (items: ReturnType<CopyBinaryReader['push']>) => {
        for (const item of items) {
          const idCol = item.batch.columns[0]!
          const noteCol = item.batch.columns[1]!
          const flagCol = item.batch.columns[2]!
          const idData = idCol.data
          const noteData = noteCol.data
          const flagData = flagCol.data
          const ids =
            idData.kind === 'int32'
              ? Array.from({ length: item.batch.rowCount }, (_, i) =>
                  idData.nulls?.[i] === 1 ? null : (idData.values[i] ?? null),
                )
              : []
          const notes =
            noteData.kind === 'text'
              ? decodeWireTextSlice(noteData, 0, item.batch.rowCount).map((v, i) =>
                  noteData.nulls?.[i] === 1 ? null : v,
                )
              : []
          const flags =
            flagData.kind === 'boolean'
              ? Array.from({ length: item.batch.rowCount }, (_, i) =>
                  flagData.nulls?.[i] === 1 ? null : flagData.values[i] === 1,
                )
              : []
          out.push({ ids, notes, flags, lastRow: item.lastRow })
        }
      }
      for (const size of splits) {
        if (pos >= full.byteLength) break
        const next = Math.min(full.byteLength, pos + size)
        collect(reader.push(full.subarray(pos, next)))
        pos = next
      }
      if (pos < full.byteLength) collect(reader.push(full.subarray(pos)))
      const final = reader.end()
      if (final) collect([final])
      return out
    }

    const expected = decodeWithSplits([full.byteLength], 5)
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 37 }), { minLength: 1, maxLength: 64 }),
        (chunkSizes) => {
          expect(decodeWithSplits(chunkSizes, 5)).toEqual(expected)
        },
      ),
      { numRuns: 50 },
    )
  })
})
