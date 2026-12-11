import type { Database as Sqlite } from 'bun:sqlite'
import { systemClock, type Clock } from '../../shared/clock.ts'
import type { StreamStats } from '../../shared/types.ts'
import {
  listColumn,
  streamsOf,
  toRun,
  type FinishedRunFields,
  type RunRow,
  type SyncRun,
} from './run-rows.ts'
import { applyStreamOutcomes, backfillSyncedRecords, clearSyncedRecords } from './stream-records.ts'

export const SCHEDULER = 'scheduler'

const MAX_RUNS_PER_SOURCE = 1000
const PROGRESSED = `status in ('succeeded', 'partial')`
const MAX_TRACES_PER_SOURCE = 5

type SqlParam = string | number | null

export function seedStreamRecords(db: Sqlite) {
  const rows = db
    .query<RunRow, []>(
      `select * from sync_runs where status <> 'running' and streams is not null order by started_at, id`,
    )
    .all()
  for (const run of rows.map(toRun)) {
    const recordSynced = run.status === 'succeeded' || run.status === 'partial'
    applyStreamOutcomes(db, run.sourceId, run.streams ?? [], run.finishedAt ?? run.startedAt, {
      recordSynced,
    })
  }
}

export function backfillSyncedRecordsFromRuns(db: Sqlite) {
  const rows = db
    .query<Pick<RunRow, 'source_id' | 'status' | 'error' | 'failure' | 'streams'>, []>(
      `select source_id, status, error, failure, streams from sync_runs
       where ${PROGRESSED} and streams is not null order by started_at desc, rowid desc`,
    )
    .all()
  const entries = rows.flatMap((row) =>
    (streamsOf(row) ?? [])
      .filter((stats) => stats.status === 'succeeded')
      .map((stats) => ({ sourceId: row.source_id, stream: stats.stream, records: stats.records })),
  )
  backfillSyncedRecords(db, entries)
}

export class SyncRunsStore {
  constructor(
    private readonly db: Sqlite,
    private readonly clock: Clock = systemClock,
  ) {}

  private now() {
    return this.clock().toISOString()
  }

  private run(sql: string, ...params: SqlParam[]) {
    return this.db.query(sql).run(...params).changes
  }

  private all<T>(sql: string, ...params: SqlParam[]) {
    return this.db.query<T, SqlParam[]>(sql).all(...params)
  }

  private get<T>(sql: string, ...params: SqlParam[]) {
    return this.db.query<T, SqlParam[]>(sql).get(...params) ?? undefined
  }

  startRun(id: string, sourceId: string, startedBy: string): void {
    this.run(
      `insert into sync_runs (id, source_id, started_by, started_at, finished_at, status, error, records, changed_tables)
       values (?, ?, ?, ?, null, 'running', null, 0, null)`,
      id,
      sourceId,
      startedBy,
      this.now(),
    )
  }

  finishRun(id: string, sourceId: string, outcome: FinishedRunFields): void {
    const at = this.now()
    this.db.transaction(() => {
      this.run(
        `update sync_runs set finished_at = ?, status = ?, error = ?, records = ?, changed_tables = ?,
           warnings = ?, notes = ?, streams = ?, change_notes = ?, synced_connector = ?, synced_version = ?,
           peak_memory_bytes = ?, failure = ?
         where id = ?`,
        at,
        outcome.status,
        outcome.error,
        outcome.records,
        outcome.changedTables === null ? null : JSON.stringify(outcome.changedTables),
        listColumn(outcome.warnings),
        listColumn(outcome.notes),
        listColumn(outcome.streams),
        listColumn(outcome.changeNotes),
        outcome.syncedWith?.connector ?? null,
        outcome.syncedWith?.version ?? null,
        outcome.peakMemoryBytes,
        outcome.failure,
        id,
      )
      const recordSynced = outcome.status === 'succeeded' || outcome.status === 'partial'
      applyStreamOutcomes(this.db, sourceId, outcome.streams ?? [], at, { recordSynced })
      this.pruneRuns(sourceId)
    })()
  }

  private pruneRuns(sourceId: string) {
    const overflow = this.get<{ id: string }>(
      `select id from sync_runs where source_id = ? order by started_at desc, rowid desc limit 1 offset ?`,
      sourceId,
      MAX_RUNS_PER_SOURCE,
    )
    if (overflow === undefined) return
    this.run(
      `delete from sync_runs where source_id = ?
         and id not in (select id from sync_runs where source_id = ? order by started_at desc, rowid desc limit ?)
         and id <> coalesce((select id from sync_runs where source_id = ? and ${PROGRESSED}
                             order by started_at desc, rowid desc limit 1), '')`,
      sourceId,
      sourceId,
      MAX_RUNS_PER_SOURCE,
      sourceId,
    )
  }

  saveRunStreams(id: string, streams: StreamStats[]): void {
    this.run(`update sync_runs set streams = ? where id = ? and status = 'running'`, listColumn(streams), id)
  }

  runningRuns(): SyncRun[] {
    return this.all<RunRow>(`select * from sync_runs where status = 'running' order by started_at, id`).map(
      toRun,
    )
  }

  interruptRunningRuns(): string[] {
    const at = this.now()
    return this.db.transaction(() => {
      const running = this.all<RunRow>(`select * from sync_runs where status = 'running'`).map(toRun)
      for (const run of running) {
        applyStreamOutcomes(this.db, run.sourceId, run.streams ?? [], at)
        this.run(`insert or ignore into pending_rechecks (source_id) values (?)`, run.sourceId)
      }
      this.run(`update sync_runs set status = 'interrupted', finished_at = ? where status = 'running'`, at)
      return this.all<{ source_id: string }>(`select source_id from pending_rechecks order by source_id`).map(
        (row) => row.source_id,
      )
    })()
  }

  markPendingRecheck(sourceId: string): void {
    this.run(`insert or ignore into pending_rechecks (source_id) values (?)`, sourceId)
  }

  hasPendingRecheck(sourceId: string): boolean {
    return (
      this.get<{ source_id: string }>(
        `select source_id from pending_rechecks where source_id = ?`,
        sourceId,
      ) !== undefined
    )
  }

  clearPendingRecheck(sourceId: string): void {
    this.run(`delete from pending_rechecks where source_id = ?`, sourceId)
  }

  latestRuns(): SyncRun[] {
    const runs = this.all<RunRow>(
      `select r.* from (
         select source_id, max(started_at) as started_at from sync_runs where status <> 'running' group by source_id
       ) latest
       join sync_runs r on r.id = (
         select id from sync_runs
         where source_id = latest.source_id and started_at = latest.started_at and status <> 'running'
         order by rowid desc limit 1
       )`,
    )
    return runs.map(toRun)
  }

  latestRunStartedAt(): Map<string, string> {
    const rows = this.all<{ source_id: string; started_at: string }>(
      `select source_id, max(started_at) as started_at from sync_runs where status <> 'running' group by source_id`,
    )
    return new Map(rows.map((row) => [row.source_id, row.started_at]))
  }

  finishedRuns(sourceId: string, limit: number): SyncRun[] {
    const rows = this.all<RunRow>(
      `select * from sync_runs where source_id = ? and status <> 'running'
       order by started_at desc, rowid desc limit ?`,
      sourceId,
      limit,
    )
    return rows.map(toRun)
  }

  lastRunFailedIn(sourceId: string, stream: string): SyncRun | undefined {
    const query = this.db.query<RunRow, [string]>(
      `select * from sync_runs
       where source_id = ? and status <> 'running' and streams is not null
       order by started_at desc, rowid desc`,
    )
    for (const row of query.iterate(sourceId)) {
      if (!row.streams?.includes(stream)) continue
      const parsed = streamsOf(row)
      if (parsed?.some((stats) => stats.stream === stream && stats.status === 'failed')) return toRun(row)
    }
    return undefined
  }

  syncRun(sourceId: string, runId: string): SyncRun | undefined {
    const row = this.get<RunRow>('select * from sync_runs where source_id = ? and id = ?', sourceId, runId)
    if (!row) return undefined
    return toRun(row)
  }

  deleteRuns(sourceId: string): void {
    this.db.transaction(() => {
      this.run('delete from sync_runs where source_id = ?', sourceId)
      this.run('delete from run_traces where source_id = ?', sourceId)
      clearSyncedRecords(this.db, sourceId)
    })()
  }

  saveTrace(runId: string, sourceId: string, trace: unknown): void {
    this.db.transaction(() => {
      this.run(
        'insert into run_traces (run_id, source_id, saved_at, trace) values (?, ?, ?, ?)',
        runId,
        sourceId,
        this.now(),
        JSON.stringify(trace),
      )
      this.run(
        `delete from run_traces where source_id = ? and run_id not in (
           select run_id from run_traces where source_id = ? order by saved_at desc, rowid desc limit ?)`,
        sourceId,
        sourceId,
        MAX_TRACES_PER_SOURCE,
      )
    })()
  }

  trace(sourceId: string, runId?: string): unknown {
    const row = this.get<{ trace: string }>(
      `select trace from run_traces where source_id = ? and run_id = coalesce(?, run_id)
       order by saved_at desc, rowid desc limit 1`,
      sourceId,
      runId ?? null,
    )
    if (!row) return undefined
    return JSON.parse(row.trace) as unknown
  }
}
