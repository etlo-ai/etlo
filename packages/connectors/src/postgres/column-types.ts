import { decimalShape, type ColumnType, type DecimalType } from '@etlo/connector-sdk'

export interface PostgresType {
  name: string
  category: string
  typmod: number
}

export type ReadAs = 'as-text' | 'as-numeric' | 'to-json'

export interface WarehouseColumn {
  type: ColumnType
  read: ReadAs
}

const WIDEST_DECIMAL: DecimalType = 'DECIMAL(38,9)'

const MONEY_DECIMAL: DecimalType = 'DECIMAL(19,2)'

const VARLENA_HEADER_BYTES = 4

const SCALE_BITS = 0x7ff

const SCALE_SIGN = 1024

const AS_TEXT: Record<string, ColumnType> = {
  int2: 'BIGINT',
  int4: 'BIGINT',
  int8: 'BIGINT',
  float4: 'DOUBLE',
  float8: 'DOUBLE',
  bool: 'BOOLEAN',
  date: 'DATE',
  timestamp: 'TIMESTAMP',
  timestamptz: 'TIMESTAMP',
  uuid: 'UUID',
  bytea: 'BLOB',
  time: 'TIME',
  json: 'JSON',
  jsonb: 'JSON',
}

const ARRAY = 'A'

const COMPOSITE = 'C'

const GEOMETRIC = 'G'

const RANGE = 'R'

const JSON_CATEGORIES = new Set([ARRAY, COMPOSITE, GEOMETRIC, RANGE])

const JSON_NAMES = new Set(['hstore'])

function decimalOf(typmod: number): DecimalType {
  if (typmod < VARLENA_HEADER_BYTES) return WIDEST_DECIMAL
  const packed = typmod - VARLENA_HEADER_BYTES
  const precision = packed >>> 16
  const scale = ((packed & SCALE_BITS) ^ SCALE_SIGN) - SCALE_SIGN
  const declared: DecimalType = `DECIMAL(${precision},${scale})`
  return scale >= 0 && decimalShape(declared) ? declared : WIDEST_DECIMAL
}

export function warehouseColumnOf({ name, category, typmod }: PostgresType): WarehouseColumn {
  if (name === 'numeric') return { type: decimalOf(typmod), read: 'as-text' }
  if (name === 'money') return { type: MONEY_DECIMAL, read: 'as-numeric' }
  if (JSON_CATEGORIES.has(category) || JSON_NAMES.has(name)) return { type: 'JSON', read: 'to-json' }
  return { type: AS_TEXT[name] ?? 'VARCHAR', read: 'as-text' }
}
