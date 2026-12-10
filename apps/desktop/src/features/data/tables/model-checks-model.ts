import type {
  ModelCheck,
  ModelCheckHealth,
  ModelCheckOutcome,
  ModelChecksDetail,
  ModelStatus,
} from '~/lib/engine'

export const MAX_DISPLAY_SAMPLE_ROWS = 3

export type CheckHealthBadgeInfo = {
  label: string
  tone: 'ok' | 'warning' | 'failed'
}

export function modelNameOf(table: string): string | null {
  return table.startsWith('models.') ? table.slice('models.'.length) : null
}

export function checkHealthBadgeInfo(status: ModelCheckHealth): CheckHealthBadgeInfo | null {
  switch (status) {
    case 'none':
      return null
    case 'passing':
      return { label: 'Passing', tone: 'ok' }
    case 'warning':
      return { label: 'Warning', tone: 'warning' }
    case 'blocked':
      return { label: 'Blocked', tone: 'failed' }
  }
}

export function modelNeedsFix(
  status: Pick<ModelStatus, 'error' | 'checkStatus'> | undefined,
  detail?: Pick<ModelChecksDetail, 'status' | 'sidecarError' | 'checks'>,
): boolean {
  if (
    status &&
    (status.error !== null || status.checkStatus === 'blocked' || status.checkStatus === 'warning')
  ) {
    return true
  }
  if (!detail) return false
  if (detail.sidecarError !== null) return true
  if (detail.status === 'blocked' || detail.status === 'warning') return true
  return detail.checks.some((check) => check.status !== 'passed')
}

export function checkDefinitionSummary(check: ModelCheck): string {
  switch (check.kind) {
    case 'unique':
      return `unique(${check.columns.join(', ')})`
    case 'not_null':
      return `not_null(${check.columns.join(', ')})`
    case 'accepted_values':
      return `${check.column} in [${check.values.map(String).join(', ')}]`
    case 'sql':
      return check.sql.replace(/\s+/g, ' ').trim()
  }
}

const listed = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' })
const either = new Intl.ListFormat('en', { style: 'long', type: 'disjunction' })

function allowedValues(values: readonly unknown[]): string {
  return values.length <= 3 ? values.map(String).join(', ') : `the ${values.length} allowed values`
}

function rowsHave(count: number) {
  return count === 1 ? '1 row has' : `${count} rows have`
}

function checkStatement(check: ModelCheck): string {
  switch (check.kind) {
    case 'unique':
      return check.columns.length === 1
        ? `${check.columns[0]} is unique`
        : `${listed.format(check.columns)} are unique together`
    case 'not_null':
      return check.columns.length === 1
        ? `${check.columns[0]} is never empty`
        : `${listed.format(check.columns)} are never empty`
    case 'accepted_values':
      return `${check.column} is one of ${allowedValues(check.values)}`
    case 'sql':
      return check.description ?? `the ${check.id} check holds`
  }
}

function failedSentence(check: ModelCheck, count: number): string {
  switch (check.kind) {
    case 'unique': {
      const what =
        check.columns.length === 1
          ? `${check.columns[0]} value`
          : `${listed.format(check.columns)} combination`
      return count === 1 ? `1 ${what} appears more than once` : `${count} ${what}s appear more than once`
    }
    case 'not_null':
      return `${rowsHave(count)} no ${either.format(check.columns)}`
    case 'accepted_values':
      return `${rowsHave(count)} a ${check.column} outside ${allowedValues(check.values)}`
    case 'sql': {
      const rows = count === 1 ? '1 row breaks' : `${count} rows break`
      return check.description ? `${rows}: ${check.description}` : `${rows} the ${check.id} check`
    }
  }
}

export function checkFinding(outcome: ModelCheckOutcome, definition: ModelCheck | undefined): string {
  switch (outcome.status) {
    case 'passed':
      return definition ? checkStatement(definition) : `${outcome.id} passes`
    case 'failed':
      return definition
        ? failedSentence(definition, outcome.offendingCount)
        : `${outcome.id}: ${formatOffendingCount(outcome.offendingCount)}`
    case 'error':
      return `The ${outcome.id} check couldn't run`
  }
}

export function formatOffendingCount(count: number): string {
  return count === 1 ? '1 offending row' : `${count} offending rows`
}

export function sampleRowColumns(rows: readonly Record<string, unknown>[]): string[] {
  const columns: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (seen.has(key)) continue
      seen.add(key)
      columns.push(key)
    }
  }
  return columns
}

export function formatSampleCell(value: unknown): string {
  if (value === null) return 'NULL'
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

export interface ModelProblem {
  tone: 'warning' | 'failed'
  label: 'Failed' | 'Blocked' | 'Warning'
  summary: string
  detail: string | null
}

function findings(
  checks: Pick<ModelChecksDetail, 'checks' | 'definitions'> | undefined,
  onFail: ModelCheck['onFail'],
  unknown: string,
): string {
  const failing = (checks?.checks ?? []).filter(
    (outcome) => outcome.onFail === onFail && outcome.status !== 'passed',
  )
  const [first] = failing
  if (!first) return unknown
  const more = failing.length - 1
  const finding = checkFinding(
    first,
    checks?.definitions.find((check) => check.id === first.id),
  )
  return more === 0 ? finding : `${finding}, and ${more} more`
}

export type CheckOutcomeBucket = 'failed' | 'warning' | 'passed'

export interface ChecksSummary {
  total: number
  passed: number
  warnings: number
  failed: number
  totalDurationMs: number
}

export function checkOutcomeBucket(outcome: ModelCheckOutcome): CheckOutcomeBucket {
  if (outcome.status === 'passed') return 'passed'
  if (outcome.status === 'failed' && outcome.onFail === 'warn') return 'warning'
  return 'failed'
}

export function summarizeChecks(detail: Pick<ModelChecksDetail, 'checks'>): ChecksSummary {
  let passed = 0
  let warnings = 0
  let failed = 0
  let totalDurationMs = 0
  for (const outcome of detail.checks) {
    totalDurationMs += outcome.durationMs
    const bucket = checkOutcomeBucket(outcome)
    if (bucket === 'passed') passed += 1
    else if (bucket === 'warning') warnings += 1
    else failed += 1
  }
  return { total: detail.checks.length, passed, warnings, failed, totalDurationMs }
}

export function modelProblem(
  status: Pick<ModelStatus, 'name' | 'error' | 'checkStatus' | 'heldLive'>,
  checks: Pick<ModelChecksDetail, 'sidecarError' | 'checks' | 'definitions'> | undefined,
): ModelProblem | null {
  if (checks?.sidecarError) {
    return {
      tone: 'failed',
      label: 'Blocked',
      summary: `Its checks file, models/${status.name}.json, can't be read`,
      detail: checks.sidecarError,
    }
  }
  if (status.checkStatus === 'blocked') {
    const held = status.heldLive ? ' · showing the last passing build' : ''
    return {
      tone: 'failed',
      label: 'Blocked',
      summary: `${findings(checks, 'block', 'A blocking check failed')}${held}`,
      detail: status.error,
    }
  }
  if (status.error) {
    const firstLine = status.error.split('\n')[0] ?? status.error
    return { tone: 'failed', label: 'Failed', summary: firstLine, detail: status.error }
  }
  if (status.checkStatus === 'warning') {
    return {
      tone: 'warning',
      label: 'Warning',
      summary: findings(checks, 'warn', 'A warning check found rows'),
      detail: null,
    }
  }
  return null
}
