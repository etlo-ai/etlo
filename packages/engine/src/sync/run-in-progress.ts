import type { ChangeNote } from '@etlo/connector-sdk'
import type { SyncedConnector } from '../db/meta/index.ts'
import type { Level } from '../shared/log.ts'
import type { FailureKind, StreamStats, SyncStatus } from '../shared/types.ts'
import { stallNote, type RunLimits } from './limits.ts'
import type { RunEnding, RunOpened, StreamEnded } from './runner.ts'
import type { SyncTrace } from './trace.ts'

export type StopReason = 'stopped' | 'interrupted' | 'stalled'

export interface RunRecord {
  status: SyncStatus
  error?: string
  failure?: FailureKind
  records: number
  errorRows: number
  warnings: string[]
  notes: string[]
  streams: StreamStats[]
  changedTables: string[]
  changeNotes: ChangeNote[]
  syncedWith?: SyncedConnector
  movesSourceOnto?: SyncedConnector
  peakMemoryBytes?: number
  trace?: SyncTrace
  summary: string
  level: Level
}

type Outcome =
  | { status: Exclude<SyncStatus, 'failed' | 'partial'> }
  | { status: 'failed' | 'partial'; error: string; failure?: FailureKind }

const OUTCOME_LEVEL: Record<SyncStatus, Level> = {
  succeeded: 'info',
  partial: 'warn',
  failed: 'error',
  stalled: 'warn',
  stopped: 'info',
  interrupted: 'info',
}

export const unread = (stream: string): StreamStats => ({
  stream,
  status: 'unread',
  records: 0,
  pages: 0,
  seconds: 0,
})

export const NOTHING_READ =
  'Nothing was read: no stream had anything to ask the API for. Check what the credential can see and the ' +
  "source's settings; the sync's notes say what each stream found."

const readNothing = (endings: StreamEnded[]) =>
  endings.length > 0 && endings.every(({ stats }) => stats.pages === 0)

const isUnsynced = ({ stats }: StreamEnded) => stats.status === 'failed' || stats.status === 'skipped'

function unsyncedLine({ stats, parentError }: StreamEnded, unsynced: StreamEnded[]) {
  const skip = stats.parent
  if (skip === undefined) return `${stats.stream} ${stats.status}${ownError(stats.stream, stats.error)}`
  const parent = unsynced.find((other) => other.stats.stream === skip)
  const why = parent ? `${skip} ${parent.stats.status}` : `${skip} failed${ownError(skip, parentError)}`
  return `${stats.stream} skipped (its parent ${why})`
}

function ownError(stream: string, error: string | undefined) {
  if (error === undefined) return ''
  const prefix = `streams.${stream}`
  const rest = error.startsWith(prefix) ? error.slice(prefix.length) : ''
  return rest.startsWith(': ') || rest.startsWith(' (') ? rest : `: ${error}`
}

const MAX_RUN_NOTES = 50

class RunNotes {
  private readonly kept = new Set<string>()
  private dropped = 0

  add(line: string) {
    if (this.kept.has(line)) return
    if (this.kept.size < MAX_RUN_NOTES) this.kept.add(line)
    else this.dropped++
  }

  lines() {
    const lines = [...this.kept]
    if (this.dropped > 0) lines.push(`… and ${this.dropped.toLocaleString()} more lines in the engine log`)
    return lines
  }
}

export class RunInProgress {
  private connector: RunOpened | undefined
  private plan: string[] = []
  private readonly endings: StreamEnded[] = []
  private readonly reading = new Set<string>()
  private readonly runNotes = new RunNotes()
  private readonly runWarnings: string[] = []
  private readonly changedTables: string[] = []

  constructor(private readonly limits: Pick<RunLimits, 'stallAfterMs'>) {}

  opened(opened: RunOpened) {
    this.connector = opened
  }

  planned(streams: string[]) {
    this.plan = streams
  }

  streamStarted(stream: string) {
    this.reading.add(stream)
  }

  streamEnded(ended: StreamEnded) {
    this.reading.delete(ended.stats.stream)
    this.endings.push(ended)
  }

  note(message: string) {
    this.runNotes.add(message)
  }

  warned(message: string) {
    if (!this.runWarnings.includes(message)) this.runWarnings.push(message)
  }

  tableChanged(table: string) {
    if (!this.changedTables.includes(table)) this.changedTables.push(table)
  }

  readingStreams() {
    return [...this.reading]
  }

  notes() {
    return this.runNotes.lines()
  }

  streams(): StreamStats[] {
    const stats = this.endings.map((ended) => ended.stats)
    const endedStreams = new Set(stats.map(({ stream }) => stream))
    const rest = this.plan
      .filter((stream) => !endedStreams.has(stream))
      .map((stream): StreamStats =>
        this.reading.has(stream) ? { ...unread(stream), status: 'stopped' } : unread(stream),
      )
    return [...stats, ...rest]
  }

  ended(ending: RunEnding, stopReason?: StopReason): RunRecord {
    const outcome = this.outcome(ending, stopReason)
    const warnings = [...this.runWarnings, ...this.endings.flatMap((ended) => ended.warnings ?? [])]
    if (outcome.status === 'succeeded' && readNothing(this.endings)) warnings.push(NOTHING_READ)
    const records = this.endings.reduce((sum, ended) => sum + ended.stats.records, 0)
    const errorRows = this.endings.reduce((sum, ended) => sum + ended.errorRows, 0)
    return {
      ...outcome,
      records,
      errorRows,
      warnings,
      notes: this.runNotes.lines(),
      streams: this.streams(),
      changedTables: [...this.changedTables],
      changeNotes: this.connector?.changeNotes ?? [],
      ...(this.connector ? { syncedWith: this.connector.syncedWith } : {}),
      ...(this.connector && outcome.status === 'succeeded'
        ? { movesSourceOnto: this.connector.syncedWith }
        : {}),
      ...(ending.peakMemoryBytes === undefined ? {} : { peakMemoryBytes: ending.peakMemoryBytes }),
      ...(ending.trace ? { trace: ending.trace } : {}),
      summary: this.summary(outcome, records, errorRows),
      level: OUTCOME_LEVEL[outcome.status],
    }
  }

  private outcome(ending: RunEnding, stopReason: StopReason | undefined): Outcome {
    if (ending.kind === 'stopped') return { status: stopReason ?? 'stopped' }
    if (ending.kind === 'failed') {
      const { error, failure } = ending
      return { status: 'failed', error, ...(failure ? { failure } : {}) }
    }
    const unsynced = this.endings.filter(isUnsynced)
    if (unsynced.length === 0) return { status: 'succeeded' }
    const status = unsynced.length < this.plan.length ? 'partial' : 'failed'
    const error = unsynced.map((stream) => unsyncedLine(stream, unsynced)).join('; ')
    const failure = unsynced.find((stream) => stream.stats.failure)?.stats.failure
    return { status, error, ...(failure ? { failure } : {}) }
  }

  private summary(outcome: Outcome, records: number, errorRows: number) {
    const changed =
      this.changedTables.length > 0 ? `${this.changedTables.length} table(s) changed` : 'no changes'
    const read = `${records.toLocaleString()} records read`
    switch (outcome.status) {
      case 'succeeded': {
        const bad = errorRows > 0 ? `, ${errorRows.toLocaleString()} with bad values` : ''
        return `${read}${bad}, ${changed}`
      }
      case 'partial':
        return `${outcome.error}; the others synced, ${read}, ${changed}`
      case 'failed':
        return outcome.error
      case 'stalled':
        return `Stalled: ${stallNote(this.limits)}. Stopped after ${read}, ${changed}`
      case 'stopped':
        return `Stopped after ${read}, ${changed}`
      case 'interrupted':
        return `Interrupted after ${read}, ${changed}`
    }
  }
}
