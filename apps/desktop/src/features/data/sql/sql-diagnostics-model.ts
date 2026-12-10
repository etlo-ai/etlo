import type { QueryProfileOperator, QueryProfileSummary, SqlLintWarning } from '@etlo/engine'
import { formatBytes } from '~/lib/format'

const COMPACT_ROW_THRESHOLD = 100_000
const TOP_OPERATOR_LIMIT = 3

const integerFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const compactRowFormat = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
})

export type RowGroupPruningState =
  | { kind: 'none' }
  | {
      kind: 'measured'
      scanned: number
      total: number
      scannedPct: number
      prunedPct: number
      label: string
      unpruned: boolean
    }

type ProfileAlertKind = 'spill' | 'no-pruning' | 'row-amplification'

export interface ProfileAlert {
  kind: ProfileAlertKind
  tone: 'destructive' | 'warning'
  label: string
  summary: string
}

export function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0 ms'
  if (durationMs < 1) return '<1 ms'
  if (durationMs < 10) return `${Math.round(durationMs * 10) / 10} ms`
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`
  return `${Math.round((durationMs / 1000) * 100) / 100} s`
}

export function formatRowCount(rows: number): string {
  if (!Number.isFinite(rows) || rows <= 0) return '0'
  const rounded = Math.round(rows)
  if (rounded >= COMPACT_ROW_THRESHOLD) return compactRowFormat.format(rounded)
  return integerFormat.format(rounded)
}

export function formatRowGroupPruning(rowGroupsScanned: number, totalRowGroups: number): string {
  if (!Number.isFinite(totalRowGroups) || totalRowGroups <= 0) return '0 / 0'
  const total = Math.round(totalRowGroups)
  const rawScanned = Number.isFinite(rowGroupsScanned) ? rowGroupsScanned : 0
  const scanned = Math.max(0, Math.min(Math.round(rawScanned), total))
  const prunedPct = Math.round(((total - scanned) / total) * 100)
  return `${scanned} / ${total} (${prunedPct}% pruned)`
}

export function describeRowGroupPruning(
  profile: Pick<QueryProfileSummary, 'rowGroupsScanned' | 'totalRowGroups' | 'zeroRowGroupPruning'>,
): RowGroupPruningState {
  if (!Number.isFinite(profile.totalRowGroups) || profile.totalRowGroups <= 0) {
    return { kind: 'none' }
  }
  const total = Math.round(profile.totalRowGroups)
  const rawScanned = Number.isFinite(profile.rowGroupsScanned) ? profile.rowGroupsScanned : 0
  const scanned = Math.max(0, Math.min(Math.round(rawScanned), total))
  const scannedPct = Math.round((scanned / total) * 100)
  const prunedPct = Math.round(((total - scanned) / total) * 100)
  return {
    kind: 'measured',
    scanned,
    total,
    scannedPct,
    prunedPct,
    label: formatRowGroupPruning(scanned, total),
    unpruned: profile.zeroRowGroupPruning,
  }
}

export function formatOperatorShare(pctOfTotal: number): string {
  if (!Number.isFinite(pctOfTotal) || pctOfTotal <= 0) return '0%'
  const clamped = Math.min(100, pctOfTotal)
  if (clamped < 1) return '<1%'
  return `${Math.round(clamped * 10) / 10}%`
}

export function operatorDisplayName(operator: Pick<QueryProfileOperator, 'name' | 'type'>): string {
  const name = operator.name.trim()
  if (name !== '') return name
  const type = operator.type.trim()
  return type !== '' ? type : 'OPERATOR'
}

export function topProfileOperators(
  profile: Pick<QueryProfileSummary, 'topOperators'>,
  limit = TOP_OPERATOR_LIMIT,
): QueryProfileOperator[] {
  if (limit <= 0) return []
  return [...profile.topOperators]
    .sort((a, b) => b.pctOfTotal - a.pctOfTotal || b.timingMs - a.timingMs)
    .slice(0, limit)
}

export function hasProfileAlerts(
  profile: Pick<QueryProfileSummary, 'spilledToDisk' | 'zeroRowGroupPruning' | 'highRowAmplification'>,
): boolean {
  return profile.spilledToDisk || profile.zeroRowGroupPruning || profile.highRowAmplification
}

function spillAlert(profile: QueryProfileSummary): ProfileAlert {
  const label =
    profile.spilledBytes > 0 ? `Spilled ${formatBytes(profile.spilledBytes)} to disk` : 'Spilled to disk'
  const tempNote =
    profile.peakTempDirBytes > 0 ? ` Peak temp storage reached ${formatBytes(profile.peakTempDirBytes)}.` : ''
  return {
    kind: 'spill',
    tone: 'destructive',
    label,
    summary: `Execution exceeded buffer memory and spilled intermediate data to disk.${tempNote}`,
  }
}

function amplificationAlert(profile: QueryProfileSummary): ProfileAlert {
  const ratio =
    profile.rowsScanned > 0 ? Math.round((profile.intermediateRows / profile.rowsScanned) * 10) / 10 : 0
  const label = ratio > 0 ? `Row amplification (${ratio}x)` : 'High row amplification'
  return {
    kind: 'row-amplification',
    tone: 'warning',
    label,
    summary: `Intermediate operators produced ${formatRowCount(profile.intermediateRows)} rows from ${formatRowCount(profile.rowsScanned)} scanned.`,
  }
}

export function profileAlerts(profile: QueryProfileSummary): ProfileAlert[] {
  const alerts: ProfileAlert[] = []
  if (profile.spilledToDisk) alerts.push(spillAlert(profile))
  if (profile.zeroRowGroupPruning) {
    alerts.push({
      kind: 'no-pruning',
      tone: 'warning',
      label: 'Full scan (0% pruned)',
      summary: `Scanned all ${integerFormat.format(profile.totalRowGroups)} row groups without pruning.`,
    })
  }
  if (profile.highRowAmplification) alerts.push(amplificationAlert(profile))
  return alerts
}

export type QueryProfileState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; profile: QueryProfileSummary; refreshing: boolean }
  | { kind: 'error'; message: string }

export function isProfileLoading(state: QueryProfileState): boolean {
  return state.kind === 'loading' || (state.kind === 'ready' && state.refreshing)
}

export function formatWarningCount(count: number): string {
  return count === 1 ? '1 suggestion' : `${count} suggestions`
}

export function hasDiagnosticsContent(
  warnings: readonly SqlLintWarning[],
  profileState: QueryProfileState,
): boolean {
  return warnings.length > 0 || profileState.kind === 'loading' || profileState.kind === 'ready'
}

export function deriveProfileDiagnostics(input: {
  sql: string
  profiledSql: string | undefined
  profile: QueryProfileSummary | null | undefined
  isPending: boolean
  error: Error | null
}): QueryProfileState {
  const trimmed = input.sql.trim()
  if (trimmed === '' || input.profiledSql !== trimmed) return { kind: 'idle' }
  if (input.error) return { kind: 'error', message: input.error.message }
  if (input.profile) return { kind: 'ready', profile: input.profile, refreshing: input.isPending }
  if (input.isPending) return { kind: 'loading' }
  return { kind: 'idle' }
}
