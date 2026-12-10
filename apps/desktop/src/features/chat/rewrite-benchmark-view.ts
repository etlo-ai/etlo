import type { QueryProfileSummary } from '@etlo/engine'
import { formatDurationMs, formatRowCount } from '~/features/data/sql/sql-diagnostics-model'
import type { AgentUIMessage } from '~/lib/engine'
import { plural } from '~/lib/format'

type Part = AgentUIMessage['parts'][number]
export type VerifyRewritePart = Extract<Part, { type: 'tool-verify_query_rewrite' }>

export interface RewriteBenchmarkMetrics {
  beforeTime: string
  afterTime: string
  beforePct: number
  afterPct: number
  beforeMeta: string | null
  afterMeta: string | null
  highlights: string[]
  faster: boolean
  slower: boolean
}

interface RewriteCardBase {
  title: string
  summary: string | null
  originalSql: string | null
  candidateSql: string | null
}

export type RewriteBenchmarkView =
  | (RewriteCardBase & { tone: 'checking'; label: 'Checking' })
  | (RewriteCardBase & { tone: 'stopped'; label: 'Stopped' })
  | (RewriteCardBase & { tone: 'failed'; label: 'Failed'; errorText: string })
  | (RewriteCardBase & { tone: 'differs'; label: string; detail: string })
  | (RewriteCardBase & {
      tone: 'verified'
      badgeTone: 'success' | 'warning' | 'neutral'
      label: string
      metrics: RewriteBenchmarkMetrics | null
    })

const SPEEDUP_FAST_THRESHOLD = 1.1
const SPEEDUP_SLOW_THRESHOLD = 0.9
const MIN_BAR_PCT = 4

function trimmedSql(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function formatMultiplier(ratio: number): string {
  if (ratio >= 100) return `${Math.round(ratio)}`
  if (ratio >= 10) return `${Math.round(ratio * 10) / 10}`
  return `${Math.round(ratio * 100) / 100}`
}

function scanMeta(profile: QueryProfileSummary): string | null {
  if (profile.totalRowGroups > 0) {
    return `${profile.rowGroupsScanned}/${profile.totalRowGroups} rg`
  }
  if (profile.rowsScanned > 0) return `${formatRowCount(profile.rowsScanned)} scanned`
  return null
}

function barPercent(value: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0 || max <= 0) return MIN_BAR_PCT
  return Math.max(MIN_BAR_PCT, Math.min(100, Math.round((value / max) * 100)))
}

function benchmarkHighlights(
  original: QueryProfileSummary,
  candidate: QueryProfileSummary,
  rowGroupsSaved: number,
): string[] {
  const out: string[] = []
  if (rowGroupsSaved > 0) out.push(`${plural(rowGroupsSaved, 'row group')} pruned`)
  if (original.cpuTimeMs >= 10 && candidate.cpuTimeMs < original.cpuTimeMs * 0.85) {
    out.push(`CPU ${formatDurationMs(original.cpuTimeMs)} → ${formatDurationMs(candidate.cpuTimeMs)}`)
  }
  if (original.spilledToDisk && !candidate.spilledToDisk) out.push('eliminated disk spill')
  return out
}

function badgeForSpeedup(speedup: number | null): {
  label: string
  badgeTone: 'success' | 'warning' | 'neutral'
} {
  if (speedup === null || !Number.isFinite(speedup) || speedup <= 0) {
    return { label: 'Equivalent', badgeTone: 'neutral' }
  }
  if (speedup >= SPEEDUP_FAST_THRESHOLD) {
    return { label: `${formatMultiplier(speedup)}× faster`, badgeTone: 'success' }
  }
  if (speedup <= SPEEDUP_SLOW_THRESHOLD) {
    return { label: `${formatMultiplier(1 / speedup)}× slower`, badgeTone: 'warning' }
  }
  return { label: 'Same speed', badgeTone: 'neutral' }
}

function buildMetrics(
  original: QueryProfileSummary,
  candidate: QueryProfileSummary,
  speedup: number | null,
  rowGroupsSaved: number,
): RewriteBenchmarkMetrics {
  const maxTime = Math.max(original.totalTimeMs, candidate.totalTimeMs, 0.001)
  return {
    beforeTime: formatDurationMs(original.totalTimeMs),
    afterTime: formatDurationMs(candidate.totalTimeMs),
    beforePct: barPercent(original.totalTimeMs, maxTime),
    afterPct: barPercent(candidate.totalTimeMs, maxTime),
    beforeMeta: scanMeta(original),
    afterMeta: scanMeta(candidate),
    highlights: benchmarkHighlights(original, candidate, rowGroupsSaved),
    faster: speedup !== null && speedup >= SPEEDUP_FAST_THRESHOLD,
    slower: speedup !== null && speedup <= SPEEDUP_SLOW_THRESHOLD,
  }
}

function mismatchDetail(
  output: Extract<Extract<VerifyRewritePart, { state: 'output-available' }>['output'], { equivalent: false }>,
): { label: string; detail: string } {
  if (output.reason === 'rows-differ') {
    const detail =
      output.originalRows === output.candidateRows
        ? `Same row count (${formatRowCount(output.originalRows)}), differing values`
        : `${formatRowCount(output.originalRows)} rows before vs ${formatRowCount(output.candidateRows)} rows after`
    return { label: 'Rows differ', detail }
  }
  const orig = output.originalColumns.map((col) => col.name).join(', ')
  const cand = output.candidateColumns.map((col) => col.name).join(', ')
  return {
    label: 'Schema mismatch',
    detail: `Columns differ (${orig || 'none'} → ${cand || 'none'})`,
  }
}

function verifiedView(
  base: RewriteCardBase,
  output: Extract<Extract<VerifyRewritePart, { state: 'output-available' }>['output'], { equivalent: true }>,
): RewriteBenchmarkView {
  const matchLabel = output.exactChecked ? 'exact match' : 'fingerprint match'
  const summary = `${plural(output.rowCount, 'row')} · ${matchLabel}`
  if (output.benchmark.kind !== 'measured') {
    return {
      ...base,
      title: 'Verified query rewrite',
      summary,
      tone: 'verified',
      badgeTone: 'success',
      label: 'Equivalent',
      metrics: null,
    }
  }
  const { original, candidate, speedup, rowGroupsSaved } = output.benchmark
  const { label, badgeTone } = badgeForSpeedup(speedup)
  return {
    ...base,
    title: 'Verified query rewrite',
    summary,
    tone: 'verified',
    badgeTone,
    label,
    metrics: buildMetrics(original, candidate, speedup, rowGroupsSaved),
  }
}

export function rewriteBenchmarkView(part: VerifyRewritePart, streaming: boolean): RewriteBenchmarkView {
  const base: RewriteCardBase = {
    title: 'Verifying query rewrite',
    summary: null,
    originalSql: trimmedSql(part.input?.originalSql),
    candidateSql: trimmedSql(part.input?.candidateSql),
  }
  if (part.state === 'output-error') {
    return {
      ...base,
      title: 'Query rewrite check failed',
      tone: 'failed',
      label: 'Failed',
      errorText: part.errorText,
    }
  }
  if (part.state === 'output-available' && !part.preliminary) {
    if (!part.output.equivalent) {
      const { label, detail } = mismatchDetail(part.output)
      return { ...base, title: 'Query rewrite differs', tone: 'differs', label, detail }
    }
    return verifiedView(base, part.output)
  }
  return streaming
    ? { ...base, tone: 'checking', label: 'Checking' }
    : { ...base, tone: 'stopped', label: 'Stopped' }
}
