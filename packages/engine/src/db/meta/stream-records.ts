import type { Database as Sqlite } from 'bun:sqlite'
import type { FailureKind, StreamStats } from '../../shared/types.ts'

export interface StreamRecord {
  sourceId: string
  stream: string
  lastSucceededAt: string | null
  failuresInRow: number
  failingSince: string | null
  heldOut: boolean
  lastError: string | null
  lastFailure: FailureKind | null
  skippedUnder: string | null
}

export const newStreamRecord = (sourceId: string, stream: string): StreamRecord => ({
  sourceId,
  stream,
  lastSucceededAt: null,
  failuresInRow: 0,
  failingSince: null,
  heldOut: false,
  lastError: null,
  lastFailure: null,
  skippedUnder: null,
})

const NEEDS_YOU_AFTER_FAILURES = 3

const NEEDS_YOU_AFTER_MS = 24 * 60 * 60 * 1000

function needsYou(failed: StreamRecord, stats: StreamStats, at: string) {
  if (stats.failure === 'repair') return true
  if (stats.failure === 'sign_in' || failed.failingSince === null) return false
  const failingFor = Date.parse(at) - Date.parse(failed.failingSince)
  return failed.failuresInRow >= NEEDS_YOU_AFTER_FAILURES && failingFor >= NEEDS_YOU_AFTER_MS
}

export function afterOutcome(record: StreamRecord, stats: StreamStats, at: string): StreamRecord {
  switch (stats.status) {
    case 'succeeded':
      return { ...newStreamRecord(record.sourceId, record.stream), lastSucceededAt: at }
    case 'failed': {
      const failed = {
        ...record,
        failuresInRow: record.failuresInRow + 1,
        failingSince: record.failingSince ?? at,
        lastError: stats.error ?? null,
        lastFailure: stats.failure ?? null,
        skippedUnder: null,
      }
      return { ...failed, heldOut: record.heldOut || needsYou(failed, stats, at) }
    }
    case 'skipped': {
      const parent = stats.parent ?? null
      return parent === record.skippedUnder ? record : { ...record, skippedUnder: parent }
    }
    case 'stopped':
    case 'unread':
      return record
  }
}

export function leftOutStreams(records: StreamRecord[]): ReadonlySet<string> {
  const left = new Set(records.filter((record) => record.heldOut).map((record) => record.stream))
  let grew = left.size > 0
  while (grew) {
    grew = false
    for (const { stream, skippedUnder } of records) {
      if (skippedUnder === null || left.has(stream) || !left.has(skippedUnder)) continue
      left.add(stream)
      grew = true
    }
  }
  return left
}

interface StreamRecordRow {
  source_id: string
  stream: string
  last_succeeded_at: string | null
  failures_in_row: number
  failing_since: string | null
  held_out: number
  last_error: string | null
  last_failure: FailureKind | null
  skipped_under: string | null
  last_synced_records: number | null
}

const toStreamRecord = (row: StreamRecordRow): StreamRecord => ({
  sourceId: row.source_id,
  stream: row.stream,
  lastSucceededAt: row.last_succeeded_at,
  failuresInRow: row.failures_in_row,
  failingSince: row.failing_since,
  heldOut: row.held_out === 1,
  lastError: row.last_error,
  lastFailure: row.last_failure,
  skippedUnder: row.skipped_under,
})

function toRow(record: StreamRecord, lastSyncedRecords: number | null): StreamRecordRow {
  return {
    source_id: record.sourceId,
    stream: record.stream,
    last_succeeded_at: record.lastSucceededAt,
    failures_in_row: record.failuresInRow,
    failing_since: record.failingSince,
    held_out: record.heldOut ? 1 : 0,
    last_error: record.lastError,
    last_failure: record.lastFailure,
    skipped_under: record.skippedUnder,
    last_synced_records: lastSyncedRecords,
  }
}

function requireTransaction(db: Sqlite) {
  if (db.inTransaction) return
  throw new Error(
    "A stream's record can't change outside a transaction: apply or forget it inside the transaction that records the run or deletes the source (ADR 0009).",
  )
}

function writeRecord(db: Sqlite, record: StreamRecord, lastSyncedRecords: number | null) {
  db.query(
    `insert into stream_records
       (source_id, stream, last_succeeded_at, failures_in_row, failing_since, held_out, last_error, last_failure,
        skipped_under, last_synced_records)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (source_id, stream) do update set last_succeeded_at = excluded.last_succeeded_at,
       failures_in_row = excluded.failures_in_row, failing_since = excluded.failing_since,
       held_out = excluded.held_out, last_error = excluded.last_error, last_failure = excluded.last_failure,
       skipped_under = excluded.skipped_under, last_synced_records = excluded.last_synced_records`,
  ).run(
    record.sourceId,
    record.stream,
    record.lastSucceededAt,
    record.failuresInRow,
    record.failingSince,
    record.heldOut ? 1 : 0,
    record.lastError,
    record.lastFailure,
    record.skippedUnder,
    lastSyncedRecords,
  )
}

function applyOne(
  db: Sqlite,
  sourceId: string,
  stats: StreamStats,
  at: string,
  recordSynced: boolean,
  existing: Map<string, StreamRecordRow>,
) {
  const row = existing.get(stats.stream)
  const record = row ? toStreamRecord(row) : newStreamRecord(sourceId, stats.stream)
  const next = afterOutcome(record, stats, at)
  const prevSynced = row?.last_synced_records ?? null
  const nextSynced = recordSynced && stats.status === 'succeeded' ? stats.records : prevSynced
  if (next === record && nextSynced === prevSynced) return
  writeRecord(db, next, nextSynced)
  existing.set(stats.stream, toRow(next, nextSynced))
}

export function applyStreamOutcomes(
  db: Sqlite,
  sourceId: string,
  outcomes: StreamStats[],
  at: string,
  options?: { recordSynced?: boolean },
) {
  requireTransaction(db)
  if (outcomes.length === 0) return
  const rows = db
    .query<StreamRecordRow, [string]>('select * from stream_records where source_id = ?')
    .all(sourceId)
  const existing = new Map(rows.map((row) => [row.stream, row]))
  const recordSynced = options?.recordSynced ?? false
  for (const stats of outcomes) applyOne(db, sourceId, stats, at, recordSynced, existing)
}

export function forgetSourceStreams(db: Sqlite, sourceId: string) {
  requireTransaction(db)
  db.query('delete from stream_records where source_id = ?').run(sourceId)
}

export function clearSyncedRecords(db: Sqlite, sourceId: string) {
  requireTransaction(db)
  db.query('update stream_records set last_synced_records = null where source_id = ?').run(sourceId)
}

export function backfillSyncedRecords(
  db: Sqlite,
  entries: Iterable<{ sourceId: string; stream: string; records: number }>,
) {
  requireTransaction(db)
  const seen = new Set<string>()
  const stmt = db.query<unknown, [number, string, string]>(
    'update stream_records set last_synced_records = ? where source_id = ? and stream = ? and last_synced_records is null',
  )
  for (const { sourceId, stream, records } of entries) {
    const key = `${sourceId}\0${stream}`
    if (seen.has(key)) continue
    seen.add(key)
    stmt.run(records, sourceId, stream)
  }
}

export class StreamRecords {
  constructor(private readonly db: Sqlite) {}

  of(sourceId?: string): StreamRecord[] {
    const rows = this.db
      .query<StreamRecordRow, [string | null]>(
        'select * from stream_records where source_id = coalesce(?, source_id) order by source_id, stream',
      )
      .all(sourceId ?? null)
    return rows.map(toStreamRecord)
  }

  leftOut(sourceId: string): ReadonlySet<string> {
    return leftOutStreams(this.of(sourceId))
  }

  lastSyncedRecords(sourceId: string): Map<string, number> {
    const rows = this.db
      .query<{ stream: string; last_synced_records: number }, [string]>(
        'select stream, last_synced_records from stream_records where source_id = ? and last_synced_records is not null',
      )
      .all(sourceId)
    return new Map(rows.map((row) => [row.stream, row.last_synced_records]))
  }

  fixed(sourceIds: string[], stream: string): void {
    if (sourceIds.length === 0) return
    const placeholders = sourceIds.map(() => '?').join(', ')
    const stmt = this.db.prepare(
      `update stream_records set held_out = 0 where source_id in (${placeholders}) and stream = ?`,
    )
    try {
      stmt.run(...sourceIds, stream)
    } finally {
      stmt.finalize()
    }
  }

  removed(sourceIds: string[], stream: string): void {
    if (sourceIds.length === 0) return
    const placeholders = sourceIds.map(() => '?').join(', ')
    const stmt = this.db.prepare(
      `delete from stream_records where source_id in (${placeholders}) and stream = ?`,
    )
    try {
      stmt.run(...sourceIds, stream)
    } finally {
      stmt.finalize()
    }
  }

  signedIn(sourceId: string): void {
    this.db.query('update stream_records set held_out = 0 where source_id = ?').run(sourceId)
  }
}
