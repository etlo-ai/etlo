import type { LiveProgress } from '~/hooks/use-sync-progress'
import type { SourceOverview } from '~/lib/engine'
import { plural, timeAgo } from '~/lib/format'

export type SourceState = SourceOverview['state']

export type StatusLine = readonly [tone: 'syncing' | 'idle' | 'warning' | 'failed' | 'ok', label: string]

interface StateKind {
  tone: StatusLine[0]
  label: string
  attention: boolean
  listsWarnings: boolean
}

const STATE_KINDS: Record<SourceState['kind'], StateKind> = {
  syncing: { tone: 'syncing', label: 'Syncing', attention: false, listsWarnings: false },
  needs_desktop_app: {
    tone: 'warning',
    label: 'Needs the desktop app',
    attention: false,
    listsWarnings: false,
  },
  paused: { tone: 'idle', label: 'Schedule paused', attention: true, listsWarnings: false },
  sign_in: { tone: 'warning', label: 'Sign in again', attention: true, listsWarnings: false },
  never_synced: { tone: 'idle', label: 'Never synced', attention: false, listsWarnings: false },
  stopped: { tone: 'idle', label: 'Sync stopped', attention: false, listsWarnings: false },
  stalled: { tone: 'idle', label: 'Sync stalled', attention: true, listsWarnings: false },
  interrupted: { tone: 'idle', label: 'Sync interrupted', attention: false, listsWarnings: false },
  needs_you: { tone: 'warning', label: 'Need you', attention: true, listsWarnings: true },
  partial: { tone: 'warning', label: 'Partly synced', attention: true, listsWarnings: true },
  failed: { tone: 'failed', label: 'Sync failed', attention: true, listsWarnings: false },
  synced: { tone: 'ok', label: 'Synced', attention: false, listsWarnings: true },
}

export function needYouLine(tables: number) {
  return `${plural(tables, 'table')} ${tables === 1 ? 'needs' : 'need'} you`
}

export type LiveSync = 'syncing' | 'queued' | null

export interface SyncSnapshot {
  syncing: boolean
  progress?: { queued: boolean } | null
}

export function liveSync(source: SyncSnapshot, live: Pick<LiveProgress, 'queued'> | undefined): LiveSync {
  if (live) return live.queued ? 'queued' : 'syncing'
  if (!source.syncing) return null
  return source.progress?.queued ? 'queued' : 'syncing'
}

export function stateLine(state: SourceState, sync: LiveSync, now = Date.now()): StatusLine {
  if (sync === 'queued') return ['syncing', 'Queued']
  if (sync === 'syncing') return ['syncing', 'Syncing']
  const { tone, label } = STATE_KINDS[state.kind]
  if (state.kind === 'needs_you') return [tone, needYouLine(state.tables)]
  if (state.kind === 'synced') return [tone, `${label} ${timeAgo(state.at, now)}`]
  return [tone, label]
}

export const needsAttention = (state: SourceState) =>
  STATE_KINDS[state.kind].attention || (state.kind === 'synced' && state.warned)

export const listsWarnings = (state: SourceState) => STATE_KINDS[state.kind].listsWarnings
