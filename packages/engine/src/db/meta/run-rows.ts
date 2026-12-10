import type { ChangeNote } from '@etlo/connector-sdk'
import type { FailureKind, StreamOutcome, StreamStats, SyncStatus } from '../../shared/types.ts'

export interface SyncedConnector {
  connector: string
  version: string
}

export interface SyncRun {
  id: string
  sourceId: string
  startedBy: string | null
  startedAt: string
  finishedAt: string | null
  status: 'running' | SyncStatus
  error: string | null
  failure: FailureKind | null
  records: number
  changedTables: string[] | null
  warnings: string[] | null
  notes: string[] | null
  streams: StreamStats[] | null
  changeNotes: ChangeNote[] | null
  syncedWith: SyncedConnector | null
  peakMemoryBytes: number | null
}

export type FinishedRunFields = Pick<
  SyncRun,
  | 'status'
  | 'error'
  | 'failure'
  | 'records'
  | 'changedTables'
  | 'warnings'
  | 'notes'
  | 'streams'
  | 'changeNotes'
  | 'syncedWith'
  | 'peakMemoryBytes'
>

export interface RunRow {
  id: string
  source_id: string
  started_by: string | null
  started_at: string
  finished_at: string | null
  status: SyncRun['status']
  error: string | null
  failure: FailureKind | null
  records: number
  changed_tables: string | null
  warnings: string | null
  notes: string | null
  streams: string | null
  change_notes: string | null
  synced_connector: string | null
  synced_version: string | null
  peak_memory_bytes: number | null
}

export function listColumn(list: unknown[] | null) {
  if (list === null || list.length === 0) return null
  return JSON.stringify(list)
}

function parseList(column: string | null) {
  if (column === null) return null
  return JSON.parse(column) as unknown[]
}

type KeptStreamStats = Omit<StreamStats, 'status'> & { status?: unknown }

const STREAM_OUTCOMES: Record<StreamOutcome, true> = {
  succeeded: true,
  failed: true,
  skipped: true,
  stopped: true,
  unread: true,
}

function keptOutcome(status: unknown): StreamOutcome {
  // JS: Object.hasOwn turns a key that is no string into one first, so ["succeeded"] would be found.
  const known = typeof status === 'string' && Object.hasOwn(STREAM_OUTCOMES, status)
  return known ? (status as StreamOutcome) : 'unread'
}

function olderOutcome(
  run: Pick<RunRow, 'status' | 'error' | 'failure'>,
  last: boolean,
): Pick<StreamStats, 'status' | 'error' | 'failure'> {
  if (!last || run.status === 'succeeded' || run.status === 'partial') return { status: 'succeeded' }
  if (run.status !== 'failed') return { status: 'stopped' }
  return {
    status: 'failed',
    ...(run.error === null ? {} : { error: run.error }),
    ...(run.failure === null ? {} : { failure: run.failure }),
  }
}

export function streamsOf(
  row: Pick<RunRow, 'status' | 'error' | 'failure' | 'streams'>,
): StreamStats[] | null {
  const kept = parseList(row.streams) as KeptStreamStats[] | null
  if (kept === null) return null
  const last = kept.length - 1
  return kept.map(({ status, ...stats }, i) => ({
    ...stats,
    ...(status ? { status: keptOutcome(status) } : olderOutcome(row, i === last)),
  }))
}

function syncedColumns(connector: string | null, version: string | null): SyncedConnector | null {
  if (connector === null || version === null) return null
  return { connector, version }
}

export const toRun = (row: RunRow): SyncRun => ({
  id: row.id,
  sourceId: row.source_id,
  startedBy: row.started_by,
  startedAt: row.started_at,
  finishedAt: row.finished_at,
  status: row.status,
  error: row.error,
  failure: row.failure,
  records: row.records,
  changedTables: row.changed_tables === null ? null : (JSON.parse(row.changed_tables) as string[]),
  warnings: parseList(row.warnings) as string[] | null,
  notes: parseList(row.notes) as string[] | null,
  streams: streamsOf(row),
  changeNotes: parseList(row.change_notes) as ChangeNote[] | null,
  syncedWith: syncedColumns(row.synced_connector, row.synced_version),
  peakMemoryBytes: row.peak_memory_bytes,
})
