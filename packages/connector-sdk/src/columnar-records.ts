import type { WireColumn, WireColumnBatch, WireColumnData } from './columnar-wire.ts'
import { MISFITS_FIELD } from './misfits.ts'
import { rawJson } from './raw-json.ts'

const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true })
const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER)
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER)

const pad2 = (n: number) => String(n).padStart(2, '0')
const pad4 = (n: number) => String(n).padStart(4, '0')
const pad6 = (n: number) => String(n).padStart(6, '0')

function formatTimestampMicros(micros: bigint): string {
  const ms = Number(micros / 1000n) - (micros % 1000n < 0n ? 1 : 0)
  const date = new Date(ms)
  const sub = Number(((micros % 1_000_000n) + 1_000_000n) % 1_000_000n)
  return `${pad4(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}T${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}.${pad6(sub)}Z`
}

function formatEpochDay(day: number): string {
  const date = new Date(day * 86_400_000)
  return `${pad4(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

function formatTimeMicros(micros: bigint): string {
  const totalSeconds = Number(micros / 1_000_000n)
  const sub = Number(micros % 1_000_000n)
  const h = Math.floor(totalSeconds / 3600)
  const m = Math.floor((totalSeconds % 3600) / 60)
  const s = totalSeconds % 60
  const base = `${pad2(h)}:${pad2(m)}:${pad2(s)}`
  return sub === 0 ? base : `${base}.${pad6(sub)}`
}

function formatUuidLoHi(lo: bigint, hi: bigint): string {
  const hex = ((hi << 64n) | lo).toString(16).padStart(32, '0')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function formatBigIntCell(type: WireColumn['type'], value: bigint) {
  if (type === 'TIMESTAMP') return formatTimestampMicros(value)
  if (type === 'TIME') return formatTimeMicros(value)
  return value >= SAFE_MIN && value <= SAFE_MAX ? Number(value) : value
}

const atNum = (values: ArrayLike<number>, index: number) => values[index] ?? 0
const atBig = (values: BigInt64Array | BigUint64Array, index: number) => values[index] ?? 0n
const sliceBytes = (bytes: Uint8Array, offsets: Uint32Array, index: number) =>
  bytes.subarray(atNum(offsets, index), atNum(offsets, index + 1))

function decodeAsciiSlice(
  data: Extract<WireColumnData, { kind: 'text' }>,
  start: number,
  len: number,
  result: (string | null)[],
) {
  const { offsets, bytes, nulls } = data
  const baseByte = atNum(offsets, start)
  const joined = textDecoder.decode(bytes.subarray(baseByte, atNum(offsets, start + len)))
  for (let i = 0; i < len; i++) {
    result[i] =
      nulls !== null && nulls[start + i] === 1
        ? null
        : joined.slice(atNum(offsets, start + i) - baseByte, atNum(offsets, start + i + 1) - baseByte)
  }
  return result
}

export function decodeWireTextSlice(
  data: Extract<WireColumnData, { kind: 'text' }>,
  start: number,
  len: number,
): (string | null)[] {
  const result: (string | null)[] = []
  result.length = len
  if (len === 0) return result
  if (data.ascii) return decodeAsciiSlice(data, start, len, result)
  const { offsets, bytes, nulls } = data
  for (let i = 0; i < len; i++) {
    result[i] =
      nulls !== null && nulls[start + i] === 1
        ? null
        : textDecoder.decode(sliceBytes(bytes, offsets, start + i))
  }
  return result
}

export function wireCellValue(col: WireColumn, row: number): unknown {
  const fb = col.fallbacks?.get(row)
  if (fb !== undefined) return fb
  const { data } = col
  if (data.nulls !== null && data.nulls[row] === 1) return null
  switch (data.kind) {
    case 'bigint':
      return formatBigIntCell(col.type, atBig(data.values, row))
    case 'double':
      return atNum(data.values, row)
    case 'int32': {
      const value = atNum(data.values, row)
      return col.type === 'DATE' ? formatEpochDay(value) : value
    }
    case 'boolean':
      return data.values[row] === 1
    case 'uuid':
      return formatUuidLoHi(atBig(data.values, row * 2), atBig(data.values, row * 2 + 1))
    case 'blob':
      return sliceBytes(data.bytes, data.offsets, row)
    case 'text': {
      const text = textDecoder.decode(sliceBytes(data.bytes, data.offsets, row))
      return col.rawJson ? rawJson(text) : text
    }
  }
}

function populateTextColumn(col: WireColumn, records: Record<string, unknown>[], from: number, len: number) {
  if (col.data.kind !== 'text') return
  const strings = decodeWireTextSlice(col.data, from, len)
  for (let i = 0; i < len; i++) {
    const record = records[i]
    if (!record) continue
    const fb = col.fallbacks?.get(from + i)
    if (fb !== undefined) {
      record[col.name] = fb
    } else {
      const text = strings[i] ?? null
      record[col.name] = text === null ? null : col.rawJson ? rawJson(text) : text
    }
  }
}

function recordInSlice(records: Record<string, unknown>[], idx: number, from: number, end: number) {
  return idx >= from && idx < end ? records[idx - from] : undefined
}

function applyBatchBookkeeping(
  batch: WireColumnBatch,
  records: Record<string, unknown>[],
  from: number,
  len: number,
) {
  const end = from + len
  if (batch.tombstones) {
    for (const idx of batch.tombstones) {
      const record = recordInSlice(records, idx, from, end)
      if (record) record._deleted = true
    }
  }
  if (batch.errors) {
    for (const [idx, list] of batch.errors) {
      const record = recordInSlice(records, idx, from, end)
      if (record) record[MISFITS_FIELD] = [...list]
    }
  }
}

export function wireBatchToRecords(
  batch: WireColumnBatch,
  from = 0,
  to = batch.rowCount,
): Record<string, unknown>[] {
  const len = Math.max(0, Math.min(to, batch.rowCount) - from)
  const records: Record<string, unknown>[] = []
  records.length = len
  for (let i = 0; i < len; i++) records[i] = {}
  for (const col of batch.columns) {
    if (col.data.kind === 'text') {
      populateTextColumn(col, records, from, len)
      continue
    }
    for (let i = 0; i < len; i++) {
      const record = records[i]
      if (record) record[col.name] = wireCellValue(col, from + i)
    }
  }
  applyBatchBookkeeping(batch, records, from, len)
  return records
}
