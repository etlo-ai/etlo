import { defineConnector, type ReadMessage, type StreamSchema } from '@etlo/connector-sdk'
import type { DuckDB } from '../db/duckdb.ts'
import { qualified } from '../db/sql.ts'
import type { WriteMode } from '../shared/types.ts'
import type { Engine } from '../engine.ts'
import {
  duckdbOf,
  hangUntilStopped,
  inProcess,
  metaOf,
  onceForAllTests,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { resetWarehouseAndMeta } from '../testing/sync-reset.ts'

export type Row = { id: number; value: string | number }

export const feed = {
  pages: [] as Row[][],
  cut: undefined as { page: number; after: number; how: 'throw' | 'hang' } | undefined,
  columns: { id: 'BIGINT', value: 'VARCHAR' } as StreamSchema['columns'],
  streams: ['items'],
  syncMode: 'incremental' as StreamSchema['syncMode'],
}

let reached = Promise.withResolvers<void>()

export const connector = defineConnector({
  id: 'test',
  name: 'Test',
  version: '0.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  async discover() {
    return feed.streams.map((name) => ({
      name,
      primaryKey: ['id'],
      syncMode: feed.syncMode,
      columns: feed.columns,
    }))
  },
  async *read(ctx, { state }): AsyncGenerator<ReadMessage> {
    const start = (state as { page?: number } | undefined)?.page ?? 0
    for (let page = start; page < feed.pages.length; page++) {
      const records = feed.pages[page]!
      const cut = feed.cut?.page === page ? feed.cut : undefined
      if (cut) {
        if (cut.after > 0) yield { type: 'records', records: records.slice(0, cut.after) }
        if (cut.how === 'hang') {
          reached.resolve()
          await hangUntilStopped(ctx)
        }
        throw new Error('connection reset')
      }
      yield { type: 'records', records }
      yield { type: 'checkpoint', state: { page: page + 1 } }
    }
  },
})

const syncModeFor = (mode: WriteMode): StreamSchema['syncMode'] =>
  mode === 'overwrite' ? 'snapshot' : 'incremental'

const sharedEngine = onceForAllTests(() => openTestEngine({ ...inProcess([connector]), blank: true }))

export async function openWith(mode: WriteMode) {
  Object.assign(feed, {
    pages: [],
    cut: undefined,
    columns: { id: 'BIGINT', value: 'VARCHAR' },
    streams: ['items'],
    syncMode: syncModeFor(mode),
  })
  const engine = await sharedEngine()
  await resetWarehouseAndMeta(engine, ['test'])
  await workspaceOf(engine).saveSource({
    id: 'test',
    name: 'Test',
    connector: 'test',
    config: {},
    streams: { items: { mode } },
  })
  return engine
}

export async function contents(engine: Engine, table = 'items') {
  const columns = await duckdbOf(engine).rows<{ name: string }>(
    `select column_name as name from information_schema.columns where table_schema = 'test' and table_name = '${table}'`,
  )
  const order = columns.some((c) => c.name === '_synced_at') ? 'id, _synced_at, value' : 'id, value'
  const rows = await duckdbOf(engine).rows<{ id: number; value: string }>(
    `select id::int as id, value::varchar as value from ${qualified('test', table)} order by ${order}`,
  )
  return rows.map((row) => `${row.id}:${row.value}`)
}

export async function checkpoint(engine: Engine) {
  const [row] = await duckdbOf(engine).rows<{ state: string }>(
    `select state from _sync.stream_state where source_id = 'test' and stream = 'items'`,
  )
  return row ? JSON.parse(row.state) : undefined
}

export async function revision(engine: Engine, table = 'items') {
  const tables = metaOf(engine).tables.tables()
  const found = tables.find((t) => t.name === `test.${table}`)
  if (!found) throw new Error(`test.${table} has no recorded revision yet: sync it before reading one`)
  return found.revision
}

export async function lastRun(engine: Engine) {
  const runs = metaOf(engine).syncRuns.latestRuns()
  const run = runs.find((r) => r.sourceId === 'test')
  return run && { status: run.status, error: run.error }
}

export async function writerRows<T = Record<string, unknown>>(db: DuckDB, sql: string) {
  return db.write(async (conn) => {
    const reader = await conn.runAndReadAll(sql)
    const types = reader.columnTypes().map((type) => type.toString())
    const names = reader.columnNames()
    const rows = reader.getRowObjectsJson() as Record<string, unknown>[]
    for (const row of rows) {
      for (const [i, name] of names.entries()) {
        if (typeof row[name] === 'string' && /^(BIGINT|INTEGER|DOUBLE)/.test(types[i]!)) {
          row[name] = Number(row[name])
        }
      }
    }
    return rows as T[]
  })
}

export async function stageTables(engine: Engine) {
  return writerRows(
    duckdbOf(engine),
    `select table_name from duckdb_tables()
     where schema_name = '_sync_stage' or (database_name = 'temp' and schema_name = 'main')`,
  )
}

export async function syncAndStop(engine: Engine) {
  reached = Promise.withResolvers<void>()
  const run = engine.sync(owner, 'test')
  await Promise.race([
    reached.promise,
    run.then(() => Promise.reject(new Error('The sync ended before reaching the cut'))),
  ])
  await engine.stopSync(owner, 'test')
  return run
}

export const P0: Row[] = [
  { id: 1, value: 'a' },
  { id: 2, value: 'b' },
]
export const P1: Row[] = [
  { id: 2, value: 'b2' },
  { id: 3, value: 'c' },
]
export const P2: Row[] = [
  { id: 4, value: 'd' },
  { id: 5, value: 'e' },
]
export const P3: Row[] = [
  { id: 1, value: 'a3' },
  { id: 6, value: 'f' },
]
