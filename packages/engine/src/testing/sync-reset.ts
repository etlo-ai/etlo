import { defineConnector } from '@etlo/connector-sdk'
import { DuckDB } from '../db/duckdb.ts'
import type { Engine } from '../engine.ts'
import { duckdbOf, metaOf, onCleanup } from './harness.ts'

const SYNC_TABLES_RESET = [
  'drop schema if exists _sync_stage cascade',
  'create schema if not exists _sync_stage',
  'delete from _sync.stream_state',
  'delete from _sync.stream_mode',
  'delete from _sync.stream_key',
  'delete from _sync.stream_snapshot',
  'delete from _sync.stream_resync',
  'delete from _sync.source_state',
  'delete from _sync.stream_names',
]

export async function resetDuckDbSync(db: DuckDB, schemas: readonly string[]) {
  const drops = schemas.map((schema) => `drop schema if exists "${schema}" cascade`)
  await db.write((conn) => conn.run([...drops, ...SYNC_TABLES_RESET].join('; ')))
}

export async function resetWarehouseAndMeta(engine: Engine, schemas: readonly string[]) {
  await resetDuckDbSync(duckdbOf(engine), schemas)
  const meta = metaOf(engine)
  const sourceIds = new Set([
    ...schemas,
    ...meta.sourceRuntime.all().map((state) => state.sourceId),
    ...meta.syncRuns.latestRuns().map((run) => run.sourceId),
    ...meta.syncRuns.interruptRunningRuns(),
    ...meta.streamRecords.of().map((record) => record.sourceId),
  ])
  for (const sourceId of sourceIds) {
    meta.syncRuns.deleteRuns(sourceId)
    meta.sourceRuntime.delete(sourceId)
  }
  for (const table of meta.tables.tables()) meta.tables.forgetTable(table.name)
}

export function createMemoryDuckDbPool() {
  const pool: DuckDB[] = []
  return {
    async borrow(schemas: readonly string[]) {
      const db = pool.pop() ?? (await DuckDB.open(':memory:'))
      await resetDuckDbSync(db, schemas)
      onCleanup(async () => {
        await resetDuckDbSync(db, schemas)
        pool.push(db)
      })
      return db
    },
    closeAll: () => Promise.all(pool.splice(0).map((db) => db.close())),
  }
}

export function oneRowConnector(id: string, stream = 'items', wait?: Promise<void>) {
  return defineConnector({
    id,
    name: id,
    version: '0.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [
      { name: stream, syncMode: 'snapshot', primaryKey: ['id'], columns: { id: 'BIGINT' } },
    ],
    async *read() {
      if (wait) await wait
      yield { type: 'records', records: [{ id: 1 }] }
    },
  })
}
