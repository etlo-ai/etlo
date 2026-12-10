import type { DuckDBVector } from '@duckdb/node-api'
import duckdb, { type Vector } from '@duckdb/node-bindings'
import { CHUNK_ROWS } from './column-batch.ts'
import type { TypedRecord } from './destination.ts'

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
const UUID_MSB = 0x8000000000000000n
const INLINE_LIMIT = 12
const STRING_T_BYTES = 16

const STAGING_BUFFER = new ArrayBuffer(CHUNK_ROWS * STRING_T_BYTES)
const STAGING_BYTES = new Uint8Array(STAGING_BUFFER)
const STAGING_U32 = new Uint32Array(STAGING_BUFFER)
const LONG_INDICES = new Uint16Array(CHUNK_ROWS)

export interface ValidityBuffer {
  data: BigUint64Array | null
  setItemValid(index: number, valid: boolean): void
}

interface RawValidity extends ValidityBuffer {
  flush(vector: Vector): void
}

export interface TypedArrayVector<T> {
  readonly items: T
  readonly validity: ValidityBuffer
  flush(): void
}

export interface DataViewVector {
  readonly dataView: DataView
  readonly validity: ValidityBuffer
  setItem(index: number, value: unknown): void
  flush(): void
}

export interface StringCacheVector<T> {
  readonly itemCache: (T | null | undefined)[]
  readonly itemCacheDirty: boolean[]
  readonly validity: ValidityBuffer
  setItem(index: number, value: T | null): void
  flush(): void
}

interface RawVarCharVector {
  readonly vector: Vector
  readonly itemOffset: number
  readonly validity: RawValidity
}

// oxlint-disable-next-line etlo/no-double-cast -- @duckdb/node-api exposes typed-array vector buffers privately at runtime
export const asTypedArrayVector = <T>(vector: DuckDBVector) => vector as unknown as TypedArrayVector<T>
// oxlint-disable-next-line etlo/no-double-cast -- @duckdb/node-api exposes DataView vector buffers privately at runtime
export const asDataViewVector = (vector: DuckDBVector) => vector as unknown as DataViewVector
// oxlint-disable-next-line etlo/no-double-cast -- @duckdb/node-api exposes string-cache vector buffers privately at runtime
export const asStringCacheVector = <T>(vector: DuckDBVector) => vector as unknown as StringCacheVector<T>
// oxlint-disable-next-line etlo/no-double-cast -- @duckdb/node-api exposes the raw native vector and validity buffer privately at runtime
const asRawVarCharVector = (vector: DuckDBVector) => vector as unknown as RawVarCharVector

export interface Utf8ColumnSource {
  readonly bytes: Uint8Array
  readonly offsets: Uint32Array
  readonly nulls: Uint8Array | null
  readonly start: number
}

export function setAllNull(validity: ValidityBuffer, len: number) {
  validity.data = new BigUint64Array(Math.ceil(len / 64))
}

export function applyNullMask(
  validity: ValidityBuffer,
  nulls: Uint8Array | null,
  offset: number,
  len: number,
) {
  if (nulls === null) return
  const data = validity.data
  if (data instanceof BigUint64Array) {
    const words = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >>> 2)
    for (let i = 0; i < len; i++) {
      if (nulls[offset + i] === 1) {
        const slot = i >>> 5
        words[slot] = (words[slot] ?? 0) & ~(1 << (i & 31))
      }
    }
    return
  }
  for (let i = 0; i < len; i++) {
    if (nulls[offset + i] === 1) validity.setItemValid(i, false)
  }
}

function writeInt128(dv: DataView, byteOffset: number, value: bigint) {
  dv.setBigUint64(byteOffset, BigInt.asUintN(64, value), LITTLE_ENDIAN)
  dv.setBigInt64(byteOffset + 8, BigInt.asIntN(64, value >> 64n), LITTLE_ENDIAN)
}

export function writeUuid128(dv: DataView, byteOffset: number, bits: bigint) {
  dv.setBigUint64(byteOffset, BigInt.asUintN(64, bits), LITTLE_ENDIAN)
  dv.setBigInt64(byteOffset + 8, BigInt.asIntN(64, (bits >> 64n) ^ UUID_MSB), LITTLE_ENDIAN)
}

export function writeDecimalValue(dv: DataView, index: number, precision: number, value: bigint) {
  if (precision <= 4) dv.setInt16(index * 2, Number(value), LITTLE_ENDIAN)
  else if (precision <= 9) dv.setInt32(index * 4, Number(value), LITTLE_ENDIAN)
  else if (precision <= 18) dv.setBigInt64(index * 8, value, LITTLE_ENDIAN)
  else writeInt128(dv, index * 16, value)
}

function writeInlineBytes(slot: number, source: Uint8Array, start: number, byteLen: number) {
  STAGING_U32[slot * 4] = byteLen
  const base = slot * STRING_T_BYTES + 4
  for (let k = 0; k < byteLen; k++) STAGING_BYTES[base + k] = source[start + k] ?? 0
}

function writeInlineAscii(slot: number, text: string): boolean {
  const len = text.length
  if (len > INLINE_LIMIT) return false
  const base = slot * STRING_T_BYTES + 4
  for (let k = 0; k < len; k++) {
    const code = text.charCodeAt(k)
    if (code >= 0x80) return false
    STAGING_BYTES[base + k] = code
  }
  STAGING_U32[slot * 4] = len
  return true
}

function flushInlineStaging(rawVec: Vector, itemOffset: number, len: number, inlineCount: number) {
  if (inlineCount > 0) {
    duckdb.copy_data_to_vector(rawVec, itemOffset * STRING_T_BYTES, STAGING_BUFFER, 0, len * STRING_T_BYTES)
  }
}

function fillUtf8Fallback(vec: RawVarCharVector, col: Utf8ColumnSource, offset: number, len: number) {
  const { vector: rawVec, itemOffset, validity } = vec
  const { bytes, offsets, nulls, start } = col
  const baseRow = start + offset
  for (let i = 0; i < len; i++) {
    if (nulls !== null && nulls[offset + i] === 1) {
      validity.setItemValid(i, false)
    } else {
      const s = offsets[baseRow + i] ?? 0
      const e = offsets[baseRow + i + 1] ?? s
      duckdb.vector_assign_string_element_len(rawVec, itemOffset + i, bytes.subarray(s, e))
    }
  }
  validity.flush(rawVec)
}

function stageUtf8NoNulls(bytes: Uint8Array, offsets: Uint32Array, baseRow: number, len: number) {
  let inlineCount = 0
  let longCount = 0
  for (let i = 0; i < len; i++) {
    const s = offsets[baseRow + i] ?? 0
    const e = offsets[baseRow + i + 1] ?? s
    const byteLen = e - s
    if (byteLen <= INLINE_LIMIT) {
      writeInlineBytes(i, bytes, s, byteLen)
      inlineCount++
    } else {
      LONG_INDICES[longCount++] = i
    }
  }
  return { inlineCount, longCount }
}

function stageUtf8WithNulls(
  bytes: Uint8Array,
  offsets: Uint32Array,
  nulls: Uint8Array,
  validity: RawValidity,
  baseRow: number,
  offset: number,
  len: number,
) {
  let inlineCount = 0
  let longCount = 0
  for (let i = 0; i < len; i++) {
    if (nulls[offset + i] === 1) {
      validity.setItemValid(i, false)
      continue
    }
    const s = offsets[baseRow + i] ?? 0
    const e = offsets[baseRow + i + 1] ?? s
    const byteLen = e - s
    if (byteLen <= INLINE_LIMIT) {
      writeInlineBytes(i, bytes, s, byteLen)
      inlineCount++
    } else {
      LONG_INDICES[longCount++] = i
    }
  }
  return { inlineCount, longCount }
}

export function fillUtf8Vector(vector: DuckDBVector, col: Utf8ColumnSource, offset: number, len: number) {
  const vec = asRawVarCharVector(vector)
  if (!LITTLE_ENDIAN) {
    fillUtf8Fallback(vec, col, offset, len)
    return
  }
  const { vector: rawVec, itemOffset, validity } = vec
  const { bytes, offsets, nulls, start } = col
  const baseRow = start + offset
  STAGING_BYTES.fill(0, 0, len * STRING_T_BYTES)
  const { inlineCount, longCount } =
    nulls === null
      ? stageUtf8NoNulls(bytes, offsets, baseRow, len)
      : stageUtf8WithNulls(bytes, offsets, nulls, validity, baseRow, offset, len)
  flushInlineStaging(rawVec, itemOffset, len, inlineCount)
  for (let j = 0; j < longCount; j++) {
    const i = LONG_INDICES[j] ?? 0
    const s = offsets[baseRow + i] ?? 0
    const e = offsets[baseRow + i + 1] ?? s
    duckdb.vector_assign_string_element_len(rawVec, itemOffset + i, bytes.subarray(s, e))
  }
  validity.flush(rawVec)
}

function fillTextFallback(
  vec: RawVarCharVector,
  data: readonly (string | null)[],
  offset: number,
  len: number,
) {
  const { vector: rawVec, itemOffset, validity } = vec
  for (let i = 0; i < len; i++) {
    const value = data[offset + i]
    if (value === null || value === undefined) validity.setItemValid(i, false)
    else duckdb.vector_assign_string_element(rawVec, itemOffset + i, value)
  }
  validity.flush(rawVec)
}

function stageTextSlice(
  data: readonly (string | null)[],
  validity: RawValidity,
  offset: number,
  len: number,
) {
  let inlineCount = 0
  let longCount = 0
  for (let i = 0; i < len; i++) {
    const value = data[offset + i]
    if (value === null || value === undefined) {
      validity.setItemValid(i, false)
    } else if (writeInlineAscii(i, value)) {
      inlineCount++
    } else {
      LONG_INDICES[longCount++] = i
    }
  }
  return { inlineCount, longCount }
}

export function fillTextVector(
  vector: DuckDBVector,
  data: readonly (string | null)[],
  offset: number,
  len: number,
) {
  const vec = asRawVarCharVector(vector)
  if (!LITTLE_ENDIAN) {
    fillTextFallback(vec, data, offset, len)
    return
  }
  const { vector: rawVec, itemOffset, validity } = vec
  STAGING_BYTES.fill(0, 0, len * STRING_T_BYTES)
  const { inlineCount, longCount } = stageTextSlice(data, validity, offset, len)
  flushInlineStaging(rawVec, itemOffset, len, inlineCount)
  for (let j = 0; j < longCount; j++) {
    const i = LONG_INDICES[j] ?? 0
    const value = data[offset + i]
    if (typeof value === 'string') duckdb.vector_assign_string_element(rawVec, itemOffset + i, value)
  }
  validity.flush(rawVec)
}

function fillRowTextFallback(
  vec: RawVarCharVector,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const { vector: rawVec, itemOffset, validity } = vec
  for (let i = 0; i < len; i++) {
    const val = rows[offset + i]?.[name]
    if (val === null || val === undefined) validity.setItemValid(i, false)
    else duckdb.vector_assign_string_element(rawVec, itemOffset + i, val as string)
  }
  validity.flush(rawVec)
}

function stageRowTextSlice(
  rows: readonly TypedRecord[],
  name: string,
  validity: RawValidity,
  offset: number,
  len: number,
) {
  let inlineCount = 0
  let longCount = 0
  for (let i = 0; i < len; i++) {
    const val = rows[offset + i]?.[name]
    if (val === null || val === undefined) {
      validity.setItemValid(i, false)
    } else if (writeInlineAscii(i, val as string)) {
      inlineCount++
    } else {
      LONG_INDICES[longCount++] = i
    }
  }
  return { inlineCount, longCount }
}

export function fillRowTextVector(
  vector: DuckDBVector,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const vec = asRawVarCharVector(vector)
  if (!LITTLE_ENDIAN) {
    fillRowTextFallback(vec, rows, name, offset, len)
    return
  }
  const { vector: rawVec, itemOffset, validity } = vec
  STAGING_BYTES.fill(0, 0, len * STRING_T_BYTES)
  const { inlineCount, longCount } = stageRowTextSlice(rows, name, validity, offset, len)
  flushInlineStaging(rawVec, itemOffset, len, inlineCount)
  for (let j = 0; j < longCount; j++) {
    const i = LONG_INDICES[j] ?? 0
    const val = rows[offset + i]?.[name]
    if (typeof val === 'string') duckdb.vector_assign_string_element(rawVec, itemOffset + i, val)
  }
  validity.flush(rawVec)
}
