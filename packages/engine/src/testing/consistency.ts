import type { DuckDB } from '../db/duckdb.ts'
import type { MetaDatabase, TableRevision } from '../db/meta/index.ts'
import { isStagedModelTable } from '../db/model-staging.ts'
import { fingerprintOf } from '../db/revisions.ts'
import { fingerprintTable } from '../db/table-state.ts'
import type { Engine } from '../engine.ts'
import { STAGE_SCHEMA } from '../shared/warehouse-names.ts'

interface WarehouseRelation {
  schema_name: string
  name: string
}

async function listWarehouseRelations(db: DuckDB): Promise<WarehouseRelation[]> {
  return db.rows<WarehouseRelation>(
    `select schema_name, table_name as name from duckdb_tables()
     where database_name = current_database()
     union all
     select schema_name, view_name as name from duckdb_views()
     where database_name = current_database()
     order by schema_name, name`,
  )
}

function splitQualifiedName(qualifiedName: string): { schema: string; table: string } | null {
  const dot = qualifiedName.indexOf('.')
  if (dot <= 0 || dot === qualifiedName.length - 1) return null
  return { schema: qualifiedName.slice(0, dot), table: qualifiedName.slice(dot + 1) }
}

async function auditTableRevision(
  db: DuckDB,
  revision: TableRevision,
  present: ReadonlySet<string>,
): Promise<string[]> {
  const parts = splitQualifiedName(revision.name)
  if (!parts) return [`Malformed table_revisions name "${revision.name}".`]
  if (!present.has(revision.name)) {
    return [
      `Ghost table_revisions entry "${revision.name}" (revision ${revision.revision}): table or view does not exist in DuckDB.`,
    ]
  }
  const current = await fingerprintTable(db, parts.schema, parts.table)
  const actualFingerprint = fingerprintOf(current)
  const problems: string[] = []
  if (current.rowCount !== revision.rowCount) {
    problems.push(
      `Row count mismatch for "${revision.name}": meta.sqlite has ${revision.rowCount}, DuckDB has ${current.rowCount}.`,
    )
  }
  if (actualFingerprint !== revision.fingerprint) {
    problems.push(
      `Fingerprint mismatch for "${revision.name}": meta.sqlite has "${revision.fingerprint}", DuckDB has "${actualFingerprint}".`,
    )
  }
  return problems
}

function orphanedStagingProblems(relations: readonly WarehouseRelation[]): string[] {
  const problems: string[] = []
  for (const relation of relations) {
    if (relation.schema_name === STAGE_SCHEMA || isStagedModelTable(relation.schema_name, relation.name)) {
      problems.push(`Orphaned staging table "${relation.schema_name}.${relation.name}" remains in DuckDB.`)
    }
  }
  return problems
}

function stuckSyncRunProblems(meta: MetaDatabase): string[] {
  return meta.syncRuns
    .runningRuns()
    .map(
      (run) =>
        `Stuck sync_runs row "${run.id}" for source "${run.sourceId}" remains in "running" state (started at ${run.startedAt}).`,
    )
}

export async function assertEngineConsistency(engine: Engine): Promise<void> {
  const db = engine['db'] as DuckDB
  const meta = engine['meta'] as MetaDatabase
  const relations = await listWarehouseRelations(db)
  const present = new Set(relations.map((relation) => `${relation.schema_name}.${relation.name}`))
  const revisionProblems = await Promise.all(
    meta.tables.tables().map((revision) => auditTableRevision(db, revision, present)),
  )
  const problems: string[] = [
    ...revisionProblems.flat(),
    ...orphanedStagingProblems(relations),
    ...stuckSyncRunProblems(meta),
  ]

  if (problems.length === 0) return
  const listed = problems.map((problem, index) => `  ${index + 1}. ${problem}`)
  throw new Error(
    `Engine consistency audit failed (${problems.length} ${problems.length === 1 ? 'issue' : 'issues'}). ` +
      'Fix the DuckDB/meta.sqlite divergence, or pass { allowInconsistentState: true } to openTestEngine ' +
      `only when the test intentionally leaves a mid-crash or broken-schema state:\n${listed.join('\n')}`,
  )
}

const inconsistentAllowed = new Set<Engine>()

export function allowInconsistentEngine(engine: Engine, allow?: boolean): void {
  if (allow) inconsistentAllowed.add(engine)
}

export async function closeEngineWithAudit(engine: Engine): Promise<void> {
  const checkConsistency = !inconsistentAllowed.delete(engine)
  try {
    await engine['stopWork']()
    if (checkConsistency) await assertEngineConsistency(engine)
  } finally {
    await engine['closeStores']()
  }
}
