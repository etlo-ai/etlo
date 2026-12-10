import type { ColumnBatch, ColumnData, CompiledColumnBatchTyper, TypingState } from './column-batch.ts'
import { nullKeyError } from './typing.ts'

export function noteKeyFail(state: TypingState, row: number, error: Error) {
  if (state.keyFail === null || row < state.keyFail.row) state.keyFail = { row, error }
}

function isCellNull(col: ColumnData, row: number): boolean {
  switch (col.kind) {
    case 'bigint':
    case 'double':
    case 'int32':
    case 'boolean':
    case 'utf8':
      return col.nulls !== null && col.nulls[row] === 1
    case 'decimal':
    case 'uuid':
    case 'blob':
    case 'text':
      return col.data[row] === null
  }
}

function columnHasNoNulls(col: ColumnData): boolean {
  switch (col.kind) {
    case 'bigint':
    case 'double':
    case 'int32':
    case 'boolean':
    case 'utf8':
      return col.nulls === null
    case 'decimal':
    case 'uuid':
    case 'blob':
    case 'text':
      return false
  }
}

function rowHasAllNullKeys(
  columns: readonly ColumnData[],
  keyIndices: readonly number[],
  row: number,
): boolean {
  for (const keyIndex of keyIndices) {
    const col = columns[keyIndex]
    if (col !== undefined && !isCellNull(col, row)) return false
  }
  return true
}

function firstAllNullKeyRow(
  columns: readonly ColumnData[],
  keyIndices: readonly number[],
  len: number,
): number {
  const firstKey = keyIndices[0]
  const firstCol = firstKey !== undefined ? columns[firstKey] : undefined
  if (!firstCol || columnHasNoNulls(firstCol)) return -1
  if (keyIndices.length === 1) {
    for (let i = 0; i < len; i++) {
      if (isCellNull(firstCol, i)) return i
    }
    return -1
  }
  for (let i = 0; i < len; i++) {
    if (rowHasAllNullKeys(columns, keyIndices, i)) return i
  }
  return -1
}

export function checkNullKeys(
  columns: readonly ColumnData[],
  compiled: CompiledColumnBatchTyper,
  len: number,
  state: TypingState,
) {
  const { keyIndices, keys } = compiled
  if (keys.length === 0) return
  if (keyIndices.length === 0) {
    if (len > 0) noteKeyFail(state, 0, nullKeyError(keys))
    return
  }
  const failRow = firstAllNullKeyRow(columns, keyIndices, len)
  if (failRow >= 0) noteKeyFail(state, failRow, nullKeyError(keys))
}

function cellByteSize(col: ColumnData, row: number) {
  if (col.kind === 'text' || col.kind === 'blob') {
    const value = col.data[row]
    return value === null || value === undefined ? 8 : value.length
  }
  if (col.kind === 'utf8') {
    if (col.nulls !== null && col.nulls[row] === 1) return 8
    const idx = col.start + row
    return (col.offsets[idx + 1] ?? 0) - (col.offsets[idx] ?? 0)
  }
  return 8
}

function rowByteSize(columns: readonly ColumnData[], errors: ReadonlyMap<number, string>, row: number) {
  let size = 16
  for (const col of columns) size += 8 + cellByteSize(col, row)
  const encoded = errors.get(row)
  return encoded === undefined ? size : size + encoded.length
}

export function findByteCutoff(
  columns: readonly ColumnData[],
  errors: ReadonlyMap<number, string>,
  len: number,
  byteBudget: number,
) {
  let acc = 0
  for (let i = 0; i < len; i++) {
    acc += rowByteSize(columns, errors, i)
    if (acc >= byteBudget) return { consumed: i + 1, bytes: acc }
  }
  return { consumed: len, bytes: acc }
}

const sliceNullMask = (nulls: Uint8Array | null, from: number, to: number) =>
  nulls === null ? null : nulls.subarray(from, to)

function sliceColumnData(col: ColumnData, from: number, to: number): ColumnData {
  switch (col.kind) {
    case 'bigint':
      return { kind: 'bigint', data: col.data.subarray(from, to), nulls: sliceNullMask(col.nulls, from, to) }
    case 'double':
      return { kind: 'double', data: col.data.subarray(from, to), nulls: sliceNullMask(col.nulls, from, to) }
    case 'int32':
      return { kind: 'int32', data: col.data.subarray(from, to), nulls: sliceNullMask(col.nulls, from, to) }
    case 'boolean':
      return { kind: 'boolean', data: col.data.subarray(from, to), nulls: sliceNullMask(col.nulls, from, to) }
    case 'decimal':
      return { kind: 'decimal', precision: col.precision, data: col.data.slice(from, to) }
    case 'uuid':
      return { kind: 'uuid', data: col.data.slice(from, to) }
    case 'blob':
      return { kind: 'blob', data: col.data.slice(from, to) }
    case 'text':
      return { kind: 'text', data: col.data.slice(from, to) }
    case 'utf8':
      return {
        kind: 'utf8',
        bytes: col.bytes,
        offsets: col.offsets,
        nulls: sliceNullMask(col.nulls, from, to),
        start: col.start + from,
      }
  }
}

export function sliceColumnBatch(batch: ColumnBatch, from: number, to: number): ColumnBatch {
  const columns = batch.columns.map((col) => sliceColumnData(col, from, to))
  const errors = new Map<number, string>()
  for (const [idx, text] of batch.errors) {
    if (idx >= from && idx < to) errors.set(idx - from, text)
  }
  let tombstones: number[] | null = null
  if (batch.tombstones !== null) {
    for (const idx of batch.tombstones) {
      if (idx >= from && idx < to) (tombstones ??= []).push(idx - from)
    }
  }
  return { rowCount: to - from, columns, errors, tombstones }
}
