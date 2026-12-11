import type { MetaDatabase } from '../db/meta/index.ts'
import { hashKey } from '../db/revisions.ts'
import { ident, literal, qualified } from '../db/sql.ts'
import type { Warehouse, WarehouseTable } from '../db/warehouse.ts'
import { mapBounded } from '../shared/concurrency.ts'
import { maskManySafe, type MaskSecrets } from '../shared/masking.ts'

export interface TableProfile {
  dateRanges?: Record<string, [string, string]>
  topValues?: Record<string, string[]>
  nullRates?: Record<string, number>
}

const PROFILE_VERSION = 2
const MAX_TEMPORAL_COLS = 6
const MAX_STRING_COLS = 16
const MAX_LOW_CARDINALITY = 25
const MAX_TOP_VALUES = 10
const MAX_VALUE_CHARS = 60
const MAX_RAW_VALUE_CHARS = 4_000
const TOP_VALUES_BATCH = 6
const PROFILE_CONCURRENCY = 4
const PROFILE_TIMEOUT_MS = 3_000
const SKIP_STRING_COL = /^(?:id|uuid|.*_id|.*_uuid|.*_hash|.*_token|password|secret|api_key)$/i

function formatTemporalBound(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString().slice(0, 19)
  const str = String(value).trim()
  if (str.length === 0) return null
  return str.length > 32 ? str.slice(0, 32) : str
}

function roundNullRate(nonNull: number, total: number): number {
  if (total <= 0) return 0
  const rate = Math.max(0, Math.min(1, (total - nonNull) / total))
  return Math.round(rate * 100) / 100
}

function sampleClause(totalRows: number): string {
  if (totalRows > 1_000_000) return ' tablesample bernoulli(1%)'
  if (totalRows > 100_000) return ' tablesample bernoulli(5%)'
  return ''
}

function profileCacheKey(
  revision: number,
  columns: WarehouseTable['columns'],
  secretFingerprint: string,
): string {
  return hashKey([
    'table-profile',
    PROFILE_VERSION,
    revision,
    secretFingerprint,
    columns.map((c) => `${c.name}:${c.type}`),
  ])
}

async function maskDateRanges(
  ranges: Record<string, [string, string]> | undefined,
  mask: MaskSecrets,
): Promise<Record<string, [string, string]> | undefined> {
  if (!ranges) return undefined
  const pairs = Object.entries(ranges)
  if (pairs.length === 0) return undefined
  const flat = pairs.flatMap(([, bounds]) => [bounds[0], bounds[1]])
  const masked = await maskManySafe(flat, mask, '[redacted]')
  const out: Record<string, [string, string]> = {}
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i]
    if (!pair) continue
    out[pair[0]] = [masked[i * 2] ?? '[redacted]', masked[i * 2 + 1] ?? '[redacted]']
  }
  return out
}

function truncateProfileValue(value: string): string {
  return value.length > MAX_VALUE_CHARS ? value.slice(0, MAX_VALUE_CHARS) : value
}

async function maskTopValues(
  values: Record<string, string[]> | undefined,
  mask: MaskSecrets,
): Promise<Record<string, string[]> | undefined> {
  if (!values) return undefined
  const cols = Object.entries(values)
  if (cols.length === 0) return undefined
  const flat = cols.flatMap(([, items]) => items)
  const masked = await maskManySafe(flat, mask, '[redacted]')
  const out: Record<string, string[]> = {}
  let cursor = 0
  for (const [col, items] of cols) {
    out[col] = masked.slice(cursor, cursor + items.length).map(truncateProfileValue)
    cursor += items.length
  }
  return out
}

async function maskProfile(profile: TableProfile, mask: MaskSecrets): Promise<TableProfile> {
  const [dateRanges, topValues] = await Promise.all([
    maskDateRanges(profile.dateRanges, mask),
    maskTopValues(profile.topValues, mask),
  ])
  const hasNulls = profile.nullRates !== undefined && Object.keys(profile.nullRates).length > 0
  return {
    ...(dateRanges ? { dateRanges } : {}),
    ...(topValues ? { topValues } : {}),
    ...(hasNulls ? { nullRates: profile.nullRates } : {}),
  }
}

function isEmptyProfile(profile: TableProfile): boolean {
  const noDates = !profile.dateRanges || Object.keys(profile.dateRanges).length === 0
  const noTop = !profile.topValues || Object.keys(profile.topValues).length === 0
  const noNulls = !profile.nullRates || Object.keys(profile.nullRates).length === 0
  return noDates && noTop && noNulls
}

function buildStatsSelect(
  temporalCols: WarehouseTable['columns'],
  stringCols: WarehouseTable['columns'],
): string {
  const selects: string[] = ['count(*) as "__n"']
  temporalCols.forEach((col, i) => {
    const id = ident(col.name)
    selects.push(
      `min(${id}) as "__tmin_${i}"`,
      `max(${id}) as "__tmax_${i}"`,
      `count(${id}) as "__tcnt_${i}"`,
    )
  })
  stringCols.forEach((col, i) => {
    const id = ident(col.name)
    selects.push(`approx_count_distinct(${id}) as "__sndv_${i}"`, `count(${id}) as "__scnt_${i}"`)
  })
  return selects.join(', ')
}

function parseStatsRow(
  row: Record<string, unknown>,
  total: number,
  temporalCols: WarehouseTable['columns'],
  stringCols: WarehouseTable['columns'],
) {
  const dateRanges: Record<string, [string, string]> = {}
  const nullRates: Record<string, number> = {}
  const lowCardCols: string[] = []

  temporalCols.forEach((col, i) => {
    const min = formatTemporalBound(row[`__tmin_${i}`])
    const max = formatTemporalBound(row[`__tmax_${i}`])
    if (min !== null && max !== null) dateRanges[col.name] = [min, max]
    const rate = roundNullRate(Number(row[`__tcnt_${i}`] ?? 0), total)
    if (rate >= 0.01) nullRates[col.name] = rate
  })

  stringCols.forEach((col, i) => {
    const ndv = Number(row[`__sndv_${i}`] ?? 0)
    const nonNull = Number(row[`__scnt_${i}`] ?? 0)
    const rate = roundNullRate(nonNull, total)
    if (rate >= 0.01) nullRates[col.name] = rate
    if (nonNull > 0 && ndv >= 1 && ndv <= MAX_LOW_CARDINALITY) lowCardCols.push(col.name)
  })

  return { dateRanges, nullRates, lowCardCols }
}

async function queryTopValues(
  db: Warehouse,
  from: string,
  total: number,
  lowCardCols: readonly string[],
  signal: AbortSignal,
): Promise<Record<string, string[]>> {
  const topValues: Record<string, string[]> = {}
  const sample = sampleClause(total)
  for (let start = 0; start < lowCardCols.length; start += TOP_VALUES_BATCH) {
    if (signal.aborted) break
    const batch = lowCardCols.slice(start, start + TOP_VALUES_BATCH)
    const branches = batch.map((colName) => {
      const colId = ident(colName)
      return `(select ${literal(colName)} as col, cast(${colId} as varchar) as val, count(*) as cnt from ${from}${sample} where ${colId} is not null and length(cast(${colId} as varchar)) <= ${MAX_RAW_VALUE_CHARS} group by 2 order by 3 desc, 2 asc limit ${MAX_TOP_VALUES})`
    })
    const topRes = await db.select(
      branches.join(' union all '),
      batch.length * MAX_TOP_VALUES,
      undefined,
      signal,
    )
    appendTopValueRows(topValues, topRes.rows)
  }
  return topValues
}

function appendTopValueRows(topValues: Record<string, string[]>, rows: readonly Record<string, unknown>[]) {
  for (const topRow of rows) {
    const col = typeof topRow.col === 'string' ? topRow.col : null
    const val = topRow.val === null || topRow.val === undefined ? null : String(topRow.val)
    if (col === null || val === null) continue
    const list = topValues[col] ?? (topValues[col] = [])
    if (list.length < MAX_TOP_VALUES) list.push(val)
  }
}

function assembleProfile(
  dateRanges: Record<string, [string, string]>,
  topValues: Record<string, string[]>,
  nullRates: Record<string, number>,
): TableProfile | null {
  const profile: TableProfile = {}
  if (Object.keys(dateRanges).length > 0) profile.dateRanges = dateRanges
  if (Object.keys(topValues).length > 0) profile.topValues = topValues
  if (Object.keys(nullRates).length > 0) profile.nullRates = nullRates
  return isEmptyProfile(profile) ? null : profile
}

function selectProfileColumns(columns: WarehouseTable['columns']) {
  const temporalCols = columns
    .filter((c) => c.kind === 'date' || c.kind === 'timestamp')
    .slice(0, MAX_TEMPORAL_COLS)
  const stringCols = columns
    .filter((c) => c.kind === 'string' && !SKIP_STRING_COL.test(c.name))
    .slice(0, MAX_STRING_COLS)
  return { temporalCols, stringCols }
}

async function computeTableProfile(
  db: Warehouse,
  table: WarehouseTable,
  signal: AbortSignal,
): Promise<TableProfile | null> {
  const { temporalCols, stringCols } = selectProfileColumns(table.columns)
  if (temporalCols.length === 0 && stringCols.length === 0) return null

  const from = qualified(table.schema, table.table)
  const statsRes = await db.select(
    `select ${buildStatsSelect(temporalCols, stringCols)} from ${from}`,
    1,
    undefined,
    signal,
  )
  const row = statsRes.rows[0]
  const total = Number(row?.__n ?? 0)
  if (!row || !Number.isFinite(total) || total <= 0) return null

  const { dateRanges, nullRates, lowCardCols } = parseStatsRow(row, total, temporalCols, stringCols)
  const topValues = lowCardCols.length > 0 ? await queryTopValues(db, from, total, lowCardCols, signal) : {}
  return assembleProfile(dateRanges, topValues, nullRates)
}

async function nonEmptyMasked(profile: TableProfile | null, mask: MaskSecrets): Promise<TableProfile | null> {
  if (!profile || isEmptyProfile(profile)) return null
  const masked = await maskProfile(profile, mask)
  return isEmptyProfile(masked) ? null : masked
}

async function profileOneTable(
  db: Warehouse,
  meta: MetaDatabase,
  table: WarehouseTable,
  stat: { rowCount: number; revision: number } | undefined,
  mask: MaskSecrets,
  secretFingerprint: string | null,
): Promise<TableProfile | null> {
  if (stat?.rowCount === 0) return null
  const ref = `profile:${table.schema}.${table.table}`
  const cacheKey =
    stat && secretFingerprint !== null
      ? profileCacheKey(stat.revision, table.columns, secretFingerprint)
      : null
  const cached = cacheKey ? meta.widgetCache.cachedJson(ref, cacheKey) : undefined
  if (cached) return nonEmptyMasked(cached.result as TableProfile | null, mask)

  const started = performance.now()
  try {
    const raw = await computeTableProfile(db, table, AbortSignal.timeout(PROFILE_TIMEOUT_MS))
    const masked = await nonEmptyMasked(raw, mask)
    if (cacheKey) {
      meta.widgetCache.saveJson({
        ref,
        key: cacheKey,
        result: masked,
        computedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
      })
    }
    return masked
  } catch {
    return null
  }
}

export async function tableProfiles(
  db: Warehouse,
  meta: MetaDatabase,
  tables: readonly WarehouseTable[],
  mask: MaskSecrets,
  maskFingerprint?: () => Promise<string>,
): Promise<Map<string, TableProfile>> {
  const secretFingerprint = maskFingerprint ? await maskFingerprint().catch(() => null) : ''
  const statsByName = new Map(meta.tables.tables().map((entry) => [entry.name, entry]))
  const results = new Map<string, TableProfile>()
  await mapBounded(tables, PROFILE_CONCURRENCY, async (table) => {
    const name = `${table.schema}.${table.table}`
    const profile = await profileOneTable(db, meta, table, statsByName.get(name), mask, secretFingerprint)
    if (profile) results.set(name, profile)
  })
  return results
}
