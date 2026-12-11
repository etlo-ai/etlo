import type { Day } from '@etlo/calendar'
import { ident } from '../db/sql.ts'
import { selectCompiled } from '../metrics/index.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { QueryParam, QueryParams } from '../shared/query-params.ts'
import type { QueryResult, WidgetDef } from '../shared/types.ts'
import { compileWidgetCut, effectiveWidget, type ResolvedWidget } from './compile/index.ts'
import type { CompiledQuery, FilterValues } from './filters.ts'
import type { ExploreNarrowing, NarrowingValue } from './rows-behind/index.ts'
import { MAX_WIDGET_ROWS } from './widgets.ts'

const MAX_BREAKDOWN_SERIES = 5
export const OTHER_SERIES_LABEL = 'Other'
const WHOLE_PERIOD_BUCKET_SQL = "TIMESTAMP '1970-01-01 00:00:00'"
const NUMERIC_DUCKDB_TYPES =
  "('TINYINT','SMALLINT','INTEGER','BIGINT','HUGEINT','UTINYINT','USMALLINT','UINTEGER','UBIGINT','UHUGEINT','FLOAT','DOUBLE')"

export type RankedBreakdown =
  | { kind: 'all'; baseResult?: QueryResult; truncated?: boolean }
  | { kind: 'top-five'; kept: NarrowingValue[] }

export function toNarrowingValue(value: unknown): NarrowingValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  return String(value)
}

function valueKey(value: NarrowingValue): string {
  if (value === null) return 'null:'
  return `${typeof value}:${String(value)}`
}

function compareValues(a: NarrowingValue, b: NarrowingValue): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b)
  const as = String(a)
  const bs = String(b)
  if (as < bs) return -1
  return as > bs ? 1 : 0
}

function firstYColumn(widget: WidgetDef, result: QueryResult): string | null {
  if (widget.y !== undefined) return Array.isArray(widget.y) ? (widget.y[0] ?? null) : widget.y
  const found = result.columns.find((col) => col.name !== widget.x && col.name !== widget.series)
  return found?.name ?? null
}

function distinctValues(rows: readonly Record<string, unknown>[], seriesColumn: string): NarrowingValue[] {
  const seen = new Map<string, NarrowingValue>()
  for (const row of rows) {
    const value = toNarrowingValue(row[seriesColumn])
    const key = valueKey(value)
    if (!seen.has(key)) seen.set(key, value)
  }
  return [...seen.values()]
}

interface ScoreBucket {
  value: NarrowingValue
  total: number
  hasNumber: boolean
}

function scoreBreakdownValues(
  rows: readonly Record<string, unknown>[],
  seriesColumn: string,
  yColumn: string | null,
): { entries: ScoreBucket[]; anyNumber: boolean } {
  const buckets = new Map<string, ScoreBucket>()
  let anyNumber = false
  for (const row of rows) {
    const value = toNarrowingValue(row[seriesColumn])
    const key = valueKey(value)
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { value, total: 0, hasNumber: false }
      buckets.set(key, bucket)
    }
    const raw = yColumn ? row[yColumn] : null
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      bucket.total += raw
      bucket.hasNumber = true
      anyNumber = true
    }
  }
  return { entries: [...buckets.values()], anyNumber }
}

function pickTopFive(entries: readonly ScoreBucket[]): NarrowingValue[] {
  const sorted = [...entries].sort((a, b) => {
    const sa = a.hasNumber ? a.total : -Infinity
    const sb = b.hasNumber ? b.total : -Infinity
    if (sa !== sb) return sb - sa
    return compareValues(a.value, b.value)
  })
  return sorted.slice(0, MAX_BREAKDOWN_SERIES).map((entry) => entry.value)
}

export function buildTopFiveBreakdownExpr(
  column: string,
  kept: readonly NarrowingValue[],
  bind: (value: QueryParam) => string,
): string {
  const quoted = ident(column)
  const hasNull = kept.some((value) => value === null)
  const nonNull = kept.filter((value): value is QueryParam => value !== null)
  const clauses: string[] = []
  if (hasNull) clauses.push(`WHEN ${quoted} IS NULL THEN CAST(NULL AS VARCHAR)`)
  if (nonNull.length > 0) {
    clauses.push(`WHEN ${quoted} IN (${nonNull.map(bind).join(', ')}) THEN CAST(${quoted} AS VARCHAR)`)
  }
  if (clauses.length === 0) return `'${OTHER_SERIES_LABEL}'`
  return `(CASE ${clauses.join(' ')} ELSE '${OTHER_SERIES_LABEL}' END)`
}

export function buildOtherBreakdownPredicate(
  column: string,
  kept: readonly NarrowingValue[],
  bind: (value: QueryParam) => string,
): string {
  const quoted = ident(column)
  const excluded = kept.filter((value) => value !== OTHER_SERIES_LABEL)
  const hasNull = excluded.some((value) => value === null)
  const nonNull = excluded.filter((value): value is QueryParam => value !== null)
  if (nonNull.length === 0) {
    return hasNull ? `${quoted} IS NOT NULL` : 'TRUE'
  }
  const notIn = `${quoted} NOT IN (${nonNull.map(bind).join(', ')})`
  return hasNull ? `(${quoted} IS NOT NULL AND ${notIn})` : `(${quoted} IS NULL OR ${notIn})`
}

export interface RankBreakdownOptions {
  breakdown: string
  rowsWhere?: string
  rowsParams?: QueryParams
  narrowings?: readonly ExploreNarrowing[]
}

function explicitYColumn(widget: WidgetDef): string | null {
  if (widget.y === undefined) return null
  return Array.isArray(widget.y) ? (widget.y[0] ?? null) : widget.y
}

function buildTopSixSql(innerSql: string, seriesColumn: string, yColumn: string): string {
  const clean = innerSql.trim().replace(/;\s*$/, '')
  const series = ident(seriesColumn)
  const y = ident(yColumn)
  const numeric = `CASE WHEN typeof(${y}) IN ${NUMERIC_DUCKDB_TYPES} OR starts_with(typeof(${y}), 'DECIMAL') THEN TRY_CAST(${y} AS DOUBLE) END`
  const finite = `CASE WHEN isfinite(${numeric}) THEN ${numeric} END`
  return [
    `SELECT ${series} AS __series,`,
    `  SUM(${finite}) AS __score,`,
    `  COUNT(${finite}) AS __has_num`,
    `FROM (\n${clean}\n) AS __rank_base`,
    `GROUP BY 1`,
    `ORDER BY (__has_num > 0) DESC, __score DESC NULLS LAST, (__series IS NULL) ASC, __series ASC`,
    `LIMIT ${MAX_BREAKDOWN_SERIES + 1}`,
  ].join('\n')
}

async function trySqlTopFive(
  db: Warehouse,
  query: CompiledQuery,
  seriesColumn: string,
  yColumn: string,
): Promise<RankedBreakdown | null> {
  try {
    const target = query.exec ?? query
    const sql = buildTopSixSql(target.sql, seriesColumn, yColumn)
    const { rows } = await db.select(sql, MAX_BREAKDOWN_SERIES + 1, target.params)
    if (rows.length <= MAX_BREAKDOWN_SERIES) return { kind: 'all' }
    if (!rows.some((row) => Number(row.__has_num) > 0)) return null
    return {
      kind: 'top-five',
      kept: rows.slice(0, MAX_BREAKDOWN_SERIES).map((row) => toNarrowingValue(row.__series)),
    }
  } catch {
    return null
  }
}

async function tryWholePeriodSqlRanking(
  db: Warehouse,
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  options: RankBreakdownOptions,
  seriesColumn: string,
  yColumn: string,
): Promise<RankedBreakdown | null> {
  try {
    const rankingQuery = compileWidgetCut(resolved, values, today, {
      breakdown: options.breakdown,
      grainSql: WHOLE_PERIOD_BUCKET_SQL,
      rowsWhere: options.rowsWhere,
      rowsParams: options.rowsParams,
      narrowings: options.narrowings,
    })
    return await trySqlTopFive(db, rankingQuery, seriesColumn, yColumn)
  } catch {
    return null
  }
}

async function tryWholePeriodRanking(
  db: Warehouse,
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  options: RankBreakdownOptions,
  seriesColumn: string,
): Promise<{ entries: ScoreBucket[]; anyNumber: boolean } | null> {
  try {
    const rankingQuery = compileWidgetCut(resolved, values, today, {
      breakdown: options.breakdown,
      grainSql: WHOLE_PERIOD_BUCKET_SQL,
      rowsWhere: options.rowsWhere,
      rowsParams: options.rowsParams,
      narrowings: options.narrowings,
    })
    const rankingResult = await selectCompiled(db, rankingQuery, MAX_WIDGET_ROWS)
    const yColumn = firstYColumn(effectiveWidget(resolved), rankingResult)
    const scored = scoreBreakdownValues(rankingResult.rows, seriesColumn, yColumn)
    return scored.anyNumber ? scored : null
  } catch {
    return null
  }
}

async function rankBySql(
  db: Warehouse,
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  baseQuery: CompiledQuery,
  options: RankBreakdownOptions,
  seriesColumn: string,
): Promise<RankedBreakdown | null> {
  const yColumn = explicitYColumn(effectiveWidget(resolved))
  if (yColumn === null) return null
  if (baseQuery.grain !== null && baseQuery.grainColumn !== null) {
    const whole = await tryWholePeriodSqlRanking(db, resolved, values, today, options, seriesColumn, yColumn)
    if (whole !== null) return whole
  }
  return trySqlTopFive(db, baseQuery, seriesColumn, yColumn)
}

async function rankInMemory(
  db: Warehouse,
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  baseQuery: CompiledQuery,
  options: RankBreakdownOptions,
  seriesColumn: string,
): Promise<RankedBreakdown> {
  const { truncated, ...baseResult } = await selectCompiled(db, baseQuery, MAX_WIDGET_ROWS)
  const found = distinctValues(baseResult.rows, seriesColumn)
  if (found.length <= MAX_BREAKDOWN_SERIES && !truncated) {
    return { kind: 'all', baseResult, truncated }
  }
  if (baseQuery.grain !== null && baseQuery.grainColumn !== null) {
    const wholePeriod = await tryWholePeriodRanking(db, resolved, values, today, options, seriesColumn)
    if (wholePeriod !== null) {
      if (wholePeriod.entries.length <= MAX_BREAKDOWN_SERIES) return { kind: 'all', baseResult, truncated }
      return { kind: 'top-five', kept: pickTopFive(wholePeriod.entries) }
    }
  }
  if (found.length <= MAX_BREAKDOWN_SERIES) return { kind: 'all', baseResult, truncated }
  const fallbackY = firstYColumn(effectiveWidget(resolved), baseResult)
  const scored = scoreBreakdownValues(baseResult.rows, seriesColumn, fallbackY)
  return { kind: 'top-five', kept: pickTopFive(scored.entries) }
}

export async function rankBreakdown(
  db: Warehouse,
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  baseQuery: CompiledQuery,
  options: RankBreakdownOptions,
): Promise<RankedBreakdown> {
  const seriesColumn = effectiveWidget(resolved).series
  if (!seriesColumn) {
    const { truncated, ...baseResult } = await selectCompiled(db, baseQuery, MAX_WIDGET_ROWS)
    return { kind: 'all', baseResult, truncated }
  }
  const bySql = await rankBySql(db, resolved, values, today, baseQuery, options, seriesColumn)
  if (bySql !== null) return bySql
  return rankInMemory(db, resolved, values, today, baseQuery, options, seriesColumn)
}
