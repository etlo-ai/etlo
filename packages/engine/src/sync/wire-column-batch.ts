import {
  canonicalJson,
  decodeWireTextSlice,
  errorMessage,
  isDecimalType,
  scaledDecimal,
  timestampMicros,
  type WireColumn,
  type WireColumnBatch,
  type WireColumnData,
} from '@etlo/connector-sdk'
import {
  allocated,
  checkNullKeys,
  findByteCutoff,
  isMissing,
  markNull,
  noteKeyFail,
  recordColumnFailure,
  sliceColumnBatch,
  type ColumnBatch,
  type ColumnData,
  type ColumnResult,
  type CompiledColumnBatchTyper,
  type PreparedColumn,
  type TypedColumnSlice,
  type TypingState,
} from './column-batch.ts'
import { bytesOf, timeMicros, uuidBits } from './exact-values.ts'
import { convertBigInt, epochDay, keyMisfitError, typedAs } from './typing.ts'
import { convertRetypedColumn } from './wire-column-retype.ts'

interface WireColumnMatchContext {
  readonly col: PreparedColumn
  readonly start: number
  readonly len: number
  readonly fallbacks: readonly [number, string][] | null
  readonly state: TypingState
}

function sliceNulls(nulls: Uint8Array | null, start: number, len: number): Uint8Array | null {
  if (nulls === null) return null
  const slice = nulls.subarray(start, start + len)
  for (let i = 0; i < len; i++) {
    if (slice[i] === 1) return slice
  }
  return null
}

function fallbacksInRange(
  fallbacks: ReadonlyMap<number, string> | null | undefined,
  start: number,
  len: number,
) {
  if (!fallbacks || fallbacks.size === 0) return null
  const end = start + len
  let matched: [number, string][] | null = null
  for (const [row, raw] of fallbacks) {
    if (row >= start && row < end) (matched ??= []).push([row - start, raw])
  }
  return matched
}

function allNullColumn(col: PreparedColumn, len: number): ColumnResult {
  if (isDecimalType(col.type)) {
    if (!col.shape) throw new Error(`Missing decimal shape for ${col.name}`)
    return {
      column: {
        kind: 'decimal',
        precision: col.shape.precision,
        data: allocated<bigint | null>(len).fill(null),
      },
      bytes: len * 16,
    }
  }
  const nulls = new Uint8Array(len).fill(1)
  switch (col.type) {
    case 'BIGINT':
    case 'TIMESTAMP':
    case 'TIME':
      return { column: { kind: 'bigint', data: new BigInt64Array(len), nulls }, bytes: len * 16 }
    case 'DOUBLE':
      return { column: { kind: 'double', data: new Float64Array(len), nulls }, bytes: len * 16 }
    case 'DATE':
      return { column: { kind: 'int32', data: new Int32Array(len), nulls }, bytes: len * 16 }
    case 'BOOLEAN':
      return { column: { kind: 'boolean', data: new Uint8Array(len), nulls }, bytes: len * 16 }
    case 'UUID':
      return { column: { kind: 'uuid', data: allocated<bigint | null>(len).fill(null) }, bytes: len * 16 }
    case 'BLOB':
      return { column: { kind: 'blob', data: allocated<Uint8Array | null>(len).fill(null) }, bytes: len * 16 }
    case 'VARCHAR':
    case 'JSON':
      return { column: { kind: 'text', data: allocated<string | null>(len).fill(null) }, bytes: len * 16 }
  }
}

function convertBigIntFallback(type: PreparedColumn['type'], raw: string): bigint {
  if (type === 'TIMESTAMP') {
    const micros = timestampMicros(raw)
    if (micros === undefined) throw new Error('not a timestamp')
    return micros
  }
  if (type === 'TIME') return timeMicros(raw)
  const converted = convertBigInt(raw)
  return typeof converted === 'bigint' ? converted : BigInt(converted)
}

function matchBigInt(
  { col, start, len, fallbacks, state }: WireColumnMatchContext,
  data: Extract<WireColumnData, { kind: 'bigint' }>,
): ColumnResult {
  const slice = data.values.subarray(start, start + len)
  const nulls = sliceNulls(data.nulls, start, len)
  if (!fallbacks) return { column: { kind: 'bigint', data: slice, nulls }, bytes: len * 16 }
  const outData = new BigInt64Array(slice)
  let outNulls: Uint8Array | null = nulls ? new Uint8Array(nulls) : null
  for (const [row, raw] of fallbacks) {
    try {
      outData[row] = convertBigIntFallback(col.type, raw)
      if (outNulls) outNulls[row] = 0
    } catch (error) {
      recordColumnFailure(state, col, row, raw, errorMessage(error))
      outNulls = markNull(outNulls, len, row)
    }
  }
  return { column: { kind: 'bigint', data: outData, nulls: outNulls }, bytes: len * 16 }
}

function matchDouble(
  { col, start, len, fallbacks, state }: WireColumnMatchContext,
  data: Extract<WireColumnData, { kind: 'double' }>,
): ColumnResult {
  const slice = data.values.subarray(start, start + len)
  const nulls = sliceNulls(data.nulls, start, len)
  if (!fallbacks) return { column: { kind: 'double', data: slice, nulls }, bytes: len * 16 }
  const outData = new Float64Array(slice)
  let outNulls: Uint8Array | null = nulls ? new Uint8Array(nulls) : null
  for (const [row, raw] of fallbacks) {
    try {
      outData[row] = typedAs(raw, 'DOUBLE', 'value') as number
      if (outNulls) outNulls[row] = 0
    } catch (error) {
      recordColumnFailure(state, col, row, raw, errorMessage(error))
      outNulls = markNull(outNulls, len, row)
    }
  }
  return { column: { kind: 'double', data: outData, nulls: outNulls }, bytes: len * 16 }
}

function matchDate(
  { col, start, len, fallbacks, state }: WireColumnMatchContext,
  data: Extract<WireColumnData, { kind: 'int32' }>,
): ColumnResult {
  const slice = data.values.subarray(start, start + len)
  const nulls = sliceNulls(data.nulls, start, len)
  if (!fallbacks) return { column: { kind: 'int32', data: slice, nulls }, bytes: len * 16 }
  const outData = new Int32Array(slice)
  let outNulls: Uint8Array | null = nulls ? new Uint8Array(nulls) : null
  for (const [row, raw] of fallbacks) {
    const micros = timestampMicros(raw)
    if (micros === undefined) {
      recordColumnFailure(state, col, row, raw, 'not a date')
      outNulls = markNull(outNulls, len, row)
    } else {
      outData[row] = epochDay(micros)
      if (outNulls) outNulls[row] = 0
    }
  }
  return { column: { kind: 'int32', data: outData, nulls: outNulls }, bytes: len * 16 }
}

function matchBoolean(
  { col, start, len, fallbacks, state }: WireColumnMatchContext,
  data: Extract<WireColumnData, { kind: 'boolean' }>,
): ColumnResult {
  const slice = data.values.subarray(start, start + len)
  const nulls = sliceNulls(data.nulls, start, len)
  if (!fallbacks) return { column: { kind: 'boolean', data: slice, nulls }, bytes: len * 16 }
  const outData = new Uint8Array(slice)
  let outNulls: Uint8Array | null = nulls ? new Uint8Array(nulls) : null
  for (const [row, raw] of fallbacks) {
    try {
      outData[row] = (typedAs(raw, 'BOOLEAN', 'value') as boolean) ? 1 : 0
      if (outNulls) outNulls[row] = 0
    } catch (error) {
      recordColumnFailure(state, col, row, raw, errorMessage(error))
      outNulls = markNull(outNulls, len, row)
    }
  }
  return { column: { kind: 'boolean', data: outData, nulls: outNulls }, bytes: len * 16 }
}

function matchUuid(
  { col, start, len, fallbacks, state }: WireColumnMatchContext,
  data: Extract<WireColumnData, { kind: 'uuid' }>,
): ColumnResult {
  const out = allocated<bigint | null>(len)
  for (let i = 0; i < len; i++) {
    const idx = start + i
    out[i] =
      data.nulls !== null && data.nulls[idx] === 1
        ? null
        : ((data.values[idx * 2 + 1] ?? 0n) << 64n) | (data.values[idx * 2] ?? 0n)
  }
  for (const [row, raw] of fallbacks ?? []) {
    try {
      out[row] = uuidBits(raw)
    } catch (error) {
      recordColumnFailure(state, col, row, raw, errorMessage(error))
      out[row] = null
    }
  }
  return { column: { kind: 'uuid', data: out }, bytes: len * 16 }
}

function matchBlob(
  { col, start, len, fallbacks, state }: WireColumnMatchContext,
  data: Extract<WireColumnData, { kind: 'blob' }>,
): ColumnResult {
  const out = allocated<Uint8Array | null>(len)
  let bytes = len * 8
  for (let i = 0; i < len; i++) {
    const idx = start + i
    if (data.nulls !== null && data.nulls[idx] === 1) {
      out[i] = null
      bytes += 8
    } else {
      const slice = data.bytes.subarray(data.offsets[idx] ?? 0, data.offsets[idx + 1] ?? 0)
      out[i] = slice
      bytes += slice.byteLength
    }
  }
  for (const [row, raw] of fallbacks ?? []) {
    try {
      const parsed = bytesOf(raw)
      out[row] = parsed
      bytes += parsed.byteLength - 8
    } catch (error) {
      recordColumnFailure(state, col, row, raw, errorMessage(error))
      out[row] = null
    }
  }
  return { column: { kind: 'blob', data: out }, bytes }
}

function matchJsonText(
  col: PreparedColumn,
  texts: (string | null)[],
  rawJsonFlag: boolean,
  state: TypingState,
): ColumnResult {
  const out = allocated<string | null>(texts.length)
  let bytes = texts.length * 8
  for (let i = 0; i < texts.length; i++) {
    const raw = texts[i]
    if (isMissing(raw)) {
      out[i] = null
      bytes += 8
      continue
    }
    try {
      const text = rawJsonFlag ? canonicalJson(raw) : (typedAs(raw, 'JSON', 'value') as string)
      out[i] = text
      bytes += text === null ? 8 : text.length
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      out[i] = null
      bytes += 8
    }
  }
  return { column: { kind: 'text', data: out }, bytes }
}

function matchDecimalText(col: PreparedColumn, texts: (string | null)[], state: TypingState): ColumnResult {
  const { shape } = col
  if (!shape) throw new Error(`Missing decimal shape for ${col.name}`)
  const rounding = col.key ? 'refused' : 'half-away-from-zero'
  const out = allocated<bigint | null>(texts.length)
  for (let i = 0; i < texts.length; i++) {
    const raw = texts[i]
    if (isMissing(raw)) {
      out[i] = null
      continue
    }
    try {
      out[i] = scaledDecimal(raw, shape, rounding)
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      out[i] = null
    }
  }
  return { column: { kind: 'decimal', precision: shape.precision, data: out }, bytes: texts.length * 16 }
}

function countNulls(nulls: Uint8Array | null, len: number) {
  if (nulls === null) return 0
  let count = 0
  for (let i = 0; i < len; i++) {
    if (nulls[i] === 1) count++
  }
  return count
}

function matchText(
  { col, start, len, state }: WireColumnMatchContext,
  data: Extract<WireColumnData, { kind: 'text' }>,
  rawJsonFlag: boolean,
): ColumnResult | null {
  if (col.type === 'VARCHAR') {
    const nulls = sliceNulls(data.nulls, start, len)
    const byteSpan = (data.offsets[start + len] ?? 0) - (data.offsets[start] ?? 0)
    const bytes = len * 8 + byteSpan + countNulls(nulls, len) * 8
    return {
      column: { kind: 'utf8', bytes: data.bytes, offsets: data.offsets, nulls, start },
      bytes,
    }
  }
  const texts = decodeWireTextSlice(data, start, len)
  if (col.type === 'JSON') return matchJsonText(col, texts, rawJsonFlag, state)
  if (isDecimalType(col.type)) return matchDecimalText(col, texts, state)
  return null
}

function convertMatchingWireColumn(
  col: PreparedColumn,
  wireCol: WireColumn,
  start: number,
  len: number,
  state: TypingState,
): ColumnResult | null {
  const ctx: WireColumnMatchContext = {
    col,
    start,
    len,
    fallbacks: fallbacksInRange(wireCol.fallbacks, start, len),
    state,
  }
  switch (wireCol.data.kind) {
    case 'bigint':
      return matchBigInt(ctx, wireCol.data)
    case 'double':
      return matchDouble(ctx, wireCol.data)
    case 'int32':
      return matchDate(ctx, wireCol.data)
    case 'boolean':
      return matchBoolean(ctx, wireCol.data)
    case 'uuid':
      return matchUuid(ctx, wireCol.data)
    case 'blob':
      return matchBlob(ctx, wireCol.data)
    case 'text':
      return matchText(ctx, wireCol.data, Boolean(wireCol.rawJson))
  }
}

function collectArrivedErrors(
  wire: WireColumnBatch,
  compiled: CompiledColumnBatchTyper,
  start: number,
  len: number,
  state: TypingState,
) {
  if (!wire.errors || wire.errors.size === 0) return
  const end = start + len
  for (const [idx, list] of wire.errors) {
    if (idx < start || idx >= end || list.length === 0) continue
    const row = idx - start
    const mapped = list.map((each) => ({
      ...each,
      column: compiled.fieldToColumn(each.column) ?? each.column,
    }))
    for (const keyIndex of compiled.keyIndices) {
      const col = compiled.columns[keyIndex]
      if (!col) continue
      const found = mapped.find((each) => each.column === col.name)
      if (found) noteKeyFail(state, row, keyMisfitError(found, col.type))
    }
    state.misfits.set(row, mapped)
  }
}

function sliceTombstones(wire: WireColumnBatch, start: number, consumed: number) {
  if (!wire.tombstones || wire.tombstones.length === 0) return null
  const end = start + consumed
  let tombstones: number[] | null = null
  for (const idx of wire.tombstones) {
    if (idx >= start && idx < end) (tombstones ??= []).push(idx - start)
  }
  return tombstones
}

function resolveWireColumn(
  col: PreparedColumn,
  wireCol: WireColumn | undefined,
  start: number,
  len: number,
  state: TypingState,
): ColumnResult {
  if (wireCol === undefined) return allNullColumn(col, len)
  if (wireCol.type === col.type) {
    const matched = convertMatchingWireColumn(col, wireCol, start, len, state)
    if (matched !== null) return matched
  }
  return convertRetypedColumn({ col, wireCol, start, len, state })
}

function resolveAllWireColumns(
  compiled: CompiledColumnBatchTyper,
  wire: WireColumnBatch,
  start: number,
  len: number,
  state: TypingState,
): { columns: ColumnData[]; bytes: number } {
  let byName: Map<string, WireColumn> | undefined
  const columns = allocated<ColumnData>(compiled.columns.length)
  let bytes = len * 16
  for (const [c, col] of compiled.columns.entries()) {
    const positional = wire.columns[c]
    let wireCol: WireColumn | undefined
    if (positional !== undefined && positional.name === col.field) {
      wireCol = positional
    } else {
      byName ??= new Map(wire.columns.map((candidate) => [candidate.name, candidate]))
      wireCol = byName.get(col.field)
    }
    const result = resolveWireColumn(col, wireCol, start, len, state)
    columns[c] = result.column
    bytes += result.bytes
  }
  return { columns, bytes }
}

export function typeWireColumnBatch(
  compiled: CompiledColumnBatchTyper,
  wire: WireColumnBatch,
  start: number,
  len: number,
  byteBudget: number,
): TypedColumnSlice {
  const state: TypingState = { misfits: new Map(), keyFail: null }
  collectArrivedErrors(wire, compiled, start, len, state)
  const { columns, bytes: colBytes } = resolveAllWireColumns(compiled, wire, start, len, state)
  let bytes = colBytes
  checkNullKeys(columns, compiled, len, state)
  const errors = new Map<number, string>()
  for (const [row, list] of state.misfits) {
    const encoded = JSON.stringify(list)
    errors.set(row, encoded)
    bytes += encoded.length
  }
  const cut =
    bytes >= byteBudget && len > 1
      ? findByteCutoff(columns, errors, len, byteBudget)
      : { consumed: len, bytes }
  if (state.keyFail !== null && state.keyFail.row < cut.consumed) throw state.keyFail.error
  const tombstones = sliceTombstones(wire, start, cut.consumed)
  const full: ColumnBatch = { rowCount: len, columns, errors, tombstones }
  return {
    batch: cut.consumed < len ? sliceColumnBatch(full, 0, cut.consumed) : full,
    bytes: cut.bytes,
    consumed: cut.consumed,
  }
}
