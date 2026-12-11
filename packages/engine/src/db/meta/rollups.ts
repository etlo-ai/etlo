import type { Database as Sqlite } from 'bun:sqlite'

type RollupRecordStatus = 'ready' | 'skipped'

export type RollupCubeKind = 'primary' | 'secondary' | 'tertiary' | 'time-only'

export interface RollupRecord {
  key: string
  model: string
  timeColumn: string
  cubeKind: RollupCubeKind
  tableName: string
  modelRevision: number
  modelFingerprint: string
  timezone: string
  specHash: string
  status: RollupRecordStatus
  skipReason: string | null
  dimensionsJson: string
  metricsJson: string
  rowCount: number
  builtAt: string
}

interface RollupRow {
  key: string
  model: string
  time_column: string
  cube_kind: RollupCubeKind
  table_name: string
  model_revision: number
  model_fingerprint: string
  timezone: string
  spec_hash: string
  status: RollupRecordStatus
  skip_reason: string | null
  dimensions_json: string
  metrics_json: string
  row_count: number
  built_at: string
}

function fromRow(row: RollupRow): RollupRecord {
  return {
    key: row.key,
    model: row.model,
    timeColumn: row.time_column,
    cubeKind: row.cube_kind,
    tableName: row.table_name,
    modelRevision: row.model_revision,
    modelFingerprint: row.model_fingerprint,
    timezone: row.timezone,
    specHash: row.spec_hash,
    status: row.status,
    skipReason: row.skip_reason,
    dimensionsJson: row.dimensions_json,
    metricsJson: row.metrics_json,
    rowCount: row.row_count,
    builtAt: row.built_at,
  }
}

export class RollupsStore {
  constructor(private readonly db: Sqlite) {}

  all(): RollupRecord[] {
    const rows = this.db.query<RollupRow, []>('select * from metric_rollups').all()
    return rows.map(fromRow)
  }

  of(key: string): RollupRecord | undefined {
    const row = this.db.query<RollupRow, [string]>('select * from metric_rollups where key = ?').get(key)
    return row ? fromRow(row) : undefined
  }

  save(record: RollupRecord): void {
    this.db
      .query(
        `insert into metric_rollups (
           key, model, time_column, cube_kind, table_name,
           model_revision, model_fingerprint, timezone, spec_hash,
           status, skip_reason, dimensions_json, metrics_json, row_count, built_at
         ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (key) do update set
           model = excluded.model,
           time_column = excluded.time_column,
           cube_kind = excluded.cube_kind,
           table_name = excluded.table_name,
           model_revision = excluded.model_revision,
           model_fingerprint = excluded.model_fingerprint,
           timezone = excluded.timezone,
           spec_hash = excluded.spec_hash,
           status = excluded.status,
           skip_reason = excluded.skip_reason,
           dimensions_json = excluded.dimensions_json,
           metrics_json = excluded.metrics_json,
           row_count = excluded.row_count,
           built_at = excluded.built_at`,
      )
      .run(
        record.key,
        record.model,
        record.timeColumn,
        record.cubeKind,
        record.tableName,
        record.modelRevision,
        record.modelFingerprint,
        record.timezone,
        record.specHash,
        record.status,
        record.skipReason,
        record.dimensionsJson,
        record.metricsJson,
        record.rowCount,
        record.builtAt,
      )
  }

  remove(key: string): void {
    this.db.query('delete from metric_rollups where key = ?').run(key)
  }

  removeExcept(keepKeys: readonly string[]): void {
    const keep = new Set(keepKeys)
    for (const record of this.all()) {
      if (!keep.has(record.key)) this.remove(record.key)
    }
  }
}
