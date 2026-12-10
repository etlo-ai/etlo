import { redact } from '@etlo/connector-sdk'
import { stripTrailingSemicolons, wrapSqlExpr } from '../db/sql.ts'
import type { ColumnKind, QueryResult } from '../shared/types.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import { redactQueryProfile, summarizeAnalyzedPlan, type QueryProfileSummary } from './query-profile.ts'

export interface QueryEquivalenceEnv {
  validateReadOnly(sql: string): Promise<void>
  select(sql: string, maxRows: number): Promise<QueryResult & { truncated: boolean }>
  explainAnalyzeJson(sql: string, timeoutMs: number): Promise<string | null>
  mask: MaskSecrets
}

export interface QueryRewriteOptions {
  exact?: boolean
  benchmarkRuns?: number
  benchmarkBudgetMs?: number
  perRunTimeoutMs?: number
}

interface QueryColumnSchema {
  name: string
  type: string
  kind: ColumnKind
}

type QueryRewriteBenchmark =
  | {
      kind: 'measured'
      original: QueryProfileSummary
      candidate: QueryProfileSummary
      speedup: number | null
      rowGroupsSaved: number
    }
  | { kind: 'unavailable' }

export type QueryRewriteVerification =
  | {
      equivalent: true
      rowCount: number
      exactChecked: boolean
      benchmark: QueryRewriteBenchmark
    }
  | {
      equivalent: false
      reason: 'schema-mismatch'
      originalColumns: QueryColumnSchema[]
      candidateColumns: QueryColumnSchema[]
    }
  | {
      equivalent: false
      reason: 'rows-differ'
      originalRows: number
      candidateRows: number
    }

interface MultisetFingerprint {
  rows: number
  hashSum: string
  hashXor: string
}

const EXACT_ROW_LIMIT = 100_000
const DEFAULT_BENCHMARK_RUNS = 3
const DEFAULT_BENCHMARK_BUDGET_MS = 8_000
const DEFAULT_PER_RUN_TIMEOUT_MS = 4_000
const MIN_RUN_TIMEOUT_MS = 100
const FLOAT64_TYPES = new Set(['DOUBLE', 'FLOAT8'])
const FLOAT32_TYPES = new Set(['FLOAT', 'REAL', 'FLOAT4'])

interface FloatTolerance {
  rel: string
  abs: string
}

function floatToleranceFor(
  left: QueryColumnSchema | undefined,
  right: QueryColumnSchema | undefined,
): FloatTolerance | null {
  const types = [left?.type.trim().toUpperCase() ?? '', right?.type.trim().toUpperCase() ?? '']
  if (types.some((type) => FLOAT32_TYPES.has(type))) return { rel: '1e-5', abs: '1e-6' }
  if (types.some((type) => FLOAT64_TYPES.has(type))) return { rel: '1e-11', abs: '1e-12' }
  return null
}

function columnMatchExpr(index: number, tolerance: FloatTolerance | null): string {
  const a = `_a._c${index}`
  const b = `_b._c${index}`
  if (tolerance === null) return `(${a} is not distinct from ${b})`
  const ad = `${a}::double`
  const bd = `${b}::double`
  return `(
    (${a} is null and ${b} is null)
    or (
      ${a} is not null and ${b} is not null and (
        (isnan(${ad}) and isnan(${bd}))
        or (isinf(${ad}) and isinf(${bd}) and ${ad} = ${bd})
        or (
          isfinite(${ad}) and isfinite(${bd})
          and abs(${ad} - ${bd}) <= greatest(${tolerance.abs}::double, ${tolerance.rel}::double * greatest(abs(${ad}), abs(${bd})))
        )
      )
    )
  )`
}

async function floatTolerantMultisetsMatch(
  env: QueryEquivalenceEnv,
  originalSql: string,
  candidateSql: string,
  tolerances: readonly (FloatTolerance | null)[],
): Promise<boolean> {
  if (tolerances.length === 0) return true
  const cols = tolerances.map((_, index) => `_c${index}`).join(', ')
  const exactOrder = tolerances
    .map((tol, index) => (tol === null ? `_c${index} nulls last` : null))
    .filter((entry): entry is string => entry !== null)
  const floatOrder = tolerances
    .map((tol, index) => (tol !== null ? `_c${index} nulls last` : null))
    .filter((entry): entry is string => entry !== null)
  const orderBy = [...exactOrder, ...floatOrder].join(', ')
  const matchExpr = tolerances.map((tol, index) => columnMatchExpr(index, tol)).join(' and ')
  const sql = `
    with _a as (
      select ${cols}, row_number() over (order by ${orderBy}) as _rn
      from ${wrapSqlExpr(originalSql)} as _o(${cols})
    ),
    _b as (
      select ${cols}, row_number() over (order by ${orderBy}) as _rn
      from ${wrapSqlExpr(candidateSql)} as _c(${cols})
    )
    select exists(
      select 1
      from _a full outer join _b using (_rn)
      where _a._rn is null or _b._rn is null or not (${matchExpr})
    ) as differs
  `
  try {
    const result = await env.select(sql, 1)
    return result.rows[0]?.differs !== true
  } catch {
    return false
  }
}

async function prepareReadOnlySql(env: QueryEquivalenceEnv, sql: string): Promise<string> {
  const clean = stripTrailingSemicolons(sql).trim()
  await env.validateReadOnly(clean)
  return clean
}

async function redactColumnSchemas(
  columns: readonly QueryColumnSchema[],
  mask: MaskSecrets,
): Promise<QueryColumnSchema[]> {
  if (columns.length === 0) return []
  const texts = columns.flatMap((column) => [column.name, column.type])
  const masked = await mask(texts)
  if (masked.length < texts.length) {
    throw new Error('Could not mask schema metadata; check workspace secret permissions and retry.')
  }
  return columns.map((column, index) => ({
    ...column,
    name: redact(masked[index * 2] ?? '', {}),
    type: redact(masked[index * 2 + 1] ?? '', {}),
  }))
}

async function readSchema(env: QueryEquivalenceEnv, cleanSql: string): Promise<QueryColumnSchema[]> {
  const result = await env.select(`select * from ${wrapSqlExpr(cleanSql)} as _etlo_schema limit 0`, 0)
  return result.columns
}

function schemasMatch(a: readonly QueryColumnSchema[], b: readonly QueryColumnSchema[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]
    const right = b[i]
    if (!left || !right || left.name !== right.name || left.kind !== right.kind) return false
  }
  return true
}

async function readFingerprint(env: QueryEquivalenceEnv, cleanSql: string): Promise<MultisetFingerprint> {
  const sql = `select count(*)::bigint as n, coalesce(sum(hash(t)::hugeint), 0::hugeint)::varchar as h_sum, coalesce(bit_xor(hash(t)), 0::ubigint)::varchar as h_xor from ${wrapSqlExpr(cleanSql)} as t`
  const result = await env.select(sql, 1)
  const row = result.rows[0]
  return {
    rows: Number(row?.n ?? 0),
    hashSum: String(row?.h_sum ?? '0'),
    hashXor: String(row?.h_xor ?? '0'),
  }
}

async function exactMultisetsMatch(
  env: QueryEquivalenceEnv,
  originalSql: string,
  candidateSql: string,
  columnCount: number,
): Promise<boolean> {
  if (columnCount === 0) return true
  const cols = Array.from({ length: columnCount }, (_, index) => `_c${index}`).join(', ')
  const sql = `
    with _a as (
      select ${cols}, count(*)::bigint as _n
      from ${wrapSqlExpr(originalSql)} as _o(${cols})
      group by all
    ),
    _b as (
      select ${cols}, count(*)::bigint as _n
      from ${wrapSqlExpr(candidateSql)} as _c(${cols})
      group by all
    )
    select (
      exists(select * from _a except select * from _b)
      or exists(select * from _b except select * from _a)
    ) as differs
  `
  const result = await env.select(sql, 1)
  return result.rows[0]?.differs !== true
}

function medianProfile(profiles: readonly QueryProfileSummary[]): QueryProfileSummary | null {
  if (profiles.length === 0) return null
  const sorted = [...profiles].sort((a, b) => a.totalTimeMs - b.totalTimeMs)
  return sorted[Math.floor(sorted.length / 2)] ?? null
}

async function analyzeOnce(
  env: QueryEquivalenceEnv,
  sql: string,
  deadlineMs: number,
  perRunTimeoutMs: number,
): Promise<QueryProfileSummary | null> {
  const remaining = deadlineMs - Date.now()
  if (remaining <= 0) return null
  const timeoutMs = Math.max(MIN_RUN_TIMEOUT_MS, Math.min(perRunTimeoutMs, remaining))
  try {
    const planJson = await env.explainAnalyzeJson(sql, timeoutMs)
    return planJson === null ? null : summarizeAnalyzedPlan(planJson)
  } catch {
    return null
  }
}

async function benchmarkPair(
  env: QueryEquivalenceEnv,
  originalSql: string,
  candidateSql: string,
  options: QueryRewriteOptions,
): Promise<QueryRewriteBenchmark> {
  const runs = options.benchmarkRuns ?? DEFAULT_BENCHMARK_RUNS
  if (runs <= 0) return { kind: 'unavailable' }
  const budgetMs = options.benchmarkBudgetMs ?? DEFAULT_BENCHMARK_BUDGET_MS
  const perRunTimeoutMs = options.perRunTimeoutMs ?? DEFAULT_PER_RUN_TIMEOUT_MS
  const deadlineMs = Date.now() + budgetMs
  await analyzeOnce(env, originalSql, deadlineMs, perRunTimeoutMs)
  await analyzeOnce(env, candidateSql, deadlineMs, perRunTimeoutMs)
  const originalSamples: QueryProfileSummary[] = []
  const candidateSamples: QueryProfileSummary[] = []
  for (let round = 0; round < runs; round++) {
    if (Date.now() >= deadlineMs) break
    const pair =
      round % 2 === 0
        ? [
            { sql: originalSql, out: originalSamples },
            { sql: candidateSql, out: candidateSamples },
          ]
        : [
            { sql: candidateSql, out: candidateSamples },
            { sql: originalSql, out: originalSamples },
          ]
    for (const step of pair) {
      const sample = await analyzeOnce(env, step.sql, deadlineMs, perRunTimeoutMs)
      if (sample !== null) step.out.push(sample)
    }
  }
  return finalizeBenchmark(originalSamples, candidateSamples, env.mask)
}

async function finalizeBenchmark(
  originalSamples: readonly QueryProfileSummary[],
  candidateSamples: readonly QueryProfileSummary[],
  mask: MaskSecrets,
): Promise<QueryRewriteBenchmark> {
  const rawOriginal = medianProfile(originalSamples)
  const rawCandidate = medianProfile(candidateSamples)
  const [original, candidate] = await Promise.all([
    rawOriginal ? redactQueryProfile(rawOriginal, mask) : Promise.resolve(null),
    rawCandidate ? redactQueryProfile(rawCandidate, mask) : Promise.resolve(null),
  ])
  if (original === null || candidate === null) return { kind: 'unavailable' }
  const speedup =
    candidate.totalTimeMs > 0 ? Math.round((original.totalTimeMs / candidate.totalTimeMs) * 100) / 100 : null
  return {
    kind: 'measured',
    original,
    candidate,
    speedup,
    rowGroupsSaved: original.rowGroupsScanned - candidate.rowGroupsScanned,
  }
}

async function matchesWithFloatTolerance(
  env: QueryEquivalenceEnv,
  cleanOriginal: string,
  cleanCandidate: string,
  originalColumns: readonly QueryColumnSchema[],
  candidateColumns: readonly QueryColumnSchema[],
  rowCount: number,
): Promise<boolean> {
  if (rowCount > EXACT_ROW_LIMIT) return false
  const tolerances = originalColumns.map((orig, index) => floatToleranceFor(orig, candidateColumns[index]))
  if (!tolerances.some((tol) => tol !== null)) return false
  return floatTolerantMultisetsMatch(env, cleanOriginal, cleanCandidate, tolerances)
}

async function rowsMatch(
  env: QueryEquivalenceEnv,
  cleanOriginal: string,
  cleanCandidate: string,
  originalColumns: readonly QueryColumnSchema[],
  candidateColumns: readonly QueryColumnSchema[],
  originalFp: MultisetFingerprint,
  candidateFp: MultisetFingerprint,
  options: QueryRewriteOptions,
): Promise<{ matched: true; exactChecked: boolean } | { matched: false }> {
  if (originalFp.rows !== candidateFp.rows) return { matched: false }
  const fpMatched = originalFp.hashSum === candidateFp.hashSum && originalFp.hashXor === candidateFp.hashXor
  if (!fpMatched) {
    const matched = await matchesWithFloatTolerance(
      env,
      cleanOriginal,
      cleanCandidate,
      originalColumns,
      candidateColumns,
      originalFp.rows,
    )
    return matched ? { matched: true, exactChecked: true } : { matched: false }
  }
  const runExact = options.exact ?? originalFp.rows <= EXACT_ROW_LIMIT
  if (!runExact || originalFp.rows === 0) return { matched: true, exactChecked: runExact }
  const matched = await exactMultisetsMatch(env, cleanOriginal, cleanCandidate, originalColumns.length)
  return matched ? { matched: true, exactChecked: true } : { matched: false }
}

export async function verifyQueryRewriteWith(
  env: QueryEquivalenceEnv,
  originalSql: string,
  candidateSql: string,
  options: QueryRewriteOptions = {},
): Promise<QueryRewriteVerification> {
  const [cleanOriginal, cleanCandidate] = await Promise.all([
    prepareReadOnlySql(env, originalSql),
    prepareReadOnlySql(env, candidateSql),
  ])
  const [originalColumns, candidateColumns] = await Promise.all([
    readSchema(env, cleanOriginal),
    readSchema(env, cleanCandidate),
  ])
  if (!schemasMatch(originalColumns, candidateColumns)) {
    const [safeOriginal, safeCandidate] = await Promise.all([
      redactColumnSchemas(originalColumns, env.mask),
      redactColumnSchemas(candidateColumns, env.mask),
    ])
    return {
      equivalent: false,
      reason: 'schema-mismatch',
      originalColumns: safeOriginal,
      candidateColumns: safeCandidate,
    }
  }
  const [originalFp, candidateFp] = await Promise.all([
    readFingerprint(env, cleanOriginal),
    readFingerprint(env, cleanCandidate),
  ])
  const checked = await rowsMatch(
    env,
    cleanOriginal,
    cleanCandidate,
    originalColumns,
    candidateColumns,
    originalFp,
    candidateFp,
    options,
  )
  if (!checked.matched) {
    return {
      equivalent: false,
      reason: 'rows-differ',
      originalRows: originalFp.rows,
      candidateRows: candidateFp.rows,
    }
  }
  const benchmark = await benchmarkPair(env, cleanOriginal, cleanCandidate, options)
  return {
    equivalent: true,
    rowCount: originalFp.rows,
    exactChecked: checked.exactChecked,
    benchmark,
  }
}
