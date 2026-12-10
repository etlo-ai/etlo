import {
  errorMessage,
  isDecimalType,
  wireCellValue,
  type ColumnType,
  type DecimalType,
  type WireColumn,
} from '@etlo/connector-sdk'
import {
  allocated,
  isMissing,
  markNull,
  recordColumnFailure,
  type ColumnResult,
  type PreparedColumn,
  type TypingState,
} from './column-batch.ts'
import { typedAs } from './typing.ts'

interface WireRetypeContext {
  readonly col: PreparedColumn
  readonly wireCol: WireColumn
  readonly start: number
  readonly len: number
  readonly state: TypingState
}

function retypeDecimal({ col, wireCol, start, len, state }: WireRetypeContext): ColumnResult {
  const role = col.key ? 'key' : 'value'
  const out = allocated<bigint | null>(len)
  for (let i = 0; i < len; i++) {
    const raw = wireCellValue(wireCol, start + i)
    if (isMissing(raw)) {
      out[i] = null
      continue
    }
    try {
      out[i] = typedAs(raw, col.type, role) as bigint
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      out[i] = null
    }
  }
  if (!col.shape) throw new Error(`Missing decimal shape for ${col.name}`)
  return { column: { kind: 'decimal', precision: col.shape.precision, data: out }, bytes: len * 16 }
}

function retypeBigInt({ col, wireCol, start, len, state }: WireRetypeContext): ColumnResult {
  const role = col.key ? 'key' : 'value'
  const data = new BigInt64Array(len)
  let nulls: Uint8Array | null = null
  for (let i = 0; i < len; i++) {
    const raw = wireCellValue(wireCol, start + i)
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
      continue
    }
    try {
      const val = typedAs(raw, col.type, role)
      data[i] = typeof val === 'bigint' ? val : BigInt(val as number)
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      nulls = markNull(nulls, len, i)
    }
  }
  return { column: { kind: 'bigint', data, nulls }, bytes: len * 16 }
}

function retypeDouble({ col, wireCol, start, len, state }: WireRetypeContext): ColumnResult {
  const role = col.key ? 'key' : 'value'
  const data = new Float64Array(len)
  let nulls: Uint8Array | null = null
  for (let i = 0; i < len; i++) {
    const raw = wireCellValue(wireCol, start + i)
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
      continue
    }
    try {
      data[i] = typedAs(raw, 'DOUBLE', role) as number
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      nulls = markNull(nulls, len, i)
    }
  }
  return { column: { kind: 'double', data, nulls }, bytes: len * 16 }
}

function retypeDate({ col, wireCol, start, len, state }: WireRetypeContext): ColumnResult {
  const role = col.key ? 'key' : 'value'
  const data = new Int32Array(len)
  let nulls: Uint8Array | null = null
  for (let i = 0; i < len; i++) {
    const raw = wireCellValue(wireCol, start + i)
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
      continue
    }
    try {
      data[i] = typedAs(raw, 'DATE', role) as number
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      nulls = markNull(nulls, len, i)
    }
  }
  return { column: { kind: 'int32', data, nulls }, bytes: len * 16 }
}

function retypeBoolean({ col, wireCol, start, len, state }: WireRetypeContext): ColumnResult {
  const role = col.key ? 'key' : 'value'
  const data = new Uint8Array(len)
  let nulls: Uint8Array | null = null
  for (let i = 0; i < len; i++) {
    const raw = wireCellValue(wireCol, start + i)
    if (isMissing(raw)) {
      nulls = markNull(nulls, len, i)
      continue
    }
    try {
      data[i] = (typedAs(raw, 'BOOLEAN', role) as boolean) ? 1 : 0
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      nulls = markNull(nulls, len, i)
    }
  }
  return { column: { kind: 'boolean', data, nulls }, bytes: len * 16 }
}

function retypeUuid({ col, wireCol, start, len, state }: WireRetypeContext): ColumnResult {
  const role = col.key ? 'key' : 'value'
  const data = allocated<bigint | null>(len)
  for (let i = 0; i < len; i++) {
    const raw = wireCellValue(wireCol, start + i)
    if (isMissing(raw)) {
      data[i] = null
      continue
    }
    try {
      data[i] = typedAs(raw, 'UUID', role) as bigint
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      data[i] = null
    }
  }
  return { column: { kind: 'uuid', data }, bytes: len * 16 }
}

function retypeBlob({ col, wireCol, start, len, state }: WireRetypeContext): ColumnResult {
  const role = col.key ? 'key' : 'value'
  const data = allocated<Uint8Array | null>(len)
  let bytes = len * 8
  for (let i = 0; i < len; i++) {
    const raw = wireCellValue(wireCol, start + i)
    if (isMissing(raw)) {
      data[i] = null
      bytes += 8
      continue
    }
    try {
      const val = typedAs(raw, 'BLOB', role) as Uint8Array
      data[i] = val
      bytes += val.byteLength
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      data[i] = null
      bytes += 8
    }
  }
  return { column: { kind: 'blob', data }, bytes }
}

function retypeText({ col, wireCol, start, len, state }: WireRetypeContext): ColumnResult {
  const role = col.key ? 'key' : 'value'
  const data = allocated<string | null>(len)
  let bytes = len * 8
  for (let i = 0; i < len; i++) {
    const raw = wireCellValue(wireCol, start + i)
    if (raw === null || raw === undefined || (col.type === 'JSON' && raw === '')) {
      data[i] = null
      bytes += 8
      continue
    }
    try {
      const val = typedAs(raw, col.type, role) as string | null
      data[i] = val
      bytes += val === null ? 8 : val.length
    } catch (error) {
      recordColumnFailure(state, col, i, raw, errorMessage(error))
      data[i] = null
      bytes += 8
    }
  }
  return { column: { kind: 'text', data }, bytes }
}

export function convertRetypedColumn(ctx: WireRetypeContext): ColumnResult {
  if (isDecimalType(ctx.col.type)) return retypeDecimal(ctx)
  const type: Exclude<ColumnType, DecimalType> = ctx.col.type
  switch (type) {
    case 'BIGINT':
    case 'TIMESTAMP':
    case 'TIME':
      return retypeBigInt(ctx)
    case 'DOUBLE':
      return retypeDouble(ctx)
    case 'DATE':
      return retypeDate(ctx)
    case 'BOOLEAN':
      return retypeBoolean(ctx)
    case 'UUID':
      return retypeUuid(ctx)
    case 'BLOB':
      return retypeBlob(ctx)
    case 'VARCHAR':
    case 'JSON':
      return retypeText(ctx)
  }
}
