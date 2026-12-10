import type { ColumnType, WireColumn, WireColumnBatch, WireColumnData } from '@etlo/connector-sdk'
import type { CopyRow } from './copy-text.ts'

export type BinaryWireKind =
  | 'int2'
  | 'int4'
  | 'int8'
  | 'float4'
  | 'float8'
  | 'bool'
  | 'date'
  | 'timestamp'
  | 'timestamptz'
  | 'time'
  | 'uuid'
  | 'bytea'
  | 'utf8'
  | 'jsonb'

export interface BinaryColumnSpec {
  readonly name: string
  readonly type: ColumnType
  readonly wireKind: BinaryWireKind
  readonly rawJson?: boolean
  readonly includeInBatch: boolean
}

export interface BinaryBatchResult {
  readonly batch: WireColumnBatch
  readonly lastRow: CopyRow | null
}

const PG_BINARY_SIGNATURE = [0x50, 0x47, 0x43, 0x4f, 0x50, 0x59, 0x0a, 0xff, 0x0d, 0x0a, 0x00] as const
const HEADER_FIXED_BYTES = 19
const PG_EPOCH_DIFF_DAYS = 10_957
const PG_EPOCH_DIFF_US = 946_684_800_000_000n
const PG_EPOCH_DIFF_US_HI = Number(PG_EPOCH_DIFF_US >> 32n)
const PG_EPOCH_DIFF_US_LO = Number(PG_EPOCH_DIFF_US & 0xffffffffn)
const PG_INT32_MAX = 0x7fffffff
const PG_INT32_MIN = -0x80000000
const DAY_MICROS = 86_400_000_000n
const INITIAL_VARLEN_PER_ROW = 16
const MAX_CARRYOVER_INIT = 131_072
const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true })

function isPgSignature(buf: Uint8Array): boolean {
  for (let i = 0; i < PG_BINARY_SIGNATURE.length; i++) {
    if (buf[i] !== PG_BINARY_SIGNATURE[i]) return false
  }
  return true
}

function scanRowEnd(dv: DataView, pos: number, ncols: number, len: number): number {
  let scan = pos + 2
  for (let c = 0; c < ncols; c++) {
    if (scan + 4 > len) return -1
    const flen = dv.getInt32(scan, false)
    scan += 4
    if (flen > 0) {
      if (scan + flen > len) return -1
      scan += flen
    }
  }
  return scan
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

function formatIsoDate(epochDay: number): string {
  const z = epochDay + 719_468
  const era = Math.floor(z / 146_097)
  const doe = z - era * 146_097
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  )
  let year = yoe + era * 400
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1
  const month = mp + (mp < 10 ? 3 : -9)
  if (month <= 2) year += 1
  if (year <= 0) return `${pad(1 - year, 4)}-${pad(month, 2)}-${pad(day, 2)} BC`
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`
}

function formatIsoTimestamp(unixMicros: bigint, withTz: boolean): string {
  let day = unixMicros / DAY_MICROS
  let rem = unixMicros % DAY_MICROS
  if (rem < 0n) {
    rem += DAY_MICROS
    day -= 1n
  }
  const totalSec = Number(rem / 1_000_000n)
  const us = Number(rem % 1_000_000n)
  const h = Math.floor(totalSec / 3_600)
  const m = Math.floor((totalSec % 3_600) / 60)
  const s = totalSec % 60
  const datePart = formatIsoDate(Number(day))
  const isBc = datePart.endsWith(' BC')
  const baseDate = isBc ? datePart.slice(0, -3) : datePart
  const frac = us === 0 ? '' : `.${pad(us, 6).replace(/0+$/, '')}`
  const tz = withTz ? '+00' : ''
  return `${baseDate} ${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)}${frac}${tz}${isBc ? ' BC' : ''}`
}

function formatUuidFromWords(hi64: bigint, lo64: bigint): string {
  const hex = hi64.toString(16).padStart(16, '0') + lo64.toString(16).padStart(16, '0')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function nonFiniteText(value: number): string {
  if (Number.isNaN(value)) return 'NaN'
  return value > 0 ? 'Infinity' : '-Infinity'
}

interface ColumnBuilder {
  readonly spec: BinaryColumnSpec
  writeCell(buf: Uint8Array, dv: DataView, pos: number, flen: number, row: number): void
  writeNull(row: number): void
  formatRow(row: number): string | null
  finish(rowCount: number): WireColumn
}

function markNull(nulls: Uint8Array | null, capacity: number, row: number): Uint8Array {
  const mask = nulls ?? new Uint8Array(capacity)
  mask[row] = 1
  return mask
}

function addFallback(fallbacks: Map<number, string> | null, row: number, value: string): Map<number, string> {
  const map = fallbacks ?? new Map<number, string>()
  map.set(row, value)
  return map
}

function createIntBuilder(spec: BinaryColumnSpec, capacity: number): ColumnBuilder {
  const values = new BigInt64Array(capacity)
  const u32 = new Uint32Array(values.buffer)
  let nulls: Uint8Array | null = null
  return {
    spec,
    writeNull(row) {
      nulls = markNull(nulls, capacity, row)
    },
    writeCell(_buf, dv, pos, _flen, row) {
      if (spec.wireKind === 'int2') {
        const v = dv.getInt16(pos, false)
        u32[row * 2] = v >>> 0
        u32[row * 2 + 1] = v < 0 ? 0xffffffff : 0
      } else if (spec.wireKind === 'int4') {
        const v = dv.getInt32(pos, false)
        u32[row * 2] = v >>> 0
        u32[row * 2 + 1] = v < 0 ? 0xffffffff : 0
      } else {
        u32[row * 2 + 1] = dv.getUint32(pos, false)
        u32[row * 2] = dv.getUint32(pos + 4, false)
      }
    },
    formatRow(row) {
      if (nulls?.[row] === 1) return null
      return (values[row] ?? 0n).toString()
    },
    finish(rowCount) {
      const data: WireColumnData = {
        kind: 'bigint',
        values: values.subarray(0, rowCount),
        nulls: nulls ? nulls.subarray(0, rowCount) : null,
      }
      return { name: spec.name, type: spec.type, data }
    },
  }
}

function createFloatBuilder(spec: BinaryColumnSpec, capacity: number): ColumnBuilder {
  const values = new Float64Array(capacity)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  const isFloat4 = spec.wireKind === 'float4'
  return {
    spec,
    writeNull(row) {
      nulls = markNull(nulls, capacity, row)
    },
    writeCell(_buf, dv, pos, _flen, row) {
      const value = isFloat4 ? dv.getFloat32(pos, false) : dv.getFloat64(pos, false)
      if (!Number.isFinite(value)) {
        nulls = markNull(nulls, capacity, row)
        fallbacks = addFallback(fallbacks, row, nonFiniteText(value))
      } else {
        values[row] = value
      }
    },
    formatRow(row) {
      if (fallbacks?.has(row)) return fallbacks.get(row) ?? null
      if (nulls?.[row] === 1) return null
      return String(values[row] ?? 0)
    },
    finish(rowCount) {
      const data: WireColumnData = {
        kind: 'double',
        values: values.subarray(0, rowCount),
        nulls: nulls ? nulls.subarray(0, rowCount) : null,
      }
      return fallbacks
        ? { name: spec.name, type: spec.type, data, fallbacks }
        : { name: spec.name, type: spec.type, data }
    },
  }
}

function createBoolBuilder(spec: BinaryColumnSpec, capacity: number): ColumnBuilder {
  const values = new Uint8Array(capacity)
  let nulls: Uint8Array | null = null
  return {
    spec,
    writeNull(row) {
      nulls = markNull(nulls, capacity, row)
    },
    writeCell(buf, _dv, pos, _flen, row) {
      values[row] = buf[pos] === 0 ? 0 : 1
    },
    formatRow(row) {
      if (nulls?.[row] === 1) return null
      return values[row] === 1 ? 't' : 'f'
    },
    finish(rowCount) {
      const data: WireColumnData = {
        kind: 'boolean',
        values: values.subarray(0, rowCount),
        nulls: nulls ? nulls.subarray(0, rowCount) : null,
      }
      return { name: spec.name, type: spec.type, data }
    },
  }
}

function createDateBuilder(spec: BinaryColumnSpec, capacity: number): ColumnBuilder {
  const values = new Int32Array(capacity)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  return {
    spec,
    writeNull(row) {
      nulls = markNull(nulls, capacity, row)
    },
    writeCell(_buf, dv, pos, _flen, row) {
      const pgDays = dv.getInt32(pos, false)
      if (pgDays === PG_INT32_MAX || pgDays === PG_INT32_MIN) {
        nulls = markNull(nulls, capacity, row)
        fallbacks = addFallback(fallbacks, row, pgDays === PG_INT32_MAX ? 'infinity' : '-infinity')
      } else {
        values[row] = pgDays + PG_EPOCH_DIFF_DAYS
      }
    },
    formatRow(row) {
      if (fallbacks?.has(row)) return fallbacks.get(row) ?? null
      if (nulls?.[row] === 1) return null
      return formatIsoDate(values[row] ?? 0)
    },
    finish(rowCount) {
      const data: WireColumnData = {
        kind: 'int32',
        values: values.subarray(0, rowCount),
        nulls: nulls ? nulls.subarray(0, rowCount) : null,
      }
      return fallbacks
        ? { name: spec.name, type: spec.type, data, fallbacks }
        : { name: spec.name, type: spec.type, data }
    },
  }
}

function createTimestampBuilder(spec: BinaryColumnSpec, capacity: number): ColumnBuilder {
  const values = new BigInt64Array(capacity)
  const u32 = new Uint32Array(values.buffer)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  const withTz = spec.wireKind === 'timestamptz'
  return {
    spec,
    writeNull(row) {
      nulls = markNull(nulls, capacity, row)
    },
    writeCell(_buf, dv, pos, _flen, row) {
      const hi = dv.getUint32(pos, false)
      const lo = dv.getUint32(pos + 4, false)
      if (hi === 0x7fffffff && lo === 0xffffffff) {
        nulls = markNull(nulls, capacity, row)
        fallbacks = addFallback(fallbacks, row, 'infinity')
        return
      }
      if (hi === 0x80000000 && lo === 0) {
        nulls = markNull(nulls, capacity, row)
        fallbacks = addFallback(fallbacks, row, '-infinity')
        return
      }
      const sumLo = lo + PG_EPOCH_DIFF_US_LO
      u32[row * 2] = sumLo >>> 0
      u32[row * 2 + 1] = (hi + PG_EPOCH_DIFF_US_HI + (sumLo >= 0x1_0000_0000 ? 1 : 0)) >>> 0
    },
    formatRow(row) {
      if (fallbacks?.has(row)) return fallbacks.get(row) ?? null
      if (nulls?.[row] === 1) return null
      return formatIsoTimestamp(values[row] ?? 0n, withTz)
    },
    finish(rowCount) {
      const data: WireColumnData = {
        kind: 'bigint',
        values: values.subarray(0, rowCount),
        nulls: nulls ? nulls.subarray(0, rowCount) : null,
      }
      return fallbacks
        ? { name: spec.name, type: spec.type, data, fallbacks }
        : { name: spec.name, type: spec.type, data }
    },
  }
}

function createUuidBuilder(spec: BinaryColumnSpec, capacity: number): ColumnBuilder {
  const values = new BigUint64Array(capacity * 2)
  const u32 = new Uint32Array(values.buffer)
  let nulls: Uint8Array | null = null
  return {
    spec,
    writeNull(row) {
      nulls = markNull(nulls, capacity, row)
    },
    writeCell(_buf, dv, pos, _flen, row) {
      const base = row * 4
      u32[base + 3] = dv.getUint32(pos, false)
      u32[base + 2] = dv.getUint32(pos + 4, false)
      u32[base + 1] = dv.getUint32(pos + 8, false)
      u32[base] = dv.getUint32(pos + 12, false)
    },
    formatRow(row) {
      if (nulls?.[row] === 1) return null
      return formatUuidFromWords(values[row * 2 + 1] ?? 0n, values[row * 2] ?? 0n)
    },
    finish(rowCount) {
      const data: WireColumnData = {
        kind: 'uuid',
        values: values.subarray(0, rowCount * 2),
        nulls: nulls ? nulls.subarray(0, rowCount) : null,
      }
      return { name: spec.name, type: spec.type, data }
    },
  }
}

function createVarlenBuilder(spec: BinaryColumnSpec, capacity: number): ColumnBuilder {
  const offsets = new Uint32Array(capacity + 1)
  let bytes = new Uint8Array(Math.max(capacity * INITIAL_VARLEN_PER_ROW, 64))
  let written = 0
  let nulls: Uint8Array | null = null
  const isBlob = spec.wireKind === 'bytea'
  const isJsonb = spec.wireKind === 'jsonb'
  return {
    spec,
    writeNull(row) {
      offsets[row] = written
      nulls = markNull(nulls, capacity, row)
    },
    writeCell(buf, _dv, pos, flen, row) {
      offsets[row] = written
      const start = isJsonb && flen > 0 ? pos + 1 : pos
      const len = isJsonb && flen > 0 ? flen - 1 : flen
      if (written + len > bytes.byteLength) {
        const grown = new Uint8Array(Math.max(bytes.byteLength * 2, written + len))
        grown.set(bytes.subarray(0, written), 0)
        bytes = grown
      }
      if (len > 0) {
        bytes.set(buf.subarray(start, start + len), written)
        written += len
      }
    },
    formatRow(row) {
      if (nulls?.[row] === 1) return null
      const start = offsets[row] ?? 0
      const end = offsets[row + 1] ?? written
      return textDecoder.decode(bytes.subarray(start, end))
    },
    finish(rowCount) {
      offsets[rowCount] = written
      const slice = bytes.subarray(0, written)
      const trimOffsets = offsets.subarray(0, rowCount + 1)
      const trimNulls = nulls ? nulls.subarray(0, rowCount) : null
      if (isBlob) {
        return {
          name: spec.name,
          type: spec.type,
          data: { kind: 'blob', offsets: trimOffsets, bytes: slice, nulls: trimNulls },
        }
      }
      return {
        name: spec.name,
        type: spec.type,
        data: { kind: 'text', offsets: trimOffsets, bytes: slice, nulls: trimNulls, ascii: false },
        ...(spec.rawJson ? { rawJson: true } : {}),
      }
    },
  }
}

function createColumnBuilder(spec: BinaryColumnSpec, capacity: number): ColumnBuilder {
  switch (spec.wireKind) {
    case 'int2':
    case 'int4':
    case 'int8':
    case 'time':
      return createIntBuilder(spec, capacity)
    case 'float4':
    case 'float8':
      return createFloatBuilder(spec, capacity)
    case 'bool':
      return createBoolBuilder(spec, capacity)
    case 'date':
      return createDateBuilder(spec, capacity)
    case 'timestamp':
    case 'timestamptz':
      return createTimestampBuilder(spec, capacity)
    case 'uuid':
      return createUuidBuilder(spec, capacity)
    case 'bytea':
    case 'utf8':
    case 'jsonb':
      return createVarlenBuilder(spec, capacity)
  }
}

export class CopyBinaryReader {
  private work = new Uint8Array(MAX_CARRYOVER_INIT)
  private leftLen = 0
  private headerParsed = false
  private finished = false
  private builders: ColumnBuilder[]
  private rowCount = 0

  constructor(
    private readonly specs: readonly BinaryColumnSpec[],
    private readonly batchRows: number,
    private readonly extractLastRow: boolean,
  ) {
    this.builders = specs.map((spec) => createColumnBuilder(spec, batchRows))
  }

  push(chunk: Uint8Array): BinaryBatchResult[] {
    if (chunk.byteLength === 0) return []
    const { buf, len } = this.mergeChunk(chunk)
    const dv = new DataView(buf.buffer, buf.byteOffset, len)
    let pos = 0
    if (!this.headerParsed) {
      const afterHeader = this.parseHeader(buf, dv, len)
      if (afterHeader < 0) {
        this.saveLeftover(buf, 0, len)
        return []
      }
      pos = afterHeader
      this.headerParsed = true
    }
    const ready: BinaryBatchResult[] = []
    pos = this.consumeRows(buf, dv, pos, len, ready)
    if (pos < len && !this.finished) this.saveLeftover(buf, pos, len)
    return ready
  }

  end(): BinaryBatchResult | null {
    if (!this.finished || this.leftLen > 0) {
      throw new Error("Postgres' COPY ended inside a row, so the read stopped rather than drop it")
    }
    if (this.rowCount === 0) return null
    return this.flushBatch()
  }

  private mergeChunk(chunk: Uint8Array): { buf: Uint8Array; len: number } {
    if (this.leftLen === 0) return { buf: chunk, len: chunk.byteLength }
    const needed = this.leftLen + chunk.byteLength
    if (needed > this.work.byteLength) {
      const grown = new Uint8Array(Math.max(needed, this.work.byteLength * 2))
      grown.set(this.work.subarray(0, this.leftLen), 0)
      this.work = grown
    }
    this.work.set(chunk, this.leftLen)
    this.leftLen = 0
    return { buf: this.work, len: needed }
  }

  private saveLeftover(buf: Uint8Array, start: number, len: number) {
    const count = len - start
    if (count > this.work.byteLength) {
      this.work = new Uint8Array(Math.max(count, this.work.byteLength * 2))
    }
    this.work.set(buf.subarray(start, len), 0)
    this.leftLen = count
  }

  private parseHeader(buf: Uint8Array, dv: DataView, len: number): number {
    if (len < HEADER_FIXED_BYTES) return -1
    if (!isPgSignature(buf)) throw new Error('Postgres COPY binary stream had an unexpected header signature')
    const extLen = dv.getInt32(15, false)
    if (extLen < 0) throw new Error('Postgres COPY binary stream had a negative header extension length')
    if (len < HEADER_FIXED_BYTES + extLen) return -1
    return HEADER_FIXED_BYTES + extLen
  }

  private consumeRows(
    buf: Uint8Array,
    dv: DataView,
    startPos: number,
    len: number,
    ready: BinaryBatchResult[],
  ): number {
    let pos = startPos
    while (pos + 2 <= len) {
      const ncols = dv.getInt16(pos, false)
      if (ncols === -1) {
        this.finished = true
        return pos + 2
      }
      if (ncols !== this.specs.length) {
        throw new Error(`Postgres COPY binary row had ${ncols} columns; expected ${this.specs.length}`)
      }
      const nextPos = scanRowEnd(dv, pos, ncols, len)
      if (nextPos < 0) return pos
      this.decodeRow(buf, dv, pos + 2, ncols)
      pos = nextPos
      if (this.rowCount === this.batchRows) ready.push(this.flushBatch())
    }
    return pos
  }

  private decodeRow(buf: Uint8Array, dv: DataView, startPos: number, ncols: number) {
    const row = this.rowCount
    let pos = startPos
    for (let c = 0; c < ncols; c++) {
      const flen = dv.getInt32(pos, false)
      pos += 4
      const builder = this.builders[c]
      if (!builder) continue
      if (flen === -1) {
        builder.writeNull(row)
      } else {
        builder.writeCell(buf, dv, pos, flen, row)
        pos += flen
      }
    }
    this.rowCount = row + 1
  }

  private flushBatch(): BinaryBatchResult {
    const count = this.rowCount
    const columns: WireColumn[] = []
    for (const builder of this.builders) {
      const finished = builder.finish(count)
      if (builder.spec.includeInBatch) columns.push(finished)
    }
    const lastRow = this.extractLastRow ? this.builders.map((builder) => builder.formatRow(count - 1)) : null
    this.rowCount = 0
    this.builders = this.specs.map((spec) => createColumnBuilder(spec, this.batchRows))
    return { batch: { rowCount: count, columns }, lastRow }
  }
}
