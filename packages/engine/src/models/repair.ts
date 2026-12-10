import type { ModelCheckOutcome } from '../shared/model-checks.ts'
import { formatOffendingCount } from './check-runner.ts'
import type { StreamStats, SyncStatus } from '../shared/types.ts'

interface UpstreamSyncRun {
  status: SyncStatus
  startedAt: string
  finishedAt: string | null
  records: number
  error: string | null
  streams?: StreamStats[]
}

export interface UpstreamSyncOutcome {
  sourceId: string
  sourceName: string
  runs: UpstreamSyncRun[]
}

export interface ModelRepairInput {
  model: string
  buildError: string | null
  heldLive: boolean
  sidecarError: string | null
  failingChecks: ModelCheckOutcome[]
  upstreamSyncs: UpstreamSyncOutcome[]
}

const MAX_SAMPLE_ROWS = 3

function checkLines(outcome: ModelCheckOutcome): string[] {
  const severity = outcome.onFail === 'block' ? 'blocking' : 'warning'
  if (outcome.status === 'passed') return []
  if (outcome.status === 'error') {
    return [`- ${outcome.id} (${outcome.kind}, ${severity}): errored — ${outcome.error}`]
  }
  const lines = [
    `- ${outcome.id} (${outcome.kind}, ${severity}): failed with ${formatOffendingCount(outcome.offendingCount)}`,
  ]
  const samples = outcome.sampleRows.slice(0, MAX_SAMPLE_ROWS)
  if (samples.length > 0) {
    lines.push(`  Sample rows: ${JSON.stringify(samples)}`)
  }
  return lines
}

function formatStreamFailures(run: UpstreamSyncRun): string {
  const bad = (run.streams ?? []).filter((stream) => stream.status !== 'succeeded')
  if (bad.length === 0) return ''
  return (
    ' — failed streams: ' +
    bad.map((stream) => `${stream.stream} (${stream.error ?? stream.status})`).join('; ')
  )
}

function formatRunLine(run: UpstreamSyncRun): string {
  const finished = run.finishedAt ? `finished ${run.finishedAt}` : `started ${run.startedAt}`
  const rows = `${run.records} records`
  const err = run.error ? ` — ${run.error}` : ''
  return `  - ${run.status} (${finished}, ${rows})${err}${formatStreamFailures(run)}`
}

function upstreamSyncSection(upstreamSyncs: UpstreamSyncOutcome[]): string[] {
  if (upstreamSyncs.length === 0) {
    return ['Recent upstream sync outcomes:', '- No upstream sources detected for this model.']
  }
  const lines = ['Recent upstream sync outcomes:']
  for (const upstream of upstreamSyncs) {
    lines.push(`- ${upstream.sourceName} (${upstream.sourceId}):`)
    if (upstream.runs.length === 0) {
      lines.push('  - No finished syncs recorded.')
    } else {
      for (const run of upstream.runs) lines.push(formatRunLine(run))
    }
  }
  return lines
}

function failureSections(input: ModelRepairInput): string[] {
  const lines: string[] = []
  if (input.sidecarError !== null) {
    lines.push(`Model checks sidecar (models/${input.model}.json) is unreadable:`, input.sidecarError, '')
  }
  if (input.failingChecks.length > 0) {
    lines.push('Failing model checks:')
    for (const outcome of input.failingChecks) lines.push(...checkLines(outcome))
    lines.push('')
  }
  const hasBlockingCheck = input.failingChecks.some((check) => check.onFail === 'block')
  if (input.buildError !== null && input.sidecarError === null && !hasBlockingCheck) {
    lines.push('Model build error:', input.buildError, '')
  }
  return lines
}

function problemOf(input: ModelRepairInput): string {
  if (input.sidecarError !== null) return 'has a checks file Etlo can’t read'
  if (input.failingChecks.some((check) => check.onFail === 'block')) return 'was blocked by failing checks'
  if (input.buildError !== null) return 'failed to build'
  return 'has warning checks that found problems'
}

export function modelRepairMessage(input: ModelRepairInput): string {
  const heldNote = input.heldLive
    ? ` The live table models.${input.model} is currently held on its last passing build.`
    : ''
  const lines = [
    `Fix with agent: the model models.${input.model} ${problemOf(input)}.${heldNote}`,
    '',
    ...failureSections(input),
    ...upstreamSyncSection(input.upstreamSyncs),
    '',
    `Inspect models.${input.model} with get_model and trace its inputs with get_lineage or run_query. ` +
      'Fix the model SQL with save_model if the query is wrong, or explain what went wrong in the upstream ' +
      'data if the source needs attention. Do not remove or downgrade existing checks unless a check itself ' +
      'is wrong and you explain why.',
  ]
  return lines.join('\n')
}
