import {
  dateValue,
  decimalValue,
  timestampValue,
  timeValue,
  uuidValue,
  type DuckDBAppender,
} from '@duckdb/node-api'
import {
  decimalShape,
  isDecimalType,
  type ColumnType,
  type DecimalShape,
  type DecimalType,
} from '@etlo/connector-sdk'
import { ident } from '../db/sql.ts'

// DuckDB: a DOUBLE's infinities and NaN cast to varchar as inf, -inf and nan.
const DOUBLE_WORDS: Record<string, number> = { inf: Infinity, '-inf': -Infinity, nan: NaN }

type FixedType = Exclude<ColumnType, DecimalType>

const COLUMN_TYPES: Record<FixedType, true> = {
  UUID: true,
  BLOB: true,
  TIME: true,
  VARCHAR: true,
  JSON: true,
  BIGINT: true,
  DOUBLE: true,
  BOOLEAN: true,
  TIMESTAMP: true,
  DATE: true,
}

export const isColumnType = (type: string): type is ColumnType =>
  Object.hasOwn(COLUMN_TYPES, type) || decimalShape(type) !== undefined

type AppendValue = (appender: DuckDBAppender, value: unknown) => void

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

const sharedTimestamp = timestampValue(0n) as Mutable<ReturnType<typeof timestampValue>>
const sharedDate = dateValue(0) as Mutable<ReturnType<typeof dateValue>>
const sharedTime = timeValue(0n) as Mutable<ReturnType<typeof timeValue>>

const appenders: Record<FixedType, AppendValue> = {
  UUID: (a, v) => a.appendUUID(uuidValue(v as bigint)),
  BLOB: (a, v) => a.appendBlob(v as Uint8Array),
  TIME: (a, v) => {
    sharedTime.micros = v as bigint
    a.appendTime(sharedTime)
  },
  VARCHAR: (a, v) => a.appendVarchar(v as string),
  JSON: (a, v) => a.appendVarchar(v as string),
  BIGINT: (a, v) => {
    if (typeof v === 'number' && (v | 0) === v) a.appendInteger(v)
    else a.appendBigInt(typeof v === 'bigint' ? v : BigInt(v as number))
  },
  DOUBLE: (a, v) => a.appendDouble(v as number),
  BOOLEAN: (a, v) => a.appendBoolean(v as boolean),
  // DuckDB: appendValue builds a value per call, where appendTimestamp and appendDate bind directly.
  TIMESTAMP: (a, v) => {
    sharedTimestamp.micros = v as bigint
    a.appendTimestamp(sharedTimestamp)
  },
  DATE: (a, v) => {
    sharedDate.days = v as number
    a.appendDate(sharedDate)
  },
}

const decimalShapes = new Map<DecimalType, DecimalShape>()

function shapeOf(type: DecimalType) {
  let shape = decimalShapes.get(type)
  if (shape === undefined) {
    shape = decimalShape(type)
    if (!shape) throw new Error(`Invalid decimal type ${type}`)
    decimalShapes.set(type, shape)
  }
  return shape
}

export function appendStored(appender: DuckDBAppender, type: ColumnType, value: unknown) {
  if (value === null || value === undefined) {
    appender.appendNull()
  } else if (isDecimalType(type)) {
    const { precision, scale } = shapeOf(type)
    appender.appendDecimal(decimalValue(value as bigint, precision, scale))
  } else {
    appenders[type](appender, value)
  }
}

const UTC_TIMESTAMP_FORMAT = '%Y-%m-%dT%H:%M:%S.%fZ'

export function storedText(name: string, type: ColumnType) {
  const column = ident(name)
  if (type === 'TIMESTAMP') return `strftime(${column}, '${UTC_TIMESTAMP_FORMAT}')`
  return type === 'BLOB' ? `'\\x' || lower(hex(${column}))` : `${column}::varchar`
}

export function storedValue(text: string, type: ColumnType): unknown {
  if (isDecimalType(type)) return text
  switch (type) {
    case 'JSON':
      return JSON.parse(text)
    case 'BIGINT': {
      const n = BigInt(text)
      return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n
    }
    case 'DOUBLE':
      return DOUBLE_WORDS[text] ?? Number(text)
    case 'BOOLEAN':
      return text === 'true'
    case 'VARCHAR':
    case 'DATE':
    case 'TIMESTAMP':
    case 'UUID':
    case 'BLOB':
    case 'TIME':
      return text
  }
}
