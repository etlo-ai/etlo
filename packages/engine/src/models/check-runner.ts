import { errorMessage } from '@etlo/connector-sdk'
import { bindCheckThis, stagedModelName } from '../db/model-staging.ts'
import { astTableDependenciesFromParsed } from '../db/sql-ast.ts'
import { ident, literal, qualified } from '../db/sql.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { DASHBOARD_QUERY_CONCURRENCY, mapBounded } from '../shared/concurrency.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import type {
  AcceptedCheckValue,
  ModelCheck,
  ModelCheckHealth,
  ModelCheckOutcome,
} from '../shared/model-checks.ts'

const MAX_CHECK_SAMPLE_ROWS = 3

const REDACTION_FAILED_MESSAGE =
  'Check failed (details hidden because workspace secrets could not be read for redaction)'

function sqlValueLiteral(value: AcceptedCheckValue): string {
  if (typeof value === 'string') return literal(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

function compileCheckSql(modelName: string, check: ModelCheck): string {
  const staged = qualified('models', stagedModelName(modelName))
  switch (check.kind) {
    case 'unique': {
      const cols = check.columns.map(ident).join(', ')
      const alias = check.columns.includes('duplicate_count') ? '_duplicate_count' : 'duplicate_count'
      return `select ${cols}, count(*) as ${ident(alias)} from ${staged} group by ${cols} having count(*) > 1`
    }
    case 'not_null': {
      const condition = check.columns.map((column) => `${ident(column)} is null`).join(' or ')
      return `select * from ${staged} where ${condition}`
    }
    case 'accepted_values': {
      const col = ident(check.column)
      const list = check.values.map(sqlValueLiteral).join(', ')
      return `select * from ${staged} where ${col} is not null and ${col} not in (${list})`
    }
    case 'sql':
      return bindCheckThis(check.sql, modelName)
  }
}

async function sqlCheckReadsStaged(db: Warehouse, query: string, modelName: string): Promise<boolean> {
  const parsed = await db.parseSqlAst(query)
  if (parsed.kind !== 'parsed') return false
  const target = `models.${stagedModelName(modelName)}`.toLowerCase()
  const deps = await astTableDependenciesFromParsed(db, query, parsed, [target])
  return deps.includes(target)
}

async function runOneCheck(db: Warehouse, modelName: string, check: ModelCheck): Promise<ModelCheckOutcome> {
  const started = performance.now()
  const query = compileCheckSql(modelName, check)
  try {
    const sample = await db.select(query, MAX_CHECK_SAMPLE_ROWS)
    if (check.kind === 'sql' && !(await sqlCheckReadsStaged(db, query, modelName))) {
      return {
        id: check.id,
        kind: check.kind,
        onFail: check.onFail,
        status: 'error',
        error: 'SQL check must query {{this}} (not only mention it in a comment or string)',
        durationMs: Math.round(performance.now() - started),
      }
    }
    if (sample.rows.length === 0) {
      return {
        id: check.id,
        kind: check.kind,
        onFail: check.onFail,
        status: 'passed',
        durationMs: Math.round(performance.now() - started),
      }
    }
    const offendingCount = sample.truncated
      ? await countOffendingRows(db, query, sample.rows.length)
      : sample.rows.length
    return {
      id: check.id,
      kind: check.kind,
      onFail: check.onFail,
      status: 'failed',
      offendingCount,
      sampleRows: sample.rows,
      samplesHidden: false,
      durationMs: Math.round(performance.now() - started),
    }
  } catch (caught) {
    return {
      id: check.id,
      kind: check.kind,
      onFail: check.onFail,
      status: 'error',
      error: errorMessage(caught),
      durationMs: Math.round(performance.now() - started),
    }
  }
}

async function countOffendingRows(db: Warehouse, query: string, floor: number): Promise<number> {
  const counted = await db.select(`select count(*) as n from (${query}\n) as _etlo_check`, 1)
  const raw = counted.rows[0]?.n
  const total = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(total) ? Math.max(floor, total) : floor
}

function collectValues(value: unknown, out: string[], includeNumbers: boolean) {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (includeNumbers && (typeof value === 'number' || typeof value === 'bigint')) {
    out.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectValues(item, out, includeNumbers)
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) collectValues(child, out, includeNumbers)
  }
}

function replaceValues(value: unknown, next: () => string, includeNumbers: boolean): unknown {
  if (typeof value === 'string') return next()
  if (includeNumbers && (typeof value === 'number' || typeof value === 'bigint')) {
    const raw = String(value)
    const masked = next()
    return masked === raw ? value : masked
  }
  if (Array.isArray(value)) return value.map((item) => replaceValues(item, next, includeNumbers))
  if (typeof value === 'object' && value !== null) {
    const copy: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) copy[key] = replaceValues(child, next, includeNumbers)
    return copy
  }
  return value
}

export async function maskCheckDefinitions(
  checks: readonly ModelCheck[],
  mask: MaskSecrets,
): Promise<ModelCheck[]> {
  if (checks.length === 0) return []
  const texts: string[] = []
  collectValues(checks, texts, false)
  if (texts.length === 0) return [...checks]
  let masked: string[]
  try {
    masked = await mask(texts)
  } catch {
    return checks.map((check): ModelCheck => {
      if (check.kind === 'sql') {
        return { ...check, sql: '[hidden]', ...(check.description ? { description: '[hidden]' } : {}) }
      }
      if (check.kind === 'accepted_values') return { ...check, values: check.values.map(() => '[hidden]') }
      return check
    })
  }
  let at = 0
  const take = () => masked[at++] ?? ''
  return replaceValues(checks, take, false) as ModelCheck[]
}

async function maskOutcomes(outcomes: ModelCheckOutcome[], mask: MaskSecrets): Promise<ModelCheckOutcome[]> {
  const texts: string[] = []
  for (const outcome of outcomes) {
    if (outcome.status === 'error') texts.push(outcome.error)
    if (outcome.status === 'failed') collectValues(outcome.sampleRows, texts, true)
  }
  if (texts.length === 0) return outcomes
  let masked: string[]
  try {
    masked = await mask(texts)
  } catch {
    return outcomes.map((outcome): ModelCheckOutcome => {
      switch (outcome.status) {
        case 'passed':
          return outcome
        case 'error':
          return { ...outcome, error: REDACTION_FAILED_MESSAGE }
        case 'failed':
          return { ...outcome, sampleRows: [], samplesHidden: true }
      }
    })
  }
  let at = 0
  const take = () => masked[at++] ?? ''
  return outcomes.map((outcome): ModelCheckOutcome => {
    switch (outcome.status) {
      case 'passed':
        return outcome
      case 'error':
        return { ...outcome, error: take() }
      case 'failed':
        return {
          ...outcome,
          sampleRows: outcome.sampleRows.map(
            (row) => replaceValues(row, take, true) as Record<string, unknown>,
          ),
        }
    }
  })
}

function checkHealthOf(outcomes: readonly ModelCheckOutcome[]): ModelCheckHealth {
  if (outcomes.length === 0) return 'none'
  if (outcomes.some((outcome) => outcome.onFail === 'block' && outcome.status !== 'passed')) return 'blocked'
  if (outcomes.some((outcome) => outcome.onFail === 'warn' && outcome.status !== 'passed')) return 'warning'
  return 'passing'
}

export async function runModelChecks(
  db: Warehouse,
  modelName: string,
  checks: readonly ModelCheck[],
  mask: MaskSecrets,
): Promise<{ status: ModelCheckHealth; outcomes: ModelCheckOutcome[]; durationMs: number }> {
  const started = performance.now()
  const raw = await mapBounded(checks, DASHBOARD_QUERY_CONCURRENCY, (check) =>
    runOneCheck(db, modelName, check),
  )
  const outcomes = await maskOutcomes(raw, mask)
  return {
    status: checkHealthOf(outcomes),
    outcomes,
    durationMs: Math.round(performance.now() - started),
  }
}

export function formatOffendingCount(count: number): string {
  return count === 1 ? '1 offending row' : `${count} offending rows`
}

function describeFailedOutcome(outcome: ModelCheckOutcome): string {
  switch (outcome.status) {
    case 'passed':
      return `${outcome.id} (${outcome.kind}) passed`
    case 'error':
      return `${outcome.id} (${outcome.kind}) errored: ${outcome.error}`
    case 'failed': {
      const samples =
        outcome.sampleRows.length > 0 ? `; sample rows: ${JSON.stringify(outcome.sampleRows)}` : ''
      return `${outcome.id} (${outcome.kind}) failed with ${formatOffendingCount(outcome.offendingCount)}${samples}`
    }
  }
}

export function formatBlockingFailure(modelName: string, outcomes: readonly ModelCheckOutcome[]): string {
  const blocked = outcomes.filter((outcome) => outcome.onFail === 'block' && outcome.status !== 'passed')
  const details = blocked.map(describeFailedOutcome).join('; ')
  return `Model "${modelName}" failed blocking checks: ${details}. Fix the model SQL or upstream data, then rebuild.`
}
