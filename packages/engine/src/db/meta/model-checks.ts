import type { Database as Sqlite } from 'bun:sqlite'
import type { ModelCheckHealth, ModelCheckOutcome, ModelCheckRun } from '../../shared/model-checks.ts'

interface ModelCheckRunRow {
  model: string
  status: ModelCheckHealth
  ran_at: string
  duration_ms: number
  held_live: number
  sidecar_error: string | null
  checks: string
}

const toModelCheckRun = (row: ModelCheckRunRow): ModelCheckRun => ({
  model: row.model,
  status: row.status,
  ranAt: row.ran_at,
  durationMs: row.duration_ms,
  heldLive: row.held_live === 1,
  sidecarError: row.sidecar_error,
  checks: JSON.parse(row.checks) as ModelCheckOutcome[],
})

export class ModelChecksStore {
  constructor(private readonly db: Sqlite) {}

  all(): ModelCheckRun[] {
    return this.db
      .query<ModelCheckRunRow, []>('select * from model_check_runs order by model')
      .all()
      .map(toModelCheckRun)
  }

  of(model: string): ModelCheckRun | undefined {
    const row = this.db
      .query<ModelCheckRunRow, [string]>('select * from model_check_runs where model = ?')
      .get(model)
    return row ? toModelCheckRun(row) : undefined
  }

  save(run: ModelCheckRun): void {
    this.db
      .query(
        `insert into model_check_runs (model, status, ran_at, duration_ms, held_live, sidecar_error, checks)
         values (?, ?, ?, ?, ?, ?, ?)
         on conflict (model) do update set status = excluded.status, ran_at = excluded.ran_at,
           duration_ms = excluded.duration_ms, held_live = excluded.held_live,
           sidecar_error = excluded.sidecar_error, checks = excluded.checks`,
      )
      .run(
        run.model,
        run.status,
        run.ranAt,
        run.durationMs,
        run.heldLive ? 1 : 0,
        run.sidecarError,
        JSON.stringify(run.checks),
      )
  }

  delete(model: string): void {
    this.db.query('delete from model_check_runs where model = ?').run(model)
  }
}
