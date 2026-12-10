import {
  decimalShape,
  errorMessage,
  isDecimalType,
  misfit,
  misfitsOf,
  scaledDecimal,
  timestampMicros,
  type ColumnType,
  type DecimalShape,
  type DecimalType,
  type Misfit,
} from '@etlo/connector-sdk'
import { DELETED_COLUMN, ERRORS_COLUMN } from './destination.ts'
import { bytesOf, timeMicros, uuidBits } from './exact-values.ts'
import { convertBigInt, epochDay, keyMisfitError, typedAs } from './typing.ts'
import { checkNullKeys, findByteCutoff, noteKeyFail, sliceColumnBatch } from './column-batch-ops.ts'

export { checkNullKeys, findByteCutoff, noteKeyFail, sliceColumnBatch }

export const CHUNK_ROWS = 2048

export type ColumnData =
  | { kind: 'bigint'; data: BigInt64Array; nulls: Uint8Array | null }
  | { kind: 'double'; data: Float64Array; nulls: Uint8Array | null }
  | { kind: 'int32'; data: Int32Array; nulls: Uint8Array | null }
  | { kind: 'boolean'; data: Uint8Array; nulls: Uint8Array | null }
  | { kind: 'decimal'; precision: number; data: (bigint | null)[] }
  | { kind: 'uuid'; data: (bigint | null)[] }
  | { kind: 'blob'; data: (Uint8Array | null)[] }
  | { kind: 'text'; data: (string | null)[] }
  | { kind: 'utf8'; bytes: Uint8Array; offsets: Uint32Array; nulls: Uint8Array | null; start: number }

export interface ColumnBatch {
  readonly rowCount: number
  readonly columns: readonly ColumnData[]
  readonly errors: ReadonlyMap<number, string>
  readonly tombstones: readonly number[] | null
}

export interface PreparedColumn {
  readonly name: string
  readonly field: string
  readonly type: ColumnType
  readonly key: boolean
  readonly shape: DecimalShape | null
}

export interface CompiledColumnBatchTyper {
  readonly columns: readonly PreparedColumn[]
  readonly keys: readonly string[]
  readonly keyIndices: readonly number[]
  readonly fieldToColumn: (field: string) => string | undefined
}

export interface TypedColumnSlice {
  readonly batch: ColumnBatch
  readonly bytes: number
  readonly consumed: number
}

export interface TypingState {
  readonly misfits: Map<number, Misfit[]>
  keyFail: { row: number; error: Error } | null
}

interface ColumnFill {
  readonly records: readonly Record<string, unknown>[]
  readonly start: number
  readonly len: number
  readonly state: TypingState
}

export interface ColumnResult {
  readonly column: ColumnData
  readonly bytes: number
}

export function allocated<T>(len: number): T[] {
  const array: T[] = []
  array.length = len
  return array
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function allPlainObjects(records: readonly Record<string, unknown>[], start: number, len: number) {
  for (let i = 0; i < len; i++) {
    if (!isPlainObject(records[start + i])) return false
  }
  return true
}

export function recordColumnFailure(
  state: TypingState,
  col: PreparedColumn,
  row: number,
  raw: unknown,
  reason: string,
) {
  const found = misfit(col.name, raw, `${col.type}: ${reason}`)
  if (col.key) {
    noteKeyFail(state, row, keyMisfitError(found, col.type, raw))
    return
  }
  const existing = state.misfits.get(row)
  if (existing === undefined) state.misfits.set(row, [found])
  else existing.push(found)
}

export function markNull(nulls: Uint8Array | null, len: number, index: number) {
  const mask = nulls ?? new Uint8Array(len)
  mask[index] = 1
  return mask
}

export const isMissing = (raw: unknown) => raw === null || raw === undefined || raw === ''

function collectArrivedErrors(fill: ColumnFill, compiled: CompiledColumnBatchTyper) {
  const { records, start, len, state } = fill
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]
    if (!raw || !Array.isArray(raw[ERRORS_COLUMN])) continue
    const arrived = misfitsOf(raw).map((each) => ({
      ...each,
      column: compiled.fieldToColumn(each.column) ?? each.column,
    }))
    if (arrived.length === 0) continue
    for (const keyIndex of compiled.keyIndices) {
      const col = compiled.columns[keyIndex]
      if (!col) continue
      const found = arrived.find((each) => each.column === col.name)
      if (found) noteKeyFail(state, i, keyMisfitError(found, col.type))
    }
    state.misfits.set(i, arrived)
  }
}

function typeBigIntColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = new BigInt64Array(len)
  let nulls: Uint8Array | null = null
  const { field } = col
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
    } else if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
      data[i] = BigInt(raw === 0 ? 0 : raw)
    } else {
      try {
        const converted = convertBigInt(raw)
        data[i] = typeof converted === 'bigint' ? converted : BigInt(converted)
      } catch (error) {
        recordColumnFailure(state, col, i, raw, errorMessage(error))
        nulls = markNull(nulls, len, i)
      }
    }
  }
  return { column: { kind: 'bigint', data, nulls }, bytes: len * 16 }
}

function typeDoubleColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = new Float64Array(len)
  let nulls: Uint8Array | null = null
  const { field } = col
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
    } else if (typeof raw === 'number') {
      data[i] = raw
    } else {
      try {
        data[i] = typedAs(raw, 'DOUBLE', 'value') as number
      } catch (error) {
        recordColumnFailure(state, col, i, raw, errorMessage(error))
        nulls = markNull(nulls, len, i)
      }
    }
  }
  return { column: { kind: 'double', data, nulls }, bytes: len * 16 }
}

function typeBooleanColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = new Uint8Array(len)
  let nulls: Uint8Array | null = null
  const { field } = col
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
    } else if (typeof raw === 'boolean') {
      data[i] = raw ? 1 : 0
    } else {
      try {
        data[i] = (typedAs(raw, 'BOOLEAN', 'value') as boolean) ? 1 : 0
      } catch (error) {
        recordColumnFailure(state, col, i, raw, errorMessage(error))
        nulls = markNull(nulls, len, i)
      }
    }
  }
  return { column: { kind: 'boolean', data, nulls }, bytes: len * 16 }
}

function typeTimestampColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = new BigInt64Array(len)
  let nulls: Uint8Array | null = null
  const { field } = col
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
    } else {
      const micros = timestampMicros(raw)
      if (micros === undefined) {
        recordColumnFailure(state, col, i, raw, 'not a timestamp')
        nulls = markNull(nulls, len, i)
      } else {
        data[i] = micros
      }
    }
  }
  return { column: { kind: 'bigint', data, nulls }, bytes: len * 16 }
}

function typeDateColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = new Int32Array(len)
  let nulls: Uint8Array | null = null
  const { field } = col
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
    } else {
      const micros = timestampMicros(raw)
      if (micros === undefined) {
        recordColumnFailure(state, col, i, raw, 'not a date')
        nulls = markNull(nulls, len, i)
      } else {
        data[i] = epochDay(micros)
      }
    }
  }
  return { column: { kind: 'int32', data, nulls }, bytes: len * 16 }
}

function typeTimeColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = new BigInt64Array(len)
  let nulls: Uint8Array | null = null
  const { field } = col
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
    } else {
      try {
        data[i] = timeMicros(raw)
      } catch (error) {
        recordColumnFailure(state, col, i, raw, errorMessage(error))
        nulls = markNull(nulls, len, i)
      }
    }
  }
  return { column: { kind: 'bigint', data, nulls }, bytes: len * 16 }
}

function typeDecimalColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const { shape } = col
  if (!shape) throw new Error(`Missing decimal shape for column ${col.name}`)
  const rounding = col.key ? 'refused' : 'half-away-from-zero'
  const data = allocated<bigint | null>(len)
  const { field } = col
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      data[i] = null
    } else {
      try {
        data[i] = scaledDecimal(raw, shape, rounding)
      } catch (error) {
        recordColumnFailure(state, col, i, raw, errorMessage(error))
        data[i] = null
      }
    }
  }
  return { column: { kind: 'decimal', precision: shape.precision, data }, bytes: len * 16 }
}

function typeUuidColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = allocated<bigint | null>(len)
  const { field } = col
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      data[i] = null
    } else {
      try {
        data[i] = uuidBits(raw)
      } catch (error) {
        recordColumnFailure(state, col, i, raw, errorMessage(error))
        data[i] = null
      }
    }
  }
  return { column: { kind: 'uuid', data }, bytes: len * 16 }
}

function typeBlobColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = allocated<Uint8Array | null>(len)
  const { field } = col
  let bytes = len * 8
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      data[i] = null
      bytes += 8
    } else {
      try {
        const value = bytesOf(raw)
        data[i] = value
        bytes += value.length
      } catch (error) {
        recordColumnFailure(state, col, i, raw, errorMessage(error))
        data[i] = null
        bytes += 8
      }
    }
  }
  return { column: { kind: 'blob', data }, bytes }
}

function typeVarcharColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = allocated<string | null>(len)
  const { field } = col
  let bytes = len * 8
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (raw === null || raw === undefined) {
      data[i] = null
      bytes += 8
    } else if (typeof raw === 'string') {
      data[i] = raw
      bytes += raw.length
    } else {
      try {
        const text = typedAs(raw, 'VARCHAR', 'value') as string
        data[i] = text
        bytes += text.length
      } catch (error) {
        recordColumnFailure(state, col, i, raw, errorMessage(error))
        data[i] = null
        bytes += 8
      }
    }
  }
  return { column: { kind: 'text', data }, bytes }
}

function typeJsonColumn(col: PreparedColumn, { records, start, len, state }: ColumnFill): ColumnResult {
  const data = allocated<string | null>(len)
  const { field } = col
  let bytes = len * 8
  for (let i = 0; i < len; i++) {
    const raw = records[start + i]?.[field]
    if (isMissing(raw)) {
      data[i] = null
      bytes += 8
    } else {
      try {
        const text = typedAs(raw, 'JSON', 'value') as string | null
        data[i] = text
        bytes += text === null ? 8 : text.length
      } catch (error) {
        recordColumnFailure(state, col, i, raw, errorMessage(error))
        data[i] = null
        bytes += 8
      }
    }
  }
  return { column: { kind: 'text', data }, bytes }
}

function typeColumn(col: PreparedColumn, fill: ColumnFill): ColumnResult {
  if (isDecimalType(col.type)) return typeDecimalColumn(col, fill)
  const type: Exclude<ColumnType, DecimalType> = col.type
  switch (type) {
    case 'BIGINT':
      return typeBigIntColumn(col, fill)
    case 'DOUBLE':
      return typeDoubleColumn(col, fill)
    case 'BOOLEAN':
      return typeBooleanColumn(col, fill)
    case 'TIMESTAMP':
      return typeTimestampColumn(col, fill)
    case 'DATE':
      return typeDateColumn(col, fill)
    case 'TIME':
      return typeTimeColumn(col, fill)
    case 'UUID':
      return typeUuidColumn(col, fill)
    case 'BLOB':
      return typeBlobColumn(col, fill)
    case 'VARCHAR':
      return typeVarcharColumn(col, fill)
    case 'JSON':
      return typeJsonColumn(col, fill)
  }
}

function collectTombstones(records: readonly Record<string, unknown>[], start: number, len: number) {
  let tombstones: number[] | null = null
  for (let i = 0; i < len; i++) {
    if (records[start + i]?.[DELETED_COLUMN] === true) (tombstones ??= []).push(i)
  }
  return tombstones
}

export function compileColumnBatchTyper(
  columns: readonly [string, ColumnType][],
  keys: readonly string[],
  directFields: ReadonlyMap<string, string>,
  fieldToColumn: (field: string) => string | undefined,
): CompiledColumnBatchTyper {
  const keySet = new Set(keys)
  const keyIndices: number[] = []
  const prepared: PreparedColumn[] = columns.map(([name, type], index) => {
    const key = keySet.has(name)
    if (key) keyIndices.push(index)
    return {
      name,
      field: directFields.get(name) ?? name,
      type,
      key,
      shape: isDecimalType(type) ? (decimalShape(type) ?? null) : null,
    }
  })
  return { columns: prepared, keys, keyIndices, fieldToColumn }
}

export function typeColumnBatch(
  compiled: CompiledColumnBatchTyper,
  records: readonly Record<string, unknown>[],
  start: number,
  len: number,
  byteBudget: number,
): TypedColumnSlice | null {
  if (!allPlainObjects(records, start, len)) return null
  const state: TypingState = { misfits: new Map(), keyFail: null }
  const fill: ColumnFill = { records, start, len, state }
  collectArrivedErrors(fill, compiled)
  const columns = allocated<ColumnData>(compiled.columns.length)
  let bytes = len * 16
  for (const [c, prepared] of compiled.columns.entries()) {
    const result = typeColumn(prepared, fill)
    columns[c] = result.column
    bytes += result.bytes
  }
  checkNullKeys(columns, compiled, len, state)
  const errors = new Map<number, string>()
  for (const [row, list] of state.misfits) {
    const encoded = JSON.stringify(list)
    errors.set(row, encoded)
    bytes += encoded.length
  }
  let consumed = len
  if (bytes >= byteBudget && len > 1) {
    const cut = findByteCutoff(columns, errors, len, byteBudget)
    consumed = cut.consumed
    bytes = cut.bytes
  }
  if (state.keyFail !== null && state.keyFail.row < consumed) throw state.keyFail.error
  const tombstones = collectTombstones(records, start, consumed)
  const full: ColumnBatch = { rowCount: len, columns, errors, tombstones }
  return { batch: consumed < len ? sliceColumnBatch(full, 0, consumed) : full, bytes, consumed }
}
