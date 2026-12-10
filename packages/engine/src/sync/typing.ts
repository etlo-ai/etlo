import {
  canonicalJson,
  decimalNumber,
  decimalShape,
  errorMessage,
  INTEGER_TEXT,
  isDecimalType,
  isRawJson,
  misfit,
  misfitsOf,
  rawJsonText,
  roundHalfAway,
  scaledDecimal,
  timestampMicros,
  type ColumnType,
  type DecimalRounding,
  type DecimalType,
  type Misfit,
} from '@etlo/connector-sdk'
import { ERRORS_COLUMN, type TypedRecord } from './destination.ts'
import { bytesText } from '../shared/bytes-text.ts'
import { bytesOf, timeMicros, uuidBits } from './exact-values.ts'

const BIGINT_MIN = -(2n ** 63n)
const BIGINT_MAX = 2n ** 63n - 1n
const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER)
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER)
const DAY_MICROS = 86_400_000_000n

export function epochDay(micros: bigint) {
  const days = micros / DAY_MICROS
  return Number(micros % DAY_MICROS < 0n ? days - 1n : days)
}

function exactDouble(integer: bigint) {
  const number = Number(integer)
  if (Number.isFinite(number) && BigInt(number) === integer) return number
  throw new Error('rounds an integer past 2^53; declare the field integer')
}

function decimal(value: unknown, type: DecimalType, rounding: DecimalRounding = 'half-away-from-zero') {
  const shape = decimalShape(type)
  if (shape === undefined) throw new Error('not a DECIMAL(precision,scale) of 1 to 38 digits')
  return scaledDecimal(value, shape, rounding)
}

function isDecimal(type: ColumnType): type is DecimalType {
  return type.length > 7 && type.charCodeAt(0) === 68 && isDecimalType(type)
}

function toBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value
  if (typeof value === 'string' && INTEGER_TEXT.test(value)) return BigInt(value.trim())
  const number = decimalNumber(value)
  if (number === undefined || !Number.isFinite(number)) throw new Error('not a number')
  return BigInt(roundHalfAway(number))
}

function boundedBigInt(n: bigint): number | bigint {
  if (n < BIGINT_MIN || n > BIGINT_MAX) throw new Error('out of range for BIGINT')
  return n >= SAFE_MIN && n <= SAFE_MAX ? Number(n) : n
}

function numberToBigInt(value: number): number | bigint {
  if (Number.isSafeInteger(value)) return value === 0 ? 0 : value
  if (!Number.isFinite(value)) throw new Error('not a number')
  const rounded = roundHalfAway(value)
  if (Number.isSafeInteger(rounded)) return rounded === 0 ? 0 : rounded
  return boundedBigInt(BigInt(rounded))
}

export function convertBigInt(value: unknown): number | bigint {
  if (typeof value === 'number') return numberToBigInt(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  return boundedBigInt(toBigInt(value))
}

function convertVarchar(value: unknown): string {
  if (typeof value === 'string') return value
  if (isRawJson(value)) return rawJsonText(value)
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return bytesText(value)
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

function convertJson(value: unknown): string | null {
  if (isRawJson(value)) return canonicalJson(rawJsonText(value))
  const text = stringifiesPlainly(value, PLAIN_SCAN_DEPTH)
    ? JSON.stringify(value)
    : jsonThroughReplacer(value)
  if (text === undefined) throw new Error('not JSON-serializable')
  return text
}

function convertDouble(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value === 'bigint') return exactDouble(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' && INTEGER_TEXT.test(value)) return exactDouble(BigInt(value.trim()))
  const number = decimalNumber(value)
  if (number === undefined) throw new Error('not a number')
  return number
}

function convertBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (value === 1 || value === 0) return value === 1
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (['true', 't', '1', 'yes', 'y'].includes(text)) return true
    if (['false', 'f', '0', 'no', 'n'].includes(text)) return false
  }
  throw new Error('not a boolean')
}

function convertTimestamp(value: unknown): bigint {
  const micros = timestampMicros(value)
  if (micros === undefined) throw new Error('not a timestamp')
  return micros
}

function convertDate(value: unknown): number {
  const micros = timestampMicros(value)
  if (micros === undefined) throw new Error('not a date')
  return epochDay(micros)
}

function convert(value: unknown, type: ColumnType): unknown {
  if (isDecimal(type)) return decimal(value, type)
  switch (type) {
    case 'VARCHAR':
      return convertVarchar(value)
    case 'UUID':
      return uuidBits(value)
    case 'BLOB':
      return bytesOf(value)
    case 'TIME':
      return timeMicros(value)
    case 'JSON':
      return convertJson(value)
    case 'BIGINT':
      return convertBigInt(value)
    case 'DOUBLE':
      return convertDouble(value)
    case 'BOOLEAN':
      return convertBoolean(value)
    case 'TIMESTAMP':
      return convertTimestamp(value)
    case 'DATE':
      return convertDate(value)
  }
}

export interface TypedValue {
  typed: unknown
  misfit?: Misfit
}

const jsonThroughReplacer = (value: unknown) =>
  JSON.stringify(value, (_key, each: unknown) => {
    if (typeof each === 'bigint') return String(each)
    return each instanceof Uint8Array ? bytesText(each) : each
  })

const PLAIN_SCAN_DEPTH = 32

function plainChildren(value: object, depthLeft: number): boolean {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!stringifiesPlainly(value[i], depthLeft - 1)) return false
    }
    return true
  }
  const object = value as Record<string, unknown>
  for (const key in object) {
    if (Object.hasOwn(object, key) && !stringifiesPlainly(object[key], depthLeft - 1)) return false
  }
  return true
}

function stringifiesPlainly(value: unknown, depthLeft: number): boolean {
  if (typeof value === 'bigint') return false
  if (value === null || typeof value !== 'object') return true
  if (depthLeft === 0 || value instanceof Uint8Array) return false
  if (Object.getPrototypeOf(value) === Date.prototype) return true
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return false
  return plainChildren(value, depthLeft)
}

export type ColumnRole = 'key' | 'value'

const missingOutsideText = (value: unknown, type: ColumnType) =>
  value === null || value === undefined || (value === '' && type !== 'VARCHAR')

export function typedAs(value: unknown, type: ColumnType, role: ColumnRole) {
  if (role === 'key' && isDecimal(type)) return decimal(value, type, 'refused')
  return convert(value, type)
}

export function typeValue(column: string, value: unknown, type: ColumnType, role: ColumnRole): TypedValue {
  if (missingOutsideText(value, type)) return { typed: null }
  try {
    return { typed: typedAs(value, type, role) }
  } catch (error) {
    return { typed: null, misfit: misfit(column, value, `${type}: ${errorMessage(error)}`) }
  }
}

function kindOf(value: unknown) {
  if (typeof value === 'string') return 'text'
  if (typeof value === 'bigint') return 'a number'
  if (Array.isArray(value)) return 'an array'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

export function keyMisfitError(found: Misfit, type: ColumnType, value?: unknown) {
  const { column } = found
  const prefix = `${type}: `
  const reason = found.error.startsWith(prefix) ? found.error.slice(prefix.length) : found.error
  const shown = value === undefined || typeof value === 'string' ? `'${found.value}'` : found.value
  const what = value === undefined ? shown : `${kindOf(value)}, ${shown}`
  return new Error(
    `The key column ${column} is ${type}, but a record's ${column} is ${what}, which ${type} can't hold (${reason}). ` +
      'Stored as NULL, the key would merge the record with every other one whose key did not fit, so the stream ' +
      'stopped and its tables keep what they had. If the API changed the key to another type, declare the column ' +
      'as that type and sync the stream once in overwrite mode, which rebuilds its tables in the declared types.',
  )
}

export function nullKeyError(keys: readonly string[]) {
  return new Error(
    `A record's key (${[...new Set(keys)].join(', ')}) is null: the API sent no value for any of its columns. ` +
      'Without a key the record would merge with every other keyless one into a single row, so the stream ' +
      'stopped and its tables keep what they had. Check that the connector reads the key from the field the ' +
      'API fills in.',
  )
}

export function requireKey(record: TypedRecord, keys: readonly string[]) {
  if (keys.length > 0 && keys.every((key) => record[key] === null || record[key] === undefined)) {
    throw nullKeyError(keys)
  }
}

interface PreparedColumn {
  name: string
  type: ColumnType
  key: boolean
  blob: boolean
}

interface TypedRowResult {
  record: TypedRecord
  bytes: number
  hasErrors: boolean
}

export type RecordTyper = (raw: Record<string, unknown>) => TypedRowResult

function arrivedErrorsOf(raw: Record<string, unknown>, prepared: readonly PreparedColumn[]) {
  if (!Array.isArray(raw[ERRORS_COLUMN])) return undefined
  const arrived = misfitsOf(raw)
  if (arrived.length === 0) return undefined
  for (const { name, type, key } of prepared) {
    if (!key) continue
    const found = arrived.find((each) => each.column === name)
    if (found) throw keyMisfitError(found, type)
  }
  return arrived
}

function valueBytes(typed: unknown, blob: boolean) {
  if (typeof typed === 'string') return typed.length
  return blob && typed instanceof Uint8Array ? typed.length : 8
}

function typeColumnValue(col: PreparedColumn, rawValue: unknown): { typed: unknown; error?: Misfit } {
  if (missingOutsideText(rawValue, col.type)) return { typed: null }
  try {
    return { typed: typedAs(rawValue, col.type, col.key ? 'key' : 'value') }
  } catch (error) {
    const found = misfit(col.name, rawValue, `${col.type}: ${errorMessage(error)}`)
    if (col.key) throw keyMisfitError(found, col.type, rawValue)
    return { typed: null, error: found }
  }
}

function runRecordTyper(prepared: readonly PreparedColumn[], raw: Record<string, unknown>): TypedRowResult {
  const record: TypedRecord = {}
  let errors = arrivedErrorsOf(raw, prepared)
  let bytes = 16
  for (const col of prepared) {
    const { typed, error } = typeColumnValue(col, raw[col.name])
    if (error) (errors ??= []).push(error)
    record[col.name] = typed
    bytes += 8 + valueBytes(typed, col.blob)
  }
  const encoded = errors ? JSON.stringify(errors) : null
  record[ERRORS_COLUMN] = encoded
  if (encoded !== null) bytes += encoded.length
  return { record, bytes, hasErrors: errors !== undefined }
}

export function compileRecordTyper(columns: [string, ColumnType][], keys: readonly string[]): RecordTyper {
  const keySet = new Set(keys)
  const prepared: PreparedColumn[] = columns.map(([name, type]) => ({
    name,
    type,
    key: keySet.has(name),
    blob: type === 'BLOB',
  }))
  return (raw) => runRecordTyper(prepared, raw)
}

export function typeRecord(columns: [string, ColumnType][], raw: Record<string, unknown>, keys: string[]) {
  return compileRecordTyper(columns, keys)(raw)
}

export interface ChildKey {
  table: string
  columns: [string, ColumnType][]
  parentKey: string[]
  streamKey: readonly string[]
}

export interface ChildKeyColumn {
  table: string
  column: string
  type: ColumnType
}

export function parentKeyTypedToNullError(child: ChildKeyColumn, parentColumn: string, value: unknown) {
  const { table, column, type } = child
  const shown = typeof value === 'string' ? `'${value}'` : String(value)
  return new Error(
    `The child table ${table}'s parent-key column ${column} is ${type}, but its parent's ${parentColumn} is ` +
      `${shown}, which ${type} stores as NULL. Stored so, the child row would be cut off from its parent, so the ` +
      `stream stopped at this record. ${table} was made when the key was declared another type: sync the ` +
      "stream once in overwrite mode, which rebuilds its tables with the child's key in its parent's type.",
  )
}

export function requireParentKey(child: TypedRecord, parent: TypedRecord, key: ChildKey) {
  for (const [i, column] of key.parentKey.entries()) {
    const parentColumn = key.streamKey[i]
    if (parentColumn === undefined) continue
    const value = parent[parentColumn]
    if (child[column] !== null || value === null || value === undefined) continue
    const type = key.columns.find(([name]) => name === column)?.[1] ?? 'VARCHAR'
    throw parentKeyTypedToNullError({ table: key.table, column, type }, parentColumn, value)
  }
}
