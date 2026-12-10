import type { QueryResult } from '../../shared/types.ts'

const COLUMNAR_VERSION = 2
const GZIP_MAGIC_0 = 0x1f
const GZIP_MAGIC_1 = 0x8b
const decoder = new TextDecoder()

interface ColumnarWidgetResult {
  v: typeof COLUMNAR_VERSION
  columns: QueryResult['columns']
  values: unknown[][]
}

function isGzipped(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === GZIP_MAGIC_0 && bytes[1] === GZIP_MAGIC_1
}

function isColumnar(parsed: unknown): parsed is ColumnarWidgetResult {
  if (typeof parsed !== 'object' || parsed === null) return false
  const candidate = parsed as Partial<ColumnarWidgetResult>
  return (
    candidate.v === COLUMNAR_VERSION && Array.isArray(candidate.columns) && Array.isArray(candidate.values)
  )
}

function rowsToColumns(result: QueryResult): unknown[][] {
  const values: unknown[][] = []
  for (const col of result.columns) {
    const column: unknown[] = []
    for (const row of result.rows) {
      column.push(row[col.name])
    }
    values.push(column)
  }
  return values
}

function columnsToRows(columns: QueryResult['columns'], values: unknown[][]): Record<string, unknown>[] {
  if (values.length !== columns.length) {
    throw new Error(
      `Malformed columnar widget cache: expected ${columns.length} columns, got ${values.length}`,
    )
  }
  const rowCount = values[0]?.length ?? 0
  for (const colValues of values) {
    if (!Array.isArray(colValues) || colValues.length !== rowCount) {
      throw new Error(`Malformed columnar widget cache: column length mismatch (expected ${rowCount})`)
    }
  }
  const rows: Record<string, unknown>[] = []
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    const row: Record<string, unknown> = {}
    for (const [colIndex, col] of columns.entries()) {
      row[col.name] = values[colIndex]?.[rowIndex]
    }
    rows.push(row)
  }
  return rows
}

export type CachedPayload = string | Uint8Array<ArrayBuffer>

export function encodeWidgetResult(result: QueryResult): Uint8Array<ArrayBuffer> {
  const payload: ColumnarWidgetResult = {
    v: COLUMNAR_VERSION,
    columns: result.columns,
    values: rowsToColumns(result),
  }
  return Bun.gzipSync(JSON.stringify(payload))
}

export function decodeCachedJson(raw: CachedPayload): unknown {
  if (typeof raw === 'string') return JSON.parse(raw) as unknown
  const bytes = isGzipped(raw) ? Bun.gunzipSync(raw) : raw
  return JSON.parse(decoder.decode(bytes)) as unknown
}

export function decodeWidgetResult(raw: CachedPayload): QueryResult {
  const parsed = decodeCachedJson(raw)
  if (!isColumnar(parsed)) return parsed as QueryResult
  return {
    columns: parsed.columns,
    rows: columnsToRows(parsed.columns, parsed.values),
  }
}
