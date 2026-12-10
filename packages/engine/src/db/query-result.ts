import {
  DuckDBBlobValue,
  DuckDBDecimalValue,
  DuckDBTypeId,
  JsonDuckDBValueConverter,
  type DuckDBResultReader,
  type DuckDBType,
  type DuckDBValue,
  type DuckDBValueConverter,
  type Json,
} from '@duckdb/node-api'
import { bytesText } from '../shared/bytes-text.ts'
import type { ColumnKind, QueryResult } from '../shared/types.ts'

const NUMERIC =
  /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|FLOAT|DOUBLE|DECIMAL)/

export function kindOf(type: string): ColumnKind {
  if (type.includes('[')) return 'other'
  if (NUMERIC.test(type)) return 'number'
  if (type === 'VARCHAR') return 'string'
  if (type === 'BOOLEAN') return 'boolean'
  if (type === 'DATE') return 'date'
  if (type.startsWith('TIMESTAMP')) return 'timestamp'
  return 'other'
}

const nestedQueryValue: DuckDBValueConverter<Json> = (value, type, converter) =>
  value instanceof DuckDBBlobValue ? bytesText(value.bytes) : JsonDuckDBValueConverter(value, type, converter)

const PASSTHROUGH_TYPES = new Set<DuckDBTypeId>([
  DuckDBTypeId.BOOLEAN,
  DuckDBTypeId.TINYINT,
  DuckDBTypeId.SMALLINT,
  DuckDBTypeId.INTEGER,
  DuckDBTypeId.UTINYINT,
  DuckDBTypeId.USMALLINT,
  DuckDBTypeId.UINTEGER,
  DuckDBTypeId.VARCHAR,
  DuckDBTypeId.FLOAT,
  DuckDBTypeId.DOUBLE,
])

const BIGINT_TYPES = new Set<DuckDBTypeId>([
  DuckDBTypeId.BIGINT,
  DuckDBTypeId.UBIGINT,
  DuckDBTypeId.HUGEINT,
  DuckDBTypeId.UHUGEINT,
])

function fastCellValue(value: DuckDBValue, type: DuckDBType): unknown {
  if (value === null) return null
  const typeId = type.typeId
  if (PASSTHROUGH_TYPES.has(typeId)) return value
  if (BIGINT_TYPES.has(typeId)) return Number(value)
  if (typeId === DuckDBTypeId.DECIMAL) {
    return value instanceof DuckDBDecimalValue ? value.toDouble() : Number(value)
  }
  if (typeId === DuckDBTypeId.BLOB) {
    return value instanceof DuckDBBlobValue ? bytesText(value.bytes) : String(value)
  }
  return nestedQueryValue(value, type, nestedQueryValue)
}

function approxValueBytes(value: unknown): number {
  if (value === null || value === undefined) return 8
  if (typeof value === 'string') return value.length * 2
  if (typeof value === 'number' || typeof value === 'boolean') return 8
  if (Array.isArray(value)) {
    let total = 8
    for (const item of value) total += approxValueBytes(item)
    return total
  }
  if (typeof value === 'object') {
    let total = 16
    for (const [k, v] of Object.entries(value)) total += k.length * 2 + approxValueBytes(v)
    return total
  }
  return 8
}

function formatResultLimit(bytes: number): string {
  const mib = bytes / (1024 * 1024)
  return mib >= 1 ? `${Number(mib.toFixed(1))} MiB` : `${Math.round(bytes / 1024)} KiB`
}

function sliceQueryRows(
  result: DuckDBResultReader,
  rowKeys: readonly string[],
  columnTypes: readonly DuckDBType[],
  limit: number,
  maxBytes?: number,
): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  const colCount = rowKeys.length
  let bytesUsed = 0
  for (let r = 0; r < limit; r++) {
    const row: Record<string, unknown> = {}
    for (let c = 0; c < colCount; c++) {
      const key = rowKeys[c]
      const colType = columnTypes[c]
      if (key === undefined || !colType) continue
      const raw = result.value(c, r)
      const cell = raw === null ? null : fastCellValue(raw, colType)
      if (maxBytes !== undefined) {
        bytesUsed += approxValueBytes(cell)
        if (bytesUsed > maxBytes) {
          throw new Error(`Query result exceeded the ${formatResultLimit(maxBytes)} size limit`)
        }
      }
      row[key] = cell
    }
    rows.push(row)
  }
  return rows
}

export function toQueryResult(result: DuckDBResultReader, maxRows?: number, maxBytes?: number): QueryResult {
  const columnTypes = result.columnTypes()
  const names = result.columnNames()
  const rowKeys = result.deduplicatedColumnNames()
  const columns: { name: string; type: string; kind: ColumnKind }[] = []
  for (let c = 0; c < names.length; c++) {
    const colType = columnTypes[c]
    const name = names[c]
    if (!colType || name === undefined) continue
    const type = colType.toString()
    columns.push({ name, type, kind: kindOf(type) })
  }

  const total = result.currentRowCount
  const limit = maxRows === undefined ? total : Math.min(maxRows, total)
  const rows =
    maxBytes === undefined && (maxRows === undefined || total <= maxRows)
      ? result.convertRowObjects<unknown>(fastCellValue)
      : sliceQueryRows(result, rowKeys, columnTypes, limit, maxBytes)
  return { columns, rows }
}
