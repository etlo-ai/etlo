import type { SourceStream } from './stream-health.ts'
import type { FinishedRun, SourceTable } from './sync-service.ts'

export type SourceState =
  | { kind: 'syncing' | 'needs_desktop_app' | 'paused' | 'sign_in' | 'never_synced' }
  | { kind: 'stopped' | 'stalled' | 'interrupted' }
  | { kind: 'needs_you'; tables: number }
  | { kind: 'partial' | 'failed' }
  | { kind: 'synced'; at: string | null; warned: boolean }

export interface SourceFacts {
  syncing: boolean
  needsDesktopApp: boolean
  schedulePaused: boolean
  signInNeeded: boolean
  lastRun: Pick<FinishedRun, 'status' | 'warnings'> | null
  syncedAt: string | null
  streamHealth: Pick<SourceStream, 'stream' | 'health'>[]
  tables: Pick<SourceTable, 'stream'>[]
}

export function sourceStateOf(facts: SourceFacts): SourceState {
  if (facts.syncing) return { kind: 'syncing' }
  if (facts.needsDesktopApp) return { kind: 'needs_desktop_app' }
  if (facts.schedulePaused) return { kind: 'paused' }
  if (facts.signInNeeded) return { kind: 'sign_in' }
  const run = facts.lastRun
  if (!run) return { kind: 'never_synced' }
  if (run.status === 'stopped' || run.status === 'stalled' || run.status === 'interrupted') {
    return { kind: run.status }
  }
  const needsYou = facts.streamHealth.filter(({ health }) => health === 'needs_you')
  if (needsYou.length > 0) return { kind: 'needs_you', tables: tablesOf(needsYou, facts.tables) }
  const reading = facts.streamHealth.filter(({ health }) => health !== 'off')
  const behind = reading.filter(({ health }) => health === 'behind')
  if (behind.length > 0 && behind.length < reading.length) return { kind: 'partial' }
  if (run.status === 'failed' || behind.length > 0) return { kind: 'failed' }
  return { kind: 'synced', at: facts.syncedAt, warned: (run.warnings?.length ?? 0) > 0 }
}

function tablesOf(streams: Pick<SourceStream, 'stream'>[], tables: Pick<SourceTable, 'stream'>[]) {
  let count = 0
  for (const { stream } of streams) count += Math.max(1, tables.filter((t) => t.stream === stream).length)
  return count
}
