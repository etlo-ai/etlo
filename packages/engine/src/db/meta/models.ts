import type { Database as Sqlite } from 'bun:sqlite'
import { deleteModelState } from './tables.ts'

export interface ModelRecord {
  name: string
  inputKey: string
  builtAt: string
  durationMs: number
  error: string | null
}

interface ModelRow {
  name: string
  input_key: string
  built_at: string
  duration_ms: number
  error: string | null
}

export class ModelsStore {
  constructor(private readonly db: Sqlite) {}

  all(): ModelRecord[] {
    return this.db
      .query<ModelRow, []>('select name, input_key, built_at, duration_ms, error from models order by name')
      .all()
      .map((row) => ({
        name: row.name,
        inputKey: row.input_key,
        builtAt: row.built_at,
        durationMs: row.duration_ms,
        error: row.error,
      }))
  }

  save(model: ModelRecord): void {
    this.db
      .query(
        `insert into models (name, input_key, built_at, duration_ms, error) values (?, ?, ?, ?, ?)
         on conflict (name) do update set input_key = excluded.input_key, built_at = excluded.built_at,
           duration_ms = excluded.duration_ms, error = excluded.error`,
      )
      .run(model.name, model.inputKey, model.builtAt, model.durationMs, model.error)
  }

  delete(name: string): void {
    this.db.transaction(() => {
      this.db.query('delete from models where name = ?').run(name)
      deleteModelState(this.db, name)
    })()
  }
}
