import type { ColumnType, DecimalType } from './column-types.ts'
import type { WireColumn, WireColumnBatch, WireColumnData } from './columnar-wire.ts'
import { decimalNumber, INTEGER_TEXT } from './numbers.ts'
import { canonicalEpochDay, timestampMicros } from './timestamps.ts'

export interface TextColumnSpec {
  readonly name: string
  readonly type: ColumnType
  readonly sourceIndex: number
  readonly rawJson?: boolean
}

export interface TextColumnBatchOptions {
  readonly emptyStringIsNull: boolean
  readonly exactDoubleIntegers: boolean
}

const BIGINT_MIN = -(2n ** 63n)
const BIGINT_MAX = 2n ** 63n - 1n
const DAY_MICROS = 86_400_000_000n
const HOUR_MICROS = 3_600_000_000n
const UUID_TEXT = /^\{?([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})\}?$/i
const TIME_TEXT = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/
const HEX_BYTES = /^\\x((?:[0-9a-f]{2})*)$/i

const encoder = new TextEncoder()

type TextRows = readonly (readonly (string | null | undefined)[])[]

function markNull(nulls: Uint8Array | null, len: number, row: number): Uint8Array {
  const mask = nulls ?? new Uint8Array(len)
  mask[row] = 1
  return mask
}

function addFallback(fallbacks: Map<number, string> | null, row: number, raw: string) {
  const map = fallbacks ?? new Map<number, string>()
  map.set(row, raw)
  return map
}

function isDecimalColumnType(type: ColumnType): type is DecimalType {
  return type.startsWith('DECIMAL(')
}

function fastUnsignedDigits(raw: string, start: number): number | undefined {
  const len = raw.length
  const digits = len - start
  if (digits === 0 || digits > 15) return undefined
  let value = 0
  for (let i = start; i < len; i++) {
    const d = raw.charCodeAt(i) - 48
    if (d < 0 || d > 9) return undefined
    value = value * 10 + d
  }
  return value
}

function fastSafeInt(raw: string): number | undefined {
  const len = raw.length
  if (len === 0 || len > 16) return undefined
  const first = raw.charCodeAt(0)
  if (first === 45) {
    const magnitude = fastUnsignedDigits(raw, 1)
    return magnitude === undefined ? undefined : -magnitude
  }
  return fastUnsignedDigits(raw, first === 43 ? 1 : 0)
}

function parseInt64(raw: string): bigint | undefined {
  const fast = fastSafeInt(raw)
  if (fast !== undefined) return BigInt(fast)
  if (!INTEGER_TEXT.test(raw)) return undefined
  const value = BigInt(raw.trim())
  return value >= BIGINT_MIN && value <= BIGINT_MAX ? value : undefined
}

function parseExactDouble(raw: string): number | undefined {
  if (INTEGER_TEXT.test(raw)) {
    const integer = BigInt(raw.trim())
    const number = Number(integer)
    return Number.isFinite(number) && BigInt(number) === integer ? number : undefined
  }
  const number = decimalNumber(raw)
  return number !== undefined && Number.isFinite(number) ? number : undefined
}

function parseDouble(raw: string, exactDoubleIntegers: boolean): number | undefined {
  const fast = fastSafeInt(raw)
  if (fast !== undefined) return fast
  if (exactDoubleIntegers) return parseExactDouble(raw)
  if (raw.length === 0) return undefined
  const number = Number(raw)
  if (!Number.isFinite(number)) return undefined
  const first = raw.charCodeAt(0)
  const last = raw.charCodeAt(raw.length - 1)
  if (first > 32 && first < 127 && last > 32 && last < 127) return number
  return raw.trim() !== '' ? number : undefined
}

const BOOL_VALUES = new Map<string, number>([
  ['t', 1],
  ['true', 1],
  ['TRUE', 1],
  ['f', 0],
  ['false', 0],
  ['FALSE', 0],
])

function parseBoolean(raw: string): number | undefined {
  return BOOL_VALUES.get(raw) ?? BOOL_VALUES.get(raw.trim().toLowerCase())
}

function parseEpochDay(raw: string): number | undefined {
  const fast = canonicalEpochDay(raw)
  if (fast !== undefined) return fast
  const micros = timestampMicros(raw)
  if (micros === undefined) return undefined
  const days = micros / DAY_MICROS
  return Number(micros % DAY_MICROS < 0n ? days - 1n : days)
}

function parseTimeMicros(raw: string): bigint | undefined {
  const match = TIME_TEXT.exec(raw.trim())
  if (!match) return undefined
  const [, hours = '', minutes = '', seconds = '0', fraction = ''] = match
  const [h, m, s] = [BigInt(hours), BigInt(minutes), BigInt(seconds)]
  const micros = BigInt(fraction.padEnd(6, '0').slice(0, 6))
  const total = h * HOUR_MICROS + m * 60_000_000n + s * 1_000_000n + micros
  if (m > 59n || s > 59n || total > DAY_MICROS) return undefined
  return total
}

const HEX_NIBBLE = new Int8Array(128).fill(-1)
for (let i = 0; i < 10; i++) HEX_NIBBLE[48 + i] = i
for (let i = 0; i < 6; i++) {
  HEX_NIBBLE[65 + i] = 10 + i
  HEX_NIBBLE[97 + i] = 10 + i
}

function hex32(raw: string, start: number, len: number): number {
  let acc = 0
  for (let i = 0; i < len; i++) {
    const code = raw.charCodeAt(start + i)
    const n = code < 128 ? (HEX_NIBBLE[code] ?? -1) : -1
    if (n < 0) return -1
    acc = acc * 16 + n
  }
  return acc
}

function isStandardUuid(raw: string) {
  return (
    raw.length === 36 &&
    raw.charCodeAt(8) === 45 &&
    raw.charCodeAt(13) === 45 &&
    raw.charCodeAt(18) === 45 &&
    raw.charCodeAt(23) === 45
  )
}

function fastUuidBits(raw: string): bigint | undefined {
  if (!isStandardUuid(raw)) return undefined
  const p1 = hex32(raw, 0, 8)
  const p2 = hex32(raw, 9, 4)
  const p3 = hex32(raw, 14, 4)
  const p4 = hex32(raw, 19, 4)
  const p5a = hex32(raw, 24, 4)
  const p5b = hex32(raw, 28, 8)
  if ((p1 | p2 | p3 | p4 | p5a | p5b) < 0) return undefined
  const hi = (BigInt(p1) << 32n) | BigInt(p2 * 65536 + p3)
  const lo = (BigInt(p4 * 65536 + p5a) << 32n) | BigInt(p5b)
  return (hi << 64n) | lo
}

function parseUuidBits(raw: string): bigint | undefined {
  const fast = fastUuidBits(raw)
  if (fast !== undefined) return fast
  const match = UUID_TEXT.exec(raw.trim())
  if (!match) return undefined
  return BigInt(`0x${match.slice(1).join('')}`)
}

function parseHexBytes(raw: string): Uint8Array | undefined {
  const hex = HEX_BYTES.exec(raw.trim())?.[1]
  return hex === undefined ? undefined : Uint8Array.fromHex(hex)
}

function buildBigIntColumn(
  rows: TextRows,
  index: number,
): {
  data: Extract<WireColumnData, { kind: 'bigint' }>
  fallbacks: Map<number, string> | null
} {
  const len = rows.length
  const values = new BigInt64Array(len)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  for (let i = 0; i < len; i++) {
    const raw = rows[i]?.[index]
    if (raw === null || raw === undefined || raw === '') {
      nulls = markNull(nulls, len, i)
      continue
    }
    const parsed = parseInt64(raw)
    if (parsed === undefined) {
      nulls = markNull(nulls, len, i)
      fallbacks = addFallback(fallbacks, i, raw)
    } else {
      values[i] = parsed
    }
  }
  return { data: { kind: 'bigint', values, nulls }, fallbacks }
}

function buildDoubleColumn(
  rows: TextRows,
  index: number,
  exactDoubleIntegers: boolean,
): {
  data: Extract<WireColumnData, { kind: 'double' }>
  fallbacks: Map<number, string> | null
} {
  const len = rows.length
  const values = new Float64Array(len)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  for (let i = 0; i < len; i++) {
    const raw = rows[i]?.[index]
    if (raw === null || raw === undefined || raw === '') {
      nulls = markNull(nulls, len, i)
      continue
    }
    const parsed = parseDouble(raw, exactDoubleIntegers)
    if (parsed === undefined) {
      nulls = markNull(nulls, len, i)
      fallbacks = addFallback(fallbacks, i, raw)
    } else {
      values[i] = parsed
    }
  }
  return { data: { kind: 'double', values, nulls }, fallbacks }
}

function buildBooleanColumn(
  rows: TextRows,
  index: number,
): {
  data: Extract<WireColumnData, { kind: 'boolean' }>
  fallbacks: Map<number, string> | null
} {
  const len = rows.length
  const values = new Uint8Array(len)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  for (let i = 0; i < len; i++) {
    const raw = rows[i]?.[index]
    if (raw === null || raw === undefined || raw === '') {
      nulls = markNull(nulls, len, i)
      continue
    }
    const parsed = parseBoolean(raw)
    if (parsed === undefined) {
      nulls = markNull(nulls, len, i)
      fallbacks = addFallback(fallbacks, i, raw)
    } else {
      values[i] = parsed
    }
  }
  return { data: { kind: 'boolean', values, nulls }, fallbacks }
}

function buildTimestampColumn(
  rows: TextRows,
  index: number,
): {
  data: Extract<WireColumnData, { kind: 'bigint' }>
  fallbacks: Map<number, string> | null
} {
  const len = rows.length
  const values = new BigInt64Array(len)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  for (let i = 0; i < len; i++) {
    const raw = rows[i]?.[index]
    if (raw === null || raw === undefined || raw === '') {
      nulls = markNull(nulls, len, i)
      continue
    }
    const parsed = timestampMicros(raw)
    if (parsed === undefined) {
      nulls = markNull(nulls, len, i)
      fallbacks = addFallback(fallbacks, i, raw)
    } else {
      values[i] = parsed
    }
  }
  return { data: { kind: 'bigint', values, nulls }, fallbacks }
}

function buildDateColumn(
  rows: TextRows,
  index: number,
): {
  data: Extract<WireColumnData, { kind: 'int32' }>
  fallbacks: Map<number, string> | null
} {
  const len = rows.length
  const values = new Int32Array(len)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  for (let i = 0; i < len; i++) {
    const raw = rows[i]?.[index]
    if (raw === null || raw === undefined || raw === '') {
      nulls = markNull(nulls, len, i)
      continue
    }
    const parsed = parseEpochDay(raw)
    if (parsed === undefined) {
      nulls = markNull(nulls, len, i)
      fallbacks = addFallback(fallbacks, i, raw)
    } else {
      values[i] = parsed
    }
  }
  return { data: { kind: 'int32', values, nulls }, fallbacks }
}

function buildTimeColumn(
  rows: TextRows,
  index: number,
): {
  data: Extract<WireColumnData, { kind: 'bigint' }>
  fallbacks: Map<number, string> | null
} {
  const len = rows.length
  const values = new BigInt64Array(len)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  for (let i = 0; i < len; i++) {
    const raw = rows[i]?.[index]
    if (raw === null || raw === undefined || raw === '') {
      nulls = markNull(nulls, len, i)
      continue
    }
    const parsed = parseTimeMicros(raw)
    if (parsed === undefined) {
      nulls = markNull(nulls, len, i)
      fallbacks = addFallback(fallbacks, i, raw)
    } else {
      values[i] = parsed
    }
  }
  return { data: { kind: 'bigint', values, nulls }, fallbacks }
}

function buildUuidColumn(
  rows: TextRows,
  index: number,
): {
  data: Extract<WireColumnData, { kind: 'uuid' }>
  fallbacks: Map<number, string> | null
} {
  const len = rows.length
  const values = new BigUint64Array(len * 2)
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  for (let i = 0; i < len; i++) {
    const raw = rows[i]?.[index]
    if (raw === null || raw === undefined || raw === '') {
      nulls = markNull(nulls, len, i)
      continue
    }
    const bits = parseUuidBits(raw)
    if (bits === undefined) {
      nulls = markNull(nulls, len, i)
      fallbacks = addFallback(fallbacks, i, raw)
    } else {
      values[i * 2] = BigInt.asUintN(64, bits)
      values[i * 2 + 1] = BigInt.asUintN(64, bits >> 64n)
    }
  }
  return { data: { kind: 'uuid', values, nulls }, fallbacks }
}

function buildBlobColumn(
  rows: TextRows,
  index: number,
): {
  data: Extract<WireColumnData, { kind: 'blob' }>
  fallbacks: Map<number, string> | null
} {
  const len = rows.length
  const offsets = new Uint32Array(len + 1)
  const parts: Uint8Array[] = []
  let total = 0
  let nulls: Uint8Array | null = null
  let fallbacks: Map<number, string> | null = null
  for (let i = 0; i < len; i++) {
    offsets[i] = total
    const raw = rows[i]?.[index]
    if (raw === null || raw === undefined || raw === '') {
      nulls = markNull(nulls, len, i)
      continue
    }
    const parsed = parseHexBytes(raw)
    if (parsed === undefined) {
      nulls = markNull(nulls, len, i)
      fallbacks = addFallback(fallbacks, i, raw)
    } else {
      parts.push(parsed)
      total += parsed.byteLength
    }
  }
  offsets[len] = total
  const bytes = new Uint8Array(total)
  let pos = 0
  for (const part of parts) {
    bytes.set(part, pos)
    pos += part.byteLength
  }
  return { data: { kind: 'blob', offsets, bytes, nulls }, fallbacks }
}

function writeTextBytes(raw: string, bytes: Uint8Array, pos: number): number {
  const len = raw.length
  let out = pos
  for (let j = 0; j < len; j++) {
    const code = raw.charCodeAt(j)
    if (code >= 128) {
      const { written } = encoder.encodeInto(raw.slice(j), bytes.subarray(out))
      return out + written
    }
    bytes[out++] = code
  }
  return out
}

function buildTextColumn(
  rows: TextRows,
  index: number,
  emptyIsNull: boolean,
): Extract<WireColumnData, { kind: 'text' }> {
  const len = rows.length
  const offsets = new Uint32Array(len + 1)
  let nulls: Uint8Array | null = null
  let capacity = Math.max(len * 16, 64)
  let bytes = new Uint8Array(capacity)
  let pos = 0
  let utf16Total = 0
  for (let i = 0; i < len; i++) {
    offsets[i] = pos
    const raw = rows[i]?.[index]
    if (raw === null || raw === undefined || (emptyIsNull && raw === '')) {
      nulls = markNull(nulls, len, i)
      continue
    }
    utf16Total += raw.length
    const maxBytes = raw.length * 3
    if (pos + maxBytes > capacity) {
      capacity = Math.max(capacity * 2, pos + maxBytes)
      const grown = new Uint8Array(capacity)
      grown.set(bytes.subarray(0, pos), 0)
      bytes = grown
    }
    pos = writeTextBytes(raw, bytes, pos)
  }
  offsets[len] = pos
  return {
    kind: 'text',
    offsets,
    bytes: bytes.subarray(0, pos),
    nulls,
    ascii: pos === utf16Total,
  }
}

function builtColumn(
  name: string,
  type: ColumnType,
  built: { data: WireColumnData; fallbacks: Map<number, string> | null },
): WireColumn {
  return built.fallbacks
    ? { name, type, data: built.data, fallbacks: built.fallbacks }
    : { name, type, data: built.data }
}

function buildColumn(spec: TextColumnSpec, rows: TextRows, options: TextColumnBatchOptions): WireColumn {
  const { name, type, sourceIndex, rawJson } = spec
  if (isDecimalColumnType(type)) {
    return { name, type, data: buildTextColumn(rows, sourceIndex, true) }
  }
  const kind: Exclude<ColumnType, DecimalType> = type
  switch (kind) {
    case 'BIGINT':
      return builtColumn(name, type, buildBigIntColumn(rows, sourceIndex))
    case 'DOUBLE':
      return builtColumn(name, type, buildDoubleColumn(rows, sourceIndex, options.exactDoubleIntegers))
    case 'BOOLEAN':
      return builtColumn(name, type, buildBooleanColumn(rows, sourceIndex))
    case 'TIMESTAMP':
      return builtColumn(name, type, buildTimestampColumn(rows, sourceIndex))
    case 'DATE':
      return builtColumn(name, type, buildDateColumn(rows, sourceIndex))
    case 'TIME':
      return builtColumn(name, type, buildTimeColumn(rows, sourceIndex))
    case 'UUID':
      return builtColumn(name, type, buildUuidColumn(rows, sourceIndex))
    case 'BLOB':
      return builtColumn(name, type, buildBlobColumn(rows, sourceIndex))
    case 'VARCHAR':
      return { name, type, data: buildTextColumn(rows, sourceIndex, options.emptyStringIsNull) }
    case 'JSON':
      return {
        name,
        type,
        data: buildTextColumn(rows, sourceIndex, true),
        ...(rawJson ? { rawJson: true } : {}),
      }
  }
}

export function buildColumnBatchFromStrings(
  columns: readonly TextColumnSpec[],
  rows: TextRows,
  options: TextColumnBatchOptions,
): WireColumnBatch {
  return {
    rowCount: rows.length,
    columns: columns.map((spec) => buildColumn(spec, rows, options)),
  }
}
