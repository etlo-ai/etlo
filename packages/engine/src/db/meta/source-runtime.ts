import type { Database as Sqlite } from 'bun:sqlite'
import { forgetSchemaMisfits } from './misfit-counts.ts'
import type { SyncedConnector } from './run-rows.ts'
import { forgetSourceStreams } from './stream-records.ts'

export interface SourceRuntime {
  sourceId: string
  consecutiveStalls: number
  schedulePaused: boolean
}

interface RuntimeRow {
  source_id: string
  consecutive_stalls: number
  schedule_paused: number
}

const now = () => new Date().toISOString()

const toSourceRuntime = (row: RuntimeRow): SourceRuntime => ({
  sourceId: row.source_id,
  consecutiveStalls: row.consecutive_stalls,
  schedulePaused: row.schedule_paused === 1,
})

export class SourceRuntimeStore {
  constructor(private readonly db: Sqlite) {}

  all(): SourceRuntime[] {
    return this.db
      .query<RuntimeRow, []>('select source_id, consecutive_stalls, schedule_paused from source_runtime')
      .all()
      .map(toSourceRuntime)
  }

  get(sourceId: string): SourceRuntime | undefined {
    const row = this.db
      .query<RuntimeRow, [string]>(
        'select source_id, consecutive_stalls, schedule_paused from source_runtime where source_id = ?',
      )
      .get(sourceId)
    return row ? toSourceRuntime(row) : undefined
  }

  save(state: SourceRuntime): void {
    this.db
      .query(
        `insert into source_runtime (source_id, consecutive_stalls, schedule_paused, updated_at) values (?, ?, ?, ?)
         on conflict (source_id) do update set consecutive_stalls = excluded.consecutive_stalls,
           schedule_paused = excluded.schedule_paused, updated_at = excluded.updated_at`,
      )
      .run(state.sourceId, state.consecutiveStalls, state.schedulePaused ? 1 : 0, now())
  }

  saveSyncedConnector(sourceId: string, syncedWith: SyncedConnector): void {
    this.db
      .query(
        `insert into source_runtime (source_id, consecutive_stalls, schedule_paused, updated_at, synced_connector, synced_version)
         values (?, 0, 0, ?, ?, ?)
         on conflict (source_id) do update set synced_connector = excluded.synced_connector,
           synced_version = excluded.synced_version, updated_at = excluded.updated_at`,
      )
      .run(sourceId, now(), syncedWith.connector, syncedWith.version)
  }

  syncedConnectors(): (SyncedConnector & { sourceId: string })[] {
    const rows = this.db
      .query<{ source_id: string; synced_connector: string; synced_version: string }, []>(
        `select source_id, synced_connector, synced_version from source_runtime
         where synced_connector is not null and synced_version is not null`,
      )
      .all()
    return rows.map((row) => ({
      sourceId: row.source_id,
      connector: row.synced_connector,
      version: row.synced_version,
    }))
  }

  syncedConnector(sourceId: string): SyncedConnector | undefined {
    const row = this.db
      .query<{ synced_connector: string; synced_version: string }, [string]>(
        `select synced_connector, synced_version from source_runtime
         where source_id = ? and synced_connector is not null and synced_version is not null`,
      )
      .get(sourceId)
    if (!row) return undefined
    return { connector: row.synced_connector, version: row.synced_version }
  }

  delete(sourceId: string): void {
    this.db.transaction(() => {
      this.db.query('delete from source_runtime where source_id = ?').run(sourceId)
      this.db.query('delete from pending_rechecks where source_id = ?').run(sourceId)
      forgetSourceStreams(this.db, sourceId)
      forgetSchemaMisfits(this.db, sourceId)
    })()
  }
}
