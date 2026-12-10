import type { Database as Sqlite } from 'bun:sqlite'
import {
  FULL_DELTA,
  mergeTableDelta,
  type ModelBuildState,
  type SavedColumnDigest,
  type TableDelta,
} from '../table-delta.ts'
import { forgetTableMisfits, recordMisfits, type ColumnMisfits } from './misfit-counts.ts'

export interface TableRevision {
  name: string
  revision: number
  fingerprint: string
  rowCount: number
  changedAt: string
}

const MAX_REVISIONS_PER_TABLE = 200

interface ModelStateRow {
  model: string
  definition_key: string
  dep_revisions: string
  column_digests: string
}

function toModelState(row: ModelStateRow): ModelBuildState {
  return {
    model: row.model,
    definitionKey: row.definition_key,
    depRevisions: JSON.parse(row.dep_revisions) as Record<string, number>,
    columnDigests: JSON.parse(row.column_digests) as Record<string, SavedColumnDigest>,
  }
}

export function deleteModelState(db: Sqlite, model: string) {
  if (!db.inTransaction) {
    throw new Error(
      "A model's build state can't be deleted outside a transaction: delete it inside the transaction that deletes the model.",
    )
  }
  db.query('delete from model_build_state where model = ?').run(model)
}

export class TablesStore {
  private readonly pending = new Map<string, TableDelta>()
  private readonly listStmt: ReturnType<Sqlite['prepare']>
  private cachedTables: TableRevision[] | null = null
  private versionCounter = 0

  constructor(private readonly db: Sqlite) {
    this.listStmt = db.prepare(
      'select name, revision, fingerprint, row_count, changed_at from table_revisions order by name',
    )
  }

  get version(): number {
    return this.versionCounter
  }

  tables(): TableRevision[] {
    if (this.cachedTables === null) {
      const rows = this.listStmt.all() as {
        name: string
        revision: number
        fingerprint: string
        row_count: number
        changed_at: string
      }[]
      this.cachedTables = rows.map((row) => ({
        name: row.name,
        revision: row.revision,
        fingerprint: row.fingerprint,
        rowCount: row.row_count,
        changedAt: row.changed_at,
      }))
    }
    return [...this.cachedTables]
  }

  recordTable(
    name: string,
    fingerprint: string,
    rowCount: number,
    misfits: readonly ColumnMisfits[],
    delta: TableDelta = FULL_DELTA,
  ): boolean {
    return this.db.transaction(() => {
      const previous = this.db
        .query<{ fingerprint: string; revision: number }, [string]>(
          'select fingerprint, revision from table_revisions where name = ?',
        )
        .get(name)
      recordMisfits(this.db, name, misfits)
      if (previous?.fingerprint === fingerprint) return false
      const nextRevision = (previous?.revision ?? 0) + 1
      this.db
        .query(
          `insert into table_revisions (name, revision, fingerprint, row_count, changed_at) values (?, 1, ?, ?, ?)
           on conflict (name) do update set revision = revision + 1, fingerprint = excluded.fingerprint,
             row_count = excluded.row_count, changed_at = excluded.changed_at`,
        )
        .run(name, fingerprint, rowCount, new Date().toISOString())
      this.recordChange(name, nextRevision, delta)
      this.cachedTables = null
      this.versionCounter++
      return true
    })()
  }

  tableFingerprint(name: string): string | undefined {
    const row = this.db
      .query<{ fingerprint: string }, [string]>('select fingerprint from table_revisions where name = ?')
      .get(name)
    return row?.fingerprint
  }

  forgetTable(name: string): void {
    this.db.transaction(() => {
      this.db.query('delete from table_revisions where name = ?').run(name)
      forgetTableMisfits(this.db, name)
      this.db.query('delete from table_revision_changes where table_name = ?').run(name)
      this.cachedTables = null
      this.versionCounter++
    })()
  }

  recordPendingDelta(table: string, delta: TableDelta): void {
    const existing = this.pending.get(table)
    this.pending.set(table, existing === undefined ? delta : mergeTableDelta(existing, delta))
  }

  takePendingDelta(table: string): TableDelta {
    const existing = this.pending.get(table)
    this.pending.delete(table)
    return existing ?? FULL_DELTA
  }

  changesSince(table: string, fromRevision: number, toRevision: number): TableDelta {
    if (fromRevision <= 0 || toRevision <= fromRevision) return FULL_DELTA
    const rows = this.db
      .query<{ revision: number; delta: string }, [string, number, number]>(
        `select revision, delta from table_revision_changes
         where table_name = ? and revision > ? and revision <= ?
         order by revision`,
      )
      .all(table, fromRevision, toRevision)
    const expectedCount = toRevision - fromRevision
    if (rows.length !== expectedCount) return FULL_DELTA
    let merged: TableDelta | null = null
    for (const row of rows) {
      const next = JSON.parse(row.delta) as TableDelta
      merged = merged === null ? next : mergeTableDelta(merged, next)
      if (merged.kind === 'full') return FULL_DELTA
    }
    return merged ?? FULL_DELTA
  }

  allModelStates(): Map<string, ModelBuildState> {
    const rows = this.db
      .query<ModelStateRow, []>(
        'select model, definition_key, dep_revisions, column_digests from model_build_state',
      )
      .all()
    return new Map(rows.map((row) => [row.model, toModelState(row)]))
  }

  saveModelState(state: ModelBuildState): void {
    this.db
      .query(
        `insert into model_build_state (model, definition_key, dep_revisions, column_digests)
         values (?, ?, ?, ?)
         on conflict (model) do update set
           definition_key = excluded.definition_key,
           dep_revisions = excluded.dep_revisions,
           column_digests = excluded.column_digests`,
      )
      .run(
        state.model,
        state.definitionKey,
        JSON.stringify(state.depRevisions),
        JSON.stringify(state.columnDigests),
      )
  }

  private recordChange(table: string, revision: number, delta: TableDelta) {
    this.db
      .query(
        `insert into table_revision_changes (table_name, revision, delta) values (?, ?, ?)
         on conflict (table_name, revision) do update set delta = excluded.delta`,
      )
      .run(table, revision, JSON.stringify(delta))
    const cutoff = revision - MAX_REVISIONS_PER_TABLE
    if (cutoff > 0) {
      this.db
        .query('delete from table_revision_changes where table_name = ? and revision <= ?')
        .run(table, cutoff)
    }
  }
}
