import { redact } from '@etlo/connector-sdk'
import type { MaskSecrets } from '../shared/masking.ts'

export interface QueryProfileOperator {
  name: string
  type: string
  timingMs: number
  pctOfTotal: number
  rowsScanned: number
  rowGroupsScanned: number
  totalRowGroups: number
  intermediateRows: number
  detail: string
}

export interface QueryProfileSummary {
  totalTimeMs: number
  cpuTimeMs: number
  rowsScanned: number
  rowGroupsScanned: number
  totalRowGroups: number
  intermediateRows: number
  intermediateSizeBytes: number
  peakBufferMemoryBytes: number
  peakTempDirBytes: number
  spilledBytes: number
  bytesRead: number
  bytesWritten: number
  spilledToDisk: boolean
  zeroRowGroupPruning: boolean
  highRowAmplification: boolean
  topOperators: QueryProfileOperator[]
}

interface RawOperatorEntry {
  name: string
  type: string
  timingMs: number
  rowsScanned: number
  rowGroupsScanned: number
  totalRowGroups: number
  intermediateRows: number
  detail: string
}

interface OperatorTotals {
  timingMs: number
  rowsScanned: number
  rowGroupsScanned: number
  totalRowGroups: number
  intermediateRows: number
}

const WRAPPER_OPERATORS = new Set(['RESULT_COLLECTOR', 'EXPLAIN_ANALYZE'])
const DETAIL_KEYS = [
  'Table',
  'Join Type',
  'Conditions',
  'Filters',
  'Groups',
  'Order By',
  'Aggregates',
  'Projections',
] as const
const MAX_DETAIL_CHARS = 240
const TOP_OPERATOR_LIMIT = 3

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function readNum(record: Record<string, unknown> | null, key: string, fallback = 0): number {
  if (!record) return fallback
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value : ''
}

function formatExtraValue(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : String(item)))
      .filter((item) => item !== '')
      .join(', ')
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function truncateDetail(text: string): string {
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS - 1)}…` : text
}

function formatExtraInfo(raw: unknown): string {
  if (!isRecord(raw)) return ''
  const parts: string[] = []
  for (const key of DETAIL_KEYS) {
    const formatted = formatExtraValue(raw[key])
    if (formatted !== '') parts.push(`${key}: ${formatted}`)
  }
  return parts.join('; ')
}

function toRawOperator(node: Record<string, unknown>): RawOperatorEntry | null {
  const name = readString(node, 'name')
  const type = readString(node, 'type') || name
  if (WRAPPER_OPERATORS.has(name) || WRAPPER_OPERATORS.has(type)) return null
  return {
    name,
    type,
    timingMs: readNum(node, 'timing') * 1000,
    rowsScanned: readNum(node, 'rows_scanned'),
    rowGroupsScanned: readNum(node, 'row_groups_scanned'),
    totalRowGroups: readNum(node, 'total_row_groups_to_scan'),
    intermediateRows: readNum(node, 'intermediate_rows'),
    detail: formatExtraInfo(node.extra_info),
  }
}

function collectOperators(nodes: unknown, out: RawOperatorEntry[]): void {
  if (!Array.isArray(nodes)) return
  for (const node of nodes) {
    if (!isRecord(node)) continue
    const entry = toRawOperator(node)
    if (entry !== null) out.push(entry)
    collectOperators(node.children, out)
  }
}

function sumOperators(operators: readonly RawOperatorEntry[]): OperatorTotals {
  let timingMs = 0
  let rowsScanned = 0
  let rowGroupsScanned = 0
  let totalRowGroups = 0
  let intermediateRows = 0
  for (const op of operators) {
    timingMs += op.timingMs
    rowsScanned += op.rowsScanned
    rowGroupsScanned += op.rowGroupsScanned
    totalRowGroups += op.totalRowGroups
    intermediateRows += op.intermediateRows
  }
  return { timingMs, rowsScanned, rowGroupsScanned, totalRowGroups, intermediateRows }
}

function selectTopOperators(operators: readonly RawOperatorEntry[], denomMs: number): QueryProfileOperator[] {
  const ranked = [...operators].sort((a, b) => b.timingMs - a.timingMs).slice(0, TOP_OPERATOR_LIMIT)
  return ranked.map((op) => ({
    ...op,
    pctOfTotal: denomMs > 0 ? Math.min(100, Math.round((op.timingMs / denomMs) * 1000) / 10) : 0,
  }))
}

function parsePlanObject(planJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(planJson)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function buildSummary(
  query: Record<string, unknown> | null,
  system: Record<string, unknown> | null,
  io: Record<string, unknown> | null,
  operators: readonly RawOperatorEntry[],
): QueryProfileSummary {
  const totals = sumOperators(operators)
  const totalTimeMs = readNum(query, 'total_time') * 1000
  const cpuTimeMs = readNum(query, 'cpu_time') * 1000
  const rowsScanned = readNum(query, 'total_rows_scanned', totals.rowsScanned)
  const rowGroupsScanned = readNum(query, 'total_row_groups_scanned', totals.rowGroupsScanned)
  const totalRowGroups = readNum(query, 'total_row_groups_to_scan', totals.totalRowGroups)
  const intermediateRows = readNum(query, 'total_intermediate_rows', totals.intermediateRows)
  const spilledBytes = readNum(system, 'total_bytes_spilled')
  const timingDenomMs = totals.timingMs > 0 ? totals.timingMs : Math.max(cpuTimeMs, totalTimeMs)
  return {
    totalTimeMs,
    cpuTimeMs,
    rowsScanned,
    rowGroupsScanned,
    totalRowGroups,
    intermediateRows,
    intermediateSizeBytes: readNum(query, 'total_intermediate_size_bytes'),
    peakBufferMemoryBytes: readNum(system, 'peak_buffer_memory'),
    peakTempDirBytes: readNum(system, 'peak_temp_dir_size'),
    spilledBytes,
    bytesRead: readNum(io, 'total_bytes_read'),
    bytesWritten: readNum(io, 'total_bytes_written'),
    spilledToDisk: spilledBytes > 0,
    zeroRowGroupPruning: totalRowGroups >= 2 && rowGroupsScanned === totalRowGroups,
    highRowAmplification: rowsScanned > 0 && intermediateRows >= rowsScanned * 3,
    topOperators: selectTopOperators(operators, timingDenomMs),
  }
}

export function summarizeAnalyzedPlan(planJson: string): QueryProfileSummary | null {
  const parsed = parsePlanObject(planJson)
  if (!parsed) return null
  const query = asRecord(parsed.query)
  if (!query && !Array.isArray(parsed.operator)) return null
  const operators: RawOperatorEntry[] = []
  collectOperators(parsed.operator, operators)
  return buildSummary(query, asRecord(parsed.system), asRecord(parsed.io), operators)
}

export async function redactQueryProfile(
  summary: QueryProfileSummary,
  mask: MaskSecrets,
): Promise<QueryProfileSummary | null> {
  const texts = summary.topOperators.map((op) => op.detail)
  try {
    const masked = await mask(texts)
    if (masked.length < texts.length) return null
    const topOperators = summary.topOperators.map((op, index) => ({
      ...op,
      detail: truncateDetail(redact(masked[index] ?? '', {})),
    }))
    return { ...summary, topOperators }
  } catch {
    return null
  }
}
