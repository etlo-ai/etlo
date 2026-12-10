import type { ChangeNote } from '@etlo/connector-sdk'
import type { SyncedConnector } from '../db/meta/index.ts'
import type { FailureKind, PartitionProgress, SourceDef, StreamStats } from '../shared/types.ts'
import type { SyncTrace } from './trace.ts'

export interface Runner {
  start(job: SyncJob, events: RunEvents): RunHandle
}

export interface SyncJob {
  runId: string
  source: SourceDef
  heldOut: ReadonlySet<string>
}

export interface RunHandle {
  stop(): void
  failStream(error: string): void
  done: Promise<RunEnding>
}

export type RunEnding = {
  peakMemoryBytes?: number
  trace?: SyncTrace
} & (
  | { kind: 'finished' }
  | { kind: 'stopped' }
  | {
      kind: 'failed'
      error: string
      failure?: FailureKind
    }
)

export interface RunOpened {
  syncedWith: SyncedConnector
  changeNotes: ChangeNote[]
}

export interface StreamEnded {
  stats: StreamStats
  errorRows: number
  warnings?: string[]
  parentError?: string
}

export interface RunProgress {
  stream: string | null
  partition: PartitionProgress | null
  streamsDone: number
  streamsTotal: number
  records: number
  pages: number
  commits: number
  message: string
}

export interface RunEvents {
  opened(opened: RunOpened): void
  planned(streams: string[]): void
  streamStarted(stream: string): void
  streamEnded(ended: StreamEnded): void
  progress(progress: RunProgress): void
  waiting(untilMs: number): void
  note(message: string): void
  warned(message: string): void
  tablesCommitted(tables: string[]): Promise<void>
  commitLanded(tables: string[]): void
}
