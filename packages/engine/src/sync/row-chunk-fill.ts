import { blobValue, type DuckDBBlobValue, type DuckDBDataChunk, type DuckDBVector } from '@duckdb/node-api'
import { decimalShape, isDecimalType, type ColumnType, type DecimalType } from '@etlo/connector-sdk'
import { DELETED_COLUMN, ERRORS_COLUMN, type TypedRecord } from './destination.ts'
import {
  asDataViewVector,
  asStringCacheVector,
  asTypedArrayVector,
  fillRowTextVector,
  setAllNull,
  writeDecimalValue,
  writeUuid128,
} from './vector-fill.ts'

export interface PreparedRowColumn {
  readonly name: string
  readonly type: ColumnType
  readonly precision: number
}

export function prepareRowColumns(columns: readonly (readonly [string, ColumnType])[]): PreparedRowColumn[] {
  return columns.map(([name, type]) => ({
    name,
    type,
    precision: isDecimalType(type) ? (decimalShape(type)?.precision ?? 0) : 0,
  }))
}

function fillRowBigInt(
  vector: DuckDBVector,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const vec = asTypedArrayVector<BigInt64Array>(vector)
  const { items, validity } = vec
  for (let i = 0; i < len; i++) {
    const val = rows[offset + i]?.[name]
    if (val === null || val === undefined) validity.setItemValid(i, false)
    else items[i] = typeof val === 'bigint' ? val : BigInt(val as number)
  }
  vec.flush()
}

function fillRowDouble(
  vector: DuckDBVector,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const vec = asTypedArrayVector<Float64Array>(vector)
  const { items, validity } = vec
  for (let i = 0; i < len; i++) {
    const val = rows[offset + i]?.[name]
    if (val === null || val === undefined) validity.setItemValid(i, false)
    else items[i] = val as number
  }
  vec.flush()
}

const rowField = (rows: readonly TypedRecord[], index: number, name: string) => rows[index]?.[name]

function fillRowBoolean(
  vector: DuckDBVector,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const vec = asDataViewVector(vector)
  if (vec.dataView.byteLength === len) {
    const bytes = new Uint8Array(vec.dataView.buffer, vec.dataView.byteOffset, len)
    const { validity } = vec
    for (let i = 0; i < len; i++) {
      const val = rowField(rows, offset + i, name)
      if (val === null || val === undefined) validity.setItemValid(i, false)
      else bytes[i] = val ? 1 : 0
    }
  } else {
    for (let i = 0; i < len; i++) {
      const val = rowField(rows, offset + i, name)
      vec.setItem(i, val === null || val === undefined ? null : Boolean(val))
    }
  }
  vec.flush()
}

function fillRowMicros(
  vector: DuckDBVector,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const vec = asTypedArrayVector<BigInt64Array>(vector)
  const { items, validity } = vec
  for (let i = 0; i < len; i++) {
    const val = rows[offset + i]?.[name]
    if (val === null || val === undefined) validity.setItemValid(i, false)
    else items[i] = val as bigint
  }
  vec.flush()
}

function fillRowDate(
  vector: DuckDBVector,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const vec = asTypedArrayVector<Int32Array>(vector)
  const { items, validity } = vec
  for (let i = 0; i < len; i++) {
    const val = rows[offset + i]?.[name]
    if (val === null || val === undefined) validity.setItemValid(i, false)
    else items[i] = val as number
  }
  vec.flush()
}

function fillRowDecimal(
  vector: DuckDBVector,
  precision: number,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const vec = asDataViewVector(vector)
  const dv = vec.dataView
  const { validity } = vec
  for (let i = 0; i < len; i++) {
    const val = rows[offset + i]?.[name]
    if (val === null || val === undefined) validity.setItemValid(i, false)
    else writeDecimalValue(dv, i, precision, val as bigint)
  }
  vec.flush()
}

function fillRowUuid(
  vector: DuckDBVector,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const vec = asDataViewVector(vector)
  const dv = vec.dataView
  const { validity } = vec
  for (let i = 0; i < len; i++) {
    const val = rows[offset + i]?.[name]
    if (val === null || val === undefined) validity.setItemValid(i, false)
    else writeUuid128(dv, i * 16, val as bigint)
  }
  vec.flush()
}

function fillRowBlob(
  vector: DuckDBVector,
  rows: readonly TypedRecord[],
  name: string,
  offset: number,
  len: number,
) {
  const vec = asStringCacheVector<DuckDBBlobValue>(vector)
  const { itemCache, itemCacheDirty, validity } = vec
  for (let i = 0; i < len; i++) {
    const val = rows[offset + i]?.[name]
    if (val === null || val === undefined) {
      validity.setItemValid(i, false)
    } else {
      itemCache[i] = blobValue(val as Uint8Array)
      itemCacheDirty[i] = true
    }
  }
  vec.flush()
}

export function fillRowColumn(
  vector: DuckDBVector,
  col: PreparedRowColumn,
  rows: readonly TypedRecord[],
  offset: number,
  len: number,
) {
  if (isDecimalType(col.type)) {
    fillRowDecimal(vector, col.precision, rows, col.name, offset, len)
    return
  }
  const type: Exclude<ColumnType, DecimalType> = col.type
  switch (type) {
    case 'BIGINT':
      fillRowBigInt(vector, rows, col.name, offset, len)
      return
    case 'DOUBLE':
      fillRowDouble(vector, rows, col.name, offset, len)
      return
    case 'BOOLEAN':
      fillRowBoolean(vector, rows, col.name, offset, len)
      return
    case 'TIMESTAMP':
    case 'TIME':
      fillRowMicros(vector, rows, col.name, offset, len)
      return
    case 'DATE':
      fillRowDate(vector, rows, col.name, offset, len)
      return
    case 'UUID':
      fillRowUuid(vector, rows, col.name, offset, len)
      return
    case 'BLOB':
      fillRowBlob(vector, rows, col.name, offset, len)
      return
    case 'VARCHAR':
    case 'JSON':
      fillRowTextVector(vector, rows, col.name, offset, len)
      return
  }
}

export interface RowBookkeepingFill {
  readonly chunk: DuckDBDataChunk
  readonly colCount: number
  readonly isOwn: boolean
  readonly rows: readonly TypedRecord[]
  readonly offset: number
  readonly len: number
  readonly seqOf: (i: number) => number
}

function fillRowDeleted(vector: DuckDBVector, rows: readonly TypedRecord[], offset: number, len: number) {
  const vec = asDataViewVector(vector)
  setAllNull(vec.validity, len)
  const direct = vec.dataView.byteLength === len
  const bytes = direct ? new Uint8Array(vec.dataView.buffer, vec.dataView.byteOffset, len) : null
  for (let i = 0; i < len; i++) {
    if (rows[offset + i]?.[DELETED_COLUMN] !== true) continue
    if (bytes !== null) {
      bytes[i] = 1
      vec.validity.setItemValid(i, true)
    } else {
      vec.setItem(i, true)
    }
  }
  vec.flush()
}

export function fillRowBookkeeping({ chunk, colCount, isOwn, rows, offset, len, seqOf }: RowBookkeepingFill) {
  const errVec = asStringCacheVector<string>(chunk.getColumnVector(colCount))
  setAllNull(errVec.validity, len)
  for (let i = 0; i < len; i++) {
    const errors = rows[offset + i]?.[ERRORS_COLUMN]
    if (errors !== null && errors !== undefined) errVec.setItem(i, errors as string)
  }
  errVec.flush()

  const syncedVec = asTypedArrayVector<BigInt64Array>(chunk.getColumnVector(colCount + 1))
  setAllNull(syncedVec.validity, len)
  syncedVec.flush()

  let nextCol = colCount + 2
  if (isOwn) {
    fillRowDeleted(chunk.getColumnVector(nextCol++), rows, offset, len)
  }

  const seqVec = asTypedArrayVector<BigInt64Array>(chunk.getColumnVector(nextCol))
  const seqItems = seqVec.items
  for (let i = 0; i < len; i++) seqItems[i] = BigInt(seqOf(offset + i))
  seqVec.flush()
}
