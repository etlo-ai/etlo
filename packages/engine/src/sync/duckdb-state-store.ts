import type { DuckDBConnection } from '@duckdb/node-api'
import type { LandedNames, StreamLayout, StreamSchema, TableLayout } from '@etlo/connector-sdk'
import type { DuckDB } from '../db/duckdb.ts'
import { systemClock, type Clock } from '../shared/clock.ts'
import { STAGE_SCHEMA, SYNC_SCHEMA } from '../shared/warehouse-names.ts'
import { literal, qualified } from '../db/sql.ts'
import type { WriteMode } from '../shared/types.ts'
import {
  type OpenOptions,
  type ScheduledSnapshot,
  type ShapeChanged,
  type StateStore,
  resyncDue,
  resyncDueMarkingNothing,
  snapshotAgeDue,
  snapshotDue,
} from './destination.ts'
import {
  type LandedStream,
  type LandedTable,
  type LandedTables,
  type LiveTypes,
  seenName,
  seenTablesPrefix,
} from './landed-table.ts'

const SAVED_STATE = `${SYNC_SCHEMA}.stream_state`
const STREAM_MODE = `${SYNC_SCHEMA}.stream_mode`
const STREAM_KEY = `${SYNC_SCHEMA}.stream_key`
const SOURCE_STATE = `${SYNC_SCHEMA}.source_state`
const STREAM_SNAPSHOT = `${SYNC_SCHEMA}.stream_snapshot`
const STREAM_NAMES = `${SYNC_SCHEMA}.stream_names`
const STREAM_RESYNC = `${SYNC_SCHEMA}.stream_resync`

export const MARKS_DELETES: readonly WriteMode[] = ['merge', 'append_history']

interface StoredNames {
  stream: string
  source: string
  column_sources: string
}

const LANDED_NAMES = `
  select n.stream, n.source, n.column_sources, list(c.column_name) as landed_columns
  from ${STREAM_NAMES} n
  join duckdb_columns() c
    on c.database_name = current_database() and c.schema_name = n.source_id and c.table_name = n.stream
  where n.source_id = $namespace
  group by n.stream, n.source, n.column_sources
  order by n.stream`

export async function liveColumnTypes(conn: DuckDBConnection, namespace: string, table: string) {
  const reader = await conn.runAndReadAll(
    `select column_name, data_type from duckdb_columns()
     where database_name = current_database() and schema_name = $schema and table_name = $table`,
    { schema: namespace, table },
  )
  const rows = reader.getRowObjectsJson() as { column_name: string; data_type: string }[]
  return new Map(rows.map((row) => [row.column_name, row.data_type]))
}

export async function liveTypesOf(
  conn: DuckDBConnection,
  { layout, namespace }: LandedStream,
): Promise<LiveTypes> {
  const names = [layout.table.name, ...layout.children.map((child) => child.name)]
  const live = new Map<string, Map<string, string>>(names.map((name) => [name, new Map()]))
  const [single] = names
  if (names.length === 1 && single !== undefined) {
    live.set(single, await liveColumnTypes(conn, namespace, single))
    return live
  }
  const list = names.map(literal).join(', ')
  const reader = await conn.runAndReadAll(
    `select table_name, column_name, data_type from duckdb_columns()
     where database_name = current_database() and schema_name = $schema and table_name in (${list})`,
    { schema: namespace },
  )
  const rows = reader.getRowObjectsJson() as { table_name: string; column_name: string; data_type: string }[]
  for (const row of rows) live.get(row.table_name)?.set(row.column_name, row.data_type)
  return live
}

export class DuckDBStateStore implements StateStore {
  constructor(
    private readonly db: DuckDB,
    private readonly clock: Clock = systemClock,
  ) {}

  async get(namespace: string, stream: string) {
    const [saved] = await this.db.rows<{ state: string }>(
      `select state from ${SAVED_STATE} where source_id = $namespace and stream = $stream`,
      { namespace, stream },
    )
    return saved ? JSON.parse(saved.state) : undefined
  }

  async sourceState(namespace: string) {
    const [saved] = await this.db.rows<{ state: string }>(
      `select state from ${SOURCE_STATE} where source_id = $namespace`,
      { namespace },
    )
    return saved ? JSON.parse(saved.state) : undefined
  }

  async put(namespace: string, stream: string, state: unknown) {
    await this.db.write((conn) => saveState(conn, namespace, stream, state, this.clock()))
  }

  async clear(namespace: string, stream: string) {
    await this.db.write((conn) => clearState(conn, namespace, stream))
  }

  async resync(namespace: string, streams: readonly string[]) {
    await this.db.transaction(async (conn) => {
      for (const stream of streams) {
        await clearState(conn, namespace, stream)
        await conn.run(`drop table if exists ${qualified(STAGE_SCHEMA, seenName(namespace, stream))}`)
        await conn.run(
          `insert or replace into ${STREAM_RESYNC} values ($namespace, $stream, epoch_ms($ms::bigint))`,
          {
            namespace,
            stream,
            ms: this.clock().getTime(),
          },
        )
      }
    })
  }

  async landedNames(namespace: string): Promise<LandedNames[]> {
    const rows = await this.db.rows<StoredNames & { landed_columns: string[] }>(LANDED_NAMES, { namespace })
    return rows.map(({ stream, source, column_sources, landed_columns }) => {
      const landed = new Set(landed_columns)
      const columns = Object.entries(JSON.parse(column_sources) as Record<string, string>)
        .filter(([column]) => landed.has(column))
        .map(([column, columnSource]) => ({ name: column, source: columnSource }))
      return { name: stream, source, columns }
    })
  }

  async keepNames(namespace: string, streams: StreamSchema[]) {
    const named = streams.filter((stream) => stream.sourceNames !== undefined)
    if (named.length === 0) return
    await this.db.transaction(async (conn) => {
      const reader = await conn.runAndReadAll(
        `select stream, source, column_sources from ${STREAM_NAMES} where source_id = $namespace`,
        { namespace },
      )
      const existing = new Map(
        reader.getRowObjectsJson().map((row): [string, StoredNames] => {
          const entry: StoredNames = {
            stream: String(row.stream),
            source: String(row.source),
            column_sources: String(row.column_sources),
          }
          return [entry.stream, entry]
        }),
      )
      for (const { name, sourceNames } of named) {
        if (!sourceNames) continue
        const kept = existing.get(name)
        const sameSource = kept !== undefined && kept.source === sourceNames.stream
        const earlier = sameSource ? (JSON.parse(kept.column_sources) as Record<string, string>) : {}
        await conn.run(
          `insert or replace into ${STREAM_NAMES} values ($namespace, $stream, $source, $columns)`,
          {
            namespace,
            stream: name,
            source: sourceNames.stream,
            columns: JSON.stringify({ ...earlier, ...sourceNames.columnSources }),
          },
        )
      }
    })
  }

  async forget(namespace: string) {
    await this.db.transaction(async (conn) => {
      await conn.run(`delete from ${STREAM_NAMES} where source_id = $namespace`, { namespace })
      await conn.run(`delete from ${SAVED_STATE} where source_id = $namespace`, { namespace })
      await conn.run(`delete from ${STREAM_MODE} where source_id = $namespace`, { namespace })
      await conn.run(`delete from ${STREAM_KEY} where source_id = $namespace`, { namespace })
      await conn.run(`delete from ${STREAM_SNAPSHOT} where source_id = $namespace`, { namespace })
      await conn.run(`delete from ${STREAM_RESYNC} where source_id = $namespace`, { namespace })
      await conn.run(`delete from ${SOURCE_STATE} where source_id = $namespace`, { namespace })
      await dropKeptSeenKeys(conn, namespace)
    })
  }
}

async function dropKeptSeenKeys(conn: DuckDBConnection, namespace: string) {
  const reader = await conn.runAndReadAll(
    `select table_name from duckdb_tables() where schema_name = $schema and starts_with(table_name, $prefix)`,
    { schema: STAGE_SCHEMA, prefix: seenTablesPrefix(namespace) },
  )
  const tables = reader.getRowObjectsJson() as { table_name: string }[]
  for (const { table_name } of tables) await conn.run(`drop table ${qualified(STAGE_SCHEMA, table_name)}`)
}

export function clearState(conn: DuckDBConnection, namespace: string, stream: string) {
  return conn.run(`delete from ${SAVED_STATE} where source_id = $namespace and stream = $stream`, {
    namespace,
    stream,
  })
}

export async function builtInMode(
  conn: DuckDBConnection,
  namespace: string,
  stream: string,
  mode: WriteMode,
) {
  const reader = await conn.runAndReadAll(
    `select mode from ${STREAM_MODE} where source_id = $namespace and stream = $stream`,
    { namespace, stream },
  )
  const [saved] = reader.getRowObjectsJson() as { mode: WriteMode }[]
  if (saved) return saved.mode === mode ? undefined : saved.mode
  await recordMode(conn, namespace, stream, mode)
  return undefined
}

export function recordMode(conn: DuckDBConnection, namespace: string, stream: string, mode: WriteMode) {
  return conn.run(`insert or replace into ${STREAM_MODE} values ($namespace, $stream, $mode)`, {
    namespace,
    stream,
    mode,
  })
}

export async function recordedKey(conn: DuckDBConnection, namespace: string, stream: string) {
  const reader = await conn.runAndReadAll(
    `select key from ${STREAM_KEY} where source_id = $namespace and stream = $stream`,
    { namespace, stream },
  )
  const [saved] = reader.getRowObjectsJson() as { key: string }[]
  return saved ? (JSON.parse(saved.key) as string[]) : null
}

export function keyTypesChanged(
  table: LandedTable,
  live: Map<string, string>,
  named: (column: string) => string,
) {
  return table.keyColumns.flatMap((column) => {
    const held = live.get(column) ?? 'no column'
    const declared = table.liveType(column)
    return held === declared ? [] : [{ column: named(column), from: held, to: declared }]
  })
}

export function keyColumnsChange(from: readonly string[], table: TableLayout): ShapeChanged | null {
  const to = table.primaryKey
  if (JSON.stringify(from) === JSON.stringify(to)) return null
  return { kind: 'key', from, to }
}

export async function keyChangeOf(conn: DuckDBConnection, namespace: string, table: TableLayout) {
  const from = await recordedKey(conn, namespace, table.name)
  if (from === null) {
    await recordKey(conn, namespace, table)
    return null
  }
  return keyColumnsChange(from, table)
}

export function recordKey(conn: DuckDBConnection, namespace: string, table: TableLayout) {
  return conn.run(`insert or replace into ${STREAM_KEY} values ($namespace, $stream, $key)`, {
    namespace,
    stream: table.name,
    key: JSON.stringify(table.primaryKey),
  })
}

export function typeChangeOf(tables: LandedTables): ShapeChanged | null {
  if (tables.keptTypes.length === 0) return null
  const own = tables.own.layout.name
  const changed = tables.keptTypes.map(({ table, column, declared, held }) => ({
    column: table === own ? column : `${table}.${column}`,
    from: held,
    to: declared,
  }))
  return { kind: 'types', changed }
}

export async function savedState(conn: DuckDBConnection, namespace: string, stream: string) {
  const reader = await conn.runAndReadAll(
    `select state from ${SAVED_STATE} where source_id = $namespace and stream = $stream`,
    { namespace, stream },
  )
  const [saved] = reader.getRowObjectsJson() as { state: string }[]
  return saved ? { state: JSON.parse(saved.state) as unknown } : null
}

export function saveState(
  conn: DuckDBConnection,
  namespace: string,
  stream: string,
  state: unknown,
  at: Date = systemClock(),
) {
  return conn.run(
    `insert or replace into ${SAVED_STATE} values ($namespace, $stream, $state, epoch_ms($ms::bigint))`,
    {
      namespace,
      stream,
      state: JSON.stringify(state),
      ms: at.getTime(),
    },
  )
}

async function snapshotHasCommittedChunks(conn: DuckDBConnection, namespace: string, stream: string) {
  const table = seenName(namespace, stream)
  const found = await conn.runAndReadAll(
    'select 1 from duckdb_tables() where schema_name = $schema and table_name = $table',
    { schema: STAGE_SCHEMA, table },
  )
  if (found.getRowObjectsJson().length === 0) return false
  const seen = await conn.runAndReadAll(`select 1 from ${qualified(STAGE_SCHEMA, table)} limit 1`)
  return seen.getRowObjectsJson().length > 0
}

async function lastSnapshotMs(conn: DuckDBConnection, namespace: string, stream: string) {
  const reader = await conn.runAndReadAll(
    `select epoch_ms(completed_at)::double as ms from ${STREAM_SNAPSHOT}
     where source_id = $namespace and stream = $stream`,
    { namespace, stream },
  )
  const [saved] = reader.getRowObjectsJson() as { ms: number }[]
  return saved ? saved.ms : null
}

async function resyncAsked(conn: DuckDBConnection, namespace: string, stream: string) {
  const reader = await conn.runAndReadAll(
    `select 1 from ${STREAM_RESYNC} where source_id = $namespace and stream = $stream`,
    { namespace, stream },
  )
  return reader.getRowObjectsJson().length > 0
}

function resyncDone(conn: DuckDBConnection, namespace: string, stream: string) {
  return conn.run(`delete from ${STREAM_RESYNC} where source_id = $namespace and stream = $stream`, {
    namespace,
    stream,
  })
}

export async function recordSnapshot(conn: DuckDBConnection, namespace: string, stream: string, at: Date) {
  await conn.run(
    `insert or replace into ${STREAM_SNAPSHOT} values ($namespace, $stream, epoch_ms($ms::bigint))`,
    {
      namespace,
      stream,
      ms: at.getTime(),
    },
  )
  await resyncDone(conn, namespace, stream)
}

async function unkeyedResyncSnapshot(
  conn: DuckDBConnection,
  options: OpenOptions,
  stream: string,
): Promise<ScheduledSnapshot> {
  const connectorReadsAgain =
    options.scheduledSnapshots.readBy === 'the connector' &&
    options.mode !== 'overwrite' &&
    (await resyncAsked(conn, options.namespace, stream))
  return connectorReadsAgain ? { note: resyncDueMarkingNothing(stream) } : 'not due'
}

async function connectorResumesSnapshot(conn: DuckDBConnection, options: OpenOptions, stream: string) {
  return (
    options.scheduledSnapshots.readBy === 'the connector' &&
    (await snapshotHasCommittedChunks(conn, options.namespace, stream))
  )
}

async function dueSnapshotOf(
  conn: DuckDBConnection,
  options: OpenOptions,
  stream: string,
  everyDays: number,
  now: Date,
): Promise<ScheduledSnapshot> {
  const lastMs = await lastSnapshotMs(conn, options.namespace, stream)
  const sinceMs = lastMs === null ? ('never' as const) : now.getTime() - lastMs
  if (sinceMs !== 'never' && !snapshotAgeDue(everyDays, sinceMs)) return 'not due'
  if (await connectorResumesSnapshot(conn, options, stream)) return 'not due'
  if (sinceMs === 'never' && (await savedState(conn, options.namespace, stream)) === null) return 'first read'
  return { note: snapshotDue(stream, everyDays, sinceMs) }
}

export async function scheduledSnapshotOf(
  conn: DuckDBConnection,
  layout: StreamLayout,
  options: OpenOptions,
  now: Date,
): Promise<ScheduledSnapshot> {
  const { everyDays } = options.scheduledSnapshots
  const keyed = layout.table.primaryKey.length > 0
  const stream = layout.table.name
  if (options.fullRead) return 'not due'
  if (!keyed || !MARKS_DELETES.includes(options.mode)) {
    return unkeyedResyncSnapshot(conn, options, stream)
  }
  if (await resyncAsked(conn, options.namespace, stream)) {
    return (await connectorResumesSnapshot(conn, options, stream)) ? 'not due' : { note: resyncDue(stream) }
  }
  if (everyDays === 'never') return 'not due'
  return dueSnapshotOf(conn, options, stream, everyDays, now)
}

export function saveSourceState(
  conn: DuckDBConnection,
  namespace: string,
  state: unknown,
  at: Date = systemClock(),
) {
  return conn.run(
    `insert or replace into ${SOURCE_STATE} values ($namespace, $state, epoch_ms($ms::bigint))`,
    {
      namespace,
      state: JSON.stringify(state),
      ms: at.getTime(),
    },
  )
}

export interface StreamBookkeeping {
  namespace: string
  stream: string
  dropView?: string
  clearCursor: boolean
  snapshotCompleted: boolean
  clearResync: boolean
  now: Date
}

export async function finishStreamBookkeeping(conn: DuckDBConnection, info: StreamBookkeeping) {
  const { namespace, stream, dropView, clearCursor, snapshotCompleted, clearResync, now } = info
  if (dropView !== undefined) await conn.run(`drop view if exists ${qualified(namespace, dropView)}`)
  if (clearCursor) await clearState(conn, namespace, stream)
  if (snapshotCompleted) await recordSnapshot(conn, namespace, stream, now)
  else if (clearResync) await resyncDone(conn, namespace, stream)
}
