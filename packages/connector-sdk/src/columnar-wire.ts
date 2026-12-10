import type { ColumnType } from './column-types.ts'
import type { Misfit } from './misfits.ts'

export type WireColumnData =
  | { kind: 'bigint'; values: BigInt64Array; nulls: Uint8Array | null }
  | { kind: 'double'; values: Float64Array; nulls: Uint8Array | null }
  | { kind: 'int32'; values: Int32Array; nulls: Uint8Array | null }
  | { kind: 'boolean'; values: Uint8Array; nulls: Uint8Array | null }
  | { kind: 'text'; offsets: Uint32Array; bytes: Uint8Array; nulls: Uint8Array | null; ascii: boolean }
  | { kind: 'blob'; offsets: Uint32Array; bytes: Uint8Array; nulls: Uint8Array | null }
  | { kind: 'uuid'; values: BigUint64Array; nulls: Uint8Array | null }

export interface WireColumn {
  readonly name: string
  readonly type: ColumnType
  readonly data: WireColumnData
  readonly rawJson?: boolean
  readonly fallbacks?: ReadonlyMap<number, string> | null
}

export interface WireColumnBatch {
  readonly rowCount: number
  readonly columns: readonly WireColumn[]
  readonly tombstones?: readonly number[] | null
  readonly errors?: ReadonlyMap<number, readonly Misfit[]> | null
}

export interface DecodedColumnarFrame {
  readonly batch: WireColumnBatch
  readonly stream?: string
}

export interface PipeFrame {
  readonly callId: number
  readonly seq: number
  readonly payload: Uint8Array
}

const FRAME_MAGIC = 0x01_00_5445
const PIPE_MAGIC = 0x434c5445
const HEADER_BYTES = 24
const PIPE_HEADER_BYTES = 16
const MAX_FRAME_BYTES = 256 * 1024 * 1024

const KIND_BIGINT = 0
const KIND_DOUBLE = 1
const KIND_INT32 = 2
const KIND_BOOLEAN = 3
const KIND_TEXT = 4
const KIND_BLOB = 5
const KIND_UUID = 6

const COL_HAS_NULLS = 1
const COL_RAW_JSON = 2
const COL_ASCII = 4
const COL_HAS_FALLBACKS = 8

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true })

const align8 = (offset: number) => (offset + 7) & ~7

const nullPackBytes = (rowCount: number) => (rowCount + 7) >>> 3

function kindCodeOf(data: WireColumnData): number {
  switch (data.kind) {
    case 'bigint':
      return KIND_BIGINT
    case 'double':
      return KIND_DOUBLE
    case 'int32':
      return KIND_INT32
    case 'boolean':
      return KIND_BOOLEAN
    case 'text':
      return KIND_TEXT
    case 'blob':
      return KIND_BLOB
    case 'uuid':
      return KIND_UUID
  }
}

function packNulls(nulls: Uint8Array, dest: Uint8Array, offset: number) {
  for (let i = 0; i < nulls.length; i++) {
    if (nulls[i] === 1) {
      const at = offset + (i >>> 3)
      dest[at] = (dest[at] ?? 0) | (1 << (i & 7))
    }
  }
}

function unpackNulls(src: Uint8Array, offset: number, rowCount: number): Uint8Array {
  const nulls = new Uint8Array(rowCount)
  for (let i = 0; i < rowCount; i++) {
    if (((src[offset + (i >>> 3)] ?? 0) & (1 << (i & 7))) !== 0) nulls[i] = 1
  }
  return nulls
}

type ColumnMetaTuple = [name: string, type: ColumnType, kindCode: number, flags: number]

interface FrameMeta {
  s?: string
  c: ColumnMetaTuple[]
}

interface PreparedEncodeColumn {
  readonly col: WireColumn
  readonly meta: ColumnMetaTuple
  readonly fallbacks: Uint8Array | null
  readonly byteLength: number
}

function dataSectionBytes(data: WireColumnData, rowCount: number) {
  switch (data.kind) {
    case 'bigint':
    case 'double':
      return align8(rowCount * 8)
    case 'int32':
      return align8(rowCount * 4)
    case 'boolean':
      return align8(rowCount)
    case 'uuid':
      return align8(rowCount * 16)
    case 'text':
    case 'blob':
      return 8 + align8((rowCount + 1) * 4) + align8(data.bytes.byteLength)
  }
}

function prepareEncodeColumn(
  col: WireColumn,
  rowCount: number,
  packedNullSize: number,
): PreparedEncodeColumn {
  const hasNulls = col.data.nulls !== null
  const fb =
    col.fallbacks && col.fallbacks.size > 0 ? textEncoder.encode(JSON.stringify([...col.fallbacks])) : null
  const flags =
    (hasNulls ? COL_HAS_NULLS : 0) |
    (col.rawJson ? COL_RAW_JSON : 0) |
    (col.data.kind === 'text' && col.data.ascii ? COL_ASCII : 0) |
    (fb !== null ? COL_HAS_FALLBACKS : 0)
  const byteLength =
    (hasNulls ? packedNullSize : 0) +
    dataSectionBytes(col.data, rowCount) +
    (fb !== null ? 8 + align8(fb.byteLength) : 0)
  return { col, meta: [col.name, col.type, kindCodeOf(col.data), flags], fallbacks: fb, byteLength }
}

function writeColumnData(
  out: Uint8Array,
  dv: DataView,
  offset: number,
  data: WireColumnData,
  rowCount: number,
): number {
  switch (data.kind) {
    case 'bigint':
    case 'double': {
      const byteLength = rowCount * 8
      out.set(new Uint8Array(data.values.buffer, data.values.byteOffset, byteLength), offset)
      return offset + align8(byteLength)
    }
    case 'int32': {
      const byteLength = rowCount * 4
      out.set(new Uint8Array(data.values.buffer, data.values.byteOffset, byteLength), offset)
      return offset + align8(byteLength)
    }
    case 'boolean':
      out.set(data.values.subarray(0, rowCount), offset)
      return offset + align8(rowCount)
    case 'uuid': {
      const byteLength = rowCount * 16
      out.set(new Uint8Array(data.values.buffer, data.values.byteOffset, byteLength), offset)
      return offset + align8(byteLength)
    }
    case 'text':
    case 'blob': {
      dv.setUint32(offset, data.bytes.byteLength, true)
      let pos = offset + 8
      const offsetsByteLength = (rowCount + 1) * 4
      out.set(new Uint8Array(data.offsets.buffer, data.offsets.byteOffset, offsetsByteLength), pos)
      pos += align8(offsetsByteLength)
      out.set(data.bytes, pos)
      return pos + align8(data.bytes.byteLength)
    }
  }
}

function writePreparedColumn(
  out: Uint8Array,
  dv: DataView,
  startOffset: number,
  prepared: PreparedEncodeColumn,
  rowCount: number,
  packedNullSize: number,
) {
  let offset = startOffset
  if (prepared.col.data.nulls !== null) {
    packNulls(prepared.col.data.nulls, out, offset)
    offset += packedNullSize
  }
  offset = writeColumnData(out, dv, offset, prepared.col.data, rowCount)
  if (prepared.fallbacks !== null) {
    dv.setUint32(offset, prepared.fallbacks.byteLength, true)
    offset += 8
    out.set(prepared.fallbacks, offset)
    offset += align8(prepared.fallbacks.byteLength)
  }
  return offset
}

function readColumnData(
  aligned: Uint8Array,
  dv: DataView,
  offset: number,
  kindCode: number,
  nulls: Uint8Array | null,
  ascii: boolean,
  rowCount: number,
): { data: WireColumnData; nextOffset: number } {
  const base = aligned.byteOffset
  switch (kindCode) {
    case KIND_BIGINT:
      return {
        data: { kind: 'bigint', values: new BigInt64Array(aligned.buffer, base + offset, rowCount), nulls },
        nextOffset: offset + align8(rowCount * 8),
      }
    case KIND_DOUBLE:
      return {
        data: { kind: 'double', values: new Float64Array(aligned.buffer, base + offset, rowCount), nulls },
        nextOffset: offset + align8(rowCount * 8),
      }
    case KIND_INT32:
      return {
        data: { kind: 'int32', values: new Int32Array(aligned.buffer, base + offset, rowCount), nulls },
        nextOffset: offset + align8(rowCount * 4),
      }
    case KIND_BOOLEAN:
      return {
        data: { kind: 'boolean', values: aligned.subarray(offset, offset + rowCount), nulls },
        nextOffset: offset + align8(rowCount),
      }
    case KIND_UUID:
      return {
        data: {
          kind: 'uuid',
          values: new BigUint64Array(aligned.buffer, base + offset, rowCount * 2),
          nulls,
        },
        nextOffset: offset + align8(rowCount * 16),
      }
    case KIND_TEXT:
    case KIND_BLOB: {
      const dataByteLength = dv.getUint32(offset, true)
      let pos = offset + 8
      const offsets = new Uint32Array(aligned.buffer, base + pos, rowCount + 1)
      pos += align8((rowCount + 1) * 4)
      const bytes = aligned.subarray(pos, pos + dataByteLength)
      pos += align8(dataByteLength)
      const data: WireColumnData =
        kindCode === KIND_TEXT
          ? { kind: 'text', offsets, bytes, nulls, ascii }
          : { kind: 'blob', offsets, bytes, nulls }
      return { data, nextOffset: pos }
    }
    default:
      throw new Error(`Unknown columnar wire column kind: ${kindCode}`)
  }
}

function decodeColumn(
  aligned: Uint8Array,
  dv: DataView,
  startOffset: number,
  tuple: ColumnMetaTuple,
  rowCount: number,
  packedNullSize: number,
) {
  const [name, type, kindCode, flags] = tuple
  let offset = startOffset
  let nulls: Uint8Array | null = null
  if ((flags & COL_HAS_NULLS) !== 0) {
    nulls = unpackNulls(aligned, offset, rowCount)
    offset += packedNullSize
  }
  const { data, nextOffset } = readColumnData(
    aligned,
    dv,
    offset,
    kindCode,
    nulls,
    (flags & COL_ASCII) !== 0,
    rowCount,
  )
  offset = nextOffset
  let fallbacks: Map<number, string> | null = null
  if ((flags & COL_HAS_FALLBACKS) !== 0) {
    const fbLen = dv.getUint32(offset, true)
    offset += 8
    const entries = JSON.parse(textDecoder.decode(aligned.subarray(offset, offset + fbLen))) as [
      number,
      string,
    ][]
    fallbacks = new Map(entries)
    offset += align8(fbLen)
  }
  const col: WireColumn = {
    name,
    type,
    data,
    ...((flags & COL_RAW_JSON) !== 0 ? { rawJson: true } : {}),
    ...(fallbacks ? { fallbacks } : {}),
  }
  return { col, nextOffset: offset }
}

function writeTombstones(out: Uint8Array, offset: number, tombstones: readonly number[]) {
  if (tombstones.length === 0) return offset
  const view = new Uint32Array(out.buffer, offset, tombstones.length)
  view.set(tombstones)
  return offset + align8(tombstones.length * 4)
}

function writeBytesAligned(out: Uint8Array, offset: number, bytes: Uint8Array) {
  if (bytes.byteLength === 0) return offset
  out.set(bytes, offset)
  return offset + align8(bytes.byteLength)
}

const EMPTY_BYTES = new Uint8Array(0)

function encodeFrameAt(batch: WireColumnBatch, stream: string | undefined, leadingBytes: number): Uint8Array {
  const { rowCount } = batch
  const tombstones = batch.tombstones ?? []
  const errorsBytes =
    batch.errors && batch.errors.size > 0
      ? textEncoder.encode(JSON.stringify([...batch.errors]))
      : EMPTY_BYTES
  const packedNullSize = align8(nullPackBytes(rowCount))
  const prepared = batch.columns.map((col) => prepareEncodeColumn(col, rowCount, packedNullSize))
  const columnsTotal = prepared.reduce((sum, item) => sum + item.byteLength, 0)
  const meta: FrameMeta =
    stream === undefined
      ? { c: prepared.map((item) => item.meta) }
      : { s: stream, c: prepared.map((item) => item.meta) }
  const metaBytes = textEncoder.encode(JSON.stringify(meta))
  const frameBytes =
    HEADER_BYTES +
    align8(metaBytes.byteLength) +
    align8(tombstones.length * 4) +
    align8(errorsBytes.byteLength) +
    columnsTotal

  const out = new Uint8Array(leadingBytes + frameBytes)
  const dv = new DataView(out.buffer)
  dv.setUint32(leadingBytes + 0, FRAME_MAGIC, true)
  dv.setUint32(leadingBytes + 4, rowCount, true)
  dv.setUint32(leadingBytes + 8, prepared.length, true)
  dv.setUint32(leadingBytes + 12, metaBytes.byteLength, true)
  dv.setUint32(leadingBytes + 16, tombstones.length, true)
  dv.setUint32(leadingBytes + 20, errorsBytes.byteLength, true)

  let offset = writeBytesAligned(out, leadingBytes + HEADER_BYTES, metaBytes)
  offset = writeTombstones(out, offset, tombstones)
  offset = writeBytesAligned(out, offset, errorsBytes)
  for (const item of prepared) offset = writePreparedColumn(out, dv, offset, item, rowCount, packedNullSize)
  return out
}

export function encodeColumnarFrame(batch: WireColumnBatch, stream?: string): Uint8Array {
  return encodeFrameAt(batch, stream, 0)
}

export function encodeColumnarPipeFrame(
  callId: number,
  seq: number,
  batch: WireColumnBatch,
  stream?: string,
): Uint8Array {
  const out = encodeFrameAt(batch, stream, PIPE_HEADER_BYTES)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, PIPE_MAGIC, true)
  dv.setUint32(4, out.byteLength - PIPE_HEADER_BYTES, true)
  dv.setUint32(8, callId, true)
  dv.setUint32(12, seq, true)
  return out
}

function readHeader(aligned: Uint8Array, dv: DataView) {
  if (aligned.byteLength < HEADER_BYTES) {
    throw new Error(`Truncated columnar frame (${aligned.byteLength} bytes)`)
  }
  if (dv.getUint32(0, true) !== FRAME_MAGIC) throw new Error('Invalid columnar frame magic header')
  return {
    rowCount: dv.getUint32(4, true),
    columnCount: dv.getUint32(8, true),
    metaLength: dv.getUint32(12, true),
    tombstonesCount: dv.getUint32(16, true),
    errorsByteLength: dv.getUint32(20, true),
  }
}

export function decodeColumnarFrame(bytes: Uint8Array): DecodedColumnarFrame {
  const aligned = (bytes.byteOffset & 7) === 0 ? bytes : bytes.slice()
  const dv = new DataView(aligned.buffer, aligned.byteOffset, aligned.byteLength)
  const header = readHeader(aligned, dv)
  let offset = HEADER_BYTES
  const meta = JSON.parse(
    textDecoder.decode(aligned.subarray(offset, offset + header.metaLength)),
  ) as FrameMeta
  offset += align8(header.metaLength)

  let tombstones: number[] | null = null
  if (header.tombstonesCount > 0) {
    tombstones = Array.from(
      new Uint32Array(aligned.buffer, aligned.byteOffset + offset, header.tombstonesCount),
    )
    offset += align8(header.tombstonesCount * 4)
  }
  let errors: Map<number, readonly Misfit[]> | null = null
  if (header.errorsByteLength > 0) {
    const text = textDecoder.decode(aligned.subarray(offset, offset + header.errorsByteLength))
    errors = new Map(JSON.parse(text) as [number, Misfit[]][])
    offset += align8(header.errorsByteLength)
  }

  const packedNullSize = align8(nullPackBytes(header.rowCount))
  const columns: WireColumn[] = []
  for (let i = 0; i < header.columnCount; i++) {
    const colMeta = meta.c[i]
    if (!colMeta) throw new Error(`Missing metadata for column ${i}`)
    const decoded = decodeColumn(aligned, dv, offset, colMeta, header.rowCount, packedNullSize)
    columns.push(decoded.col)
    offset = decoded.nextOffset
  }
  const batch: WireColumnBatch = {
    rowCount: header.rowCount,
    columns,
    ...(tombstones ? { tombstones } : {}),
    ...(errors ? { errors } : {}),
  }
  return meta.s === undefined ? { batch } : { batch, stream: meta.s }
}

function readUint32LE(source: Uint8Array, pos: number): number {
  return (
    ((source[pos] ?? 0) |
      ((source[pos + 1] ?? 0) << 8) |
      ((source[pos + 2] ?? 0) << 16) |
      ((source[pos + 3] ?? 0) << 24)) >>>
    0
  )
}

function readPipeHeader(source: Uint8Array, pos: number) {
  if (readUint32LE(source, pos) !== PIPE_MAGIC) throw new Error('Corrupt columnar pipe stream header')
  const payloadLen = readUint32LE(source, pos + 4)
  if (payloadLen > MAX_FRAME_BYTES) throw new Error(`Columnar frame too large (${payloadLen} bytes)`)
  return { payloadLen, callId: readUint32LE(source, pos + 8), seq: readUint32LE(source, pos + 12) }
}

export class ColumnarFrameReader {
  private readonly headerBuf = new Uint8Array(PIPE_HEADER_BYTES)
  private headerFilled = 0
  private pendingCallId = 0
  private pendingSeq = 0
  private payload: Uint8Array | null = null
  private payloadFilled = 0

  get hasPendingBytes() {
    return this.headerFilled > 0 || this.payload !== null
  }

  push(chunk: Uint8Array): PipeFrame[] {
    if (chunk.byteLength === 0) return []
    const frames: PipeFrame[] = []
    let pos = 0
    while (pos < chunk.byteLength) {
      if (this.payload !== null) {
        pos = this.fillPayload(this.payload, chunk, pos, frames)
      } else if (this.headerFilled === 0 && chunk.byteLength - pos >= PIPE_HEADER_BYTES) {
        pos = this.consumeDirectFrame(chunk, pos, frames)
      } else {
        pos = this.consumeSplitHeader(chunk, pos, frames)
      }
    }
    return frames
  }

  private consumeDirectFrame(chunk: Uint8Array, pos: number, frames: PipeFrame[]): number {
    const { payloadLen, callId, seq } = readPipeHeader(chunk, pos)
    const sliceStart = pos + PIPE_HEADER_BYTES
    const sliceEnd = sliceStart + payloadLen
    if (sliceEnd <= chunk.byteLength) {
      const zeroCopy = pos === 0 && sliceEnd === chunk.byteLength && (chunk.byteOffset & 7) === 0
      const data = zeroCopy ? chunk.subarray(sliceStart, sliceEnd) : chunk.slice(sliceStart, sliceEnd)
      frames.push({ callId, seq, payload: data })
      return sliceEnd
    }
    const target = this.beginPayload(callId, seq, payloadLen)
    return this.fillPayload(target, chunk, sliceStart, frames)
  }

  private consumeSplitHeader(chunk: Uint8Array, pos: number, frames: PipeFrame[]): number {
    const take = Math.min(PIPE_HEADER_BYTES - this.headerFilled, chunk.byteLength - pos)
    this.headerBuf.set(chunk.subarray(pos, pos + take), this.headerFilled)
    this.headerFilled += take
    if (this.headerFilled === PIPE_HEADER_BYTES) {
      const { payloadLen, callId, seq } = readPipeHeader(this.headerBuf, 0)
      this.headerFilled = 0
      if (payloadLen === 0) frames.push({ callId, seq, payload: new Uint8Array(0) })
      else this.beginPayload(callId, seq, payloadLen)
    }
    return pos + take
  }

  private beginPayload(callId: number, seq: number, payloadLen: number): Uint8Array {
    this.pendingCallId = callId
    this.pendingSeq = seq
    const target = new Uint8Array(payloadLen)
    this.payload = target
    this.payloadFilled = 0
    return target
  }

  private fillPayload(target: Uint8Array, chunk: Uint8Array, pos: number, frames: PipeFrame[]): number {
    const take = Math.min(target.byteLength - this.payloadFilled, chunk.byteLength - pos)
    target.set(chunk.subarray(pos, pos + take), this.payloadFilled)
    this.payloadFilled += take
    if (this.payloadFilled === target.byteLength) {
      frames.push({ callId: this.pendingCallId, seq: this.pendingSeq, payload: target })
      this.payload = null
      this.payloadFilled = 0
    }
    return pos + take
  }
}
