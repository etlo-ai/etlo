import type { DuckDBConnection } from '@duckdb/node-api'
import { parseMemoryLimitBytes } from '../db/duckdb-config.ts'
import { ident, qualified } from '../db/sql.ts'
import type { WriteMode } from '../shared/types.ts'
import { STAGE_SCHEMA } from '../shared/warehouse-names.ts'
import { repeatDeletions } from './append-repeats.ts'
import { clusterLiveTable } from './cluster-order.ts'
import {
  ACTIVE_COLUMN,
  DELETED_COLUMN,
  SYNCED_AT_COLUMN,
  VALID_TO_COLUMN,
  emptyReadKept,
  keptAfterSkip,
  keyChangeWaits,
  type PartitionColumns,
  type ShapeChanged,
} from './destination.ts'
import { dropDeletedColumn, mergeIntoLive } from './duckdb-merge.ts'
import {
  clearState,
  keyColumnsChange,
  keyTypesChanged,
  liveColumnTypes,
  recordKey,
  recordedKey,
} from './duckdb-state-store.ts'
import {
  SEQ_COLUMN,
  type KeyBucket,
  type LandedTable,
  type LandedTables,
  type LiveTypes,
  type ReadPart,
} from './landed-table.ts'
import { retypeRows } from './retyping.ts'

export interface StatementBounds {
  keysPerBucket: number
  rowsPerPart: number
}

const MIN_KEYS_PER_BUCKET = 250_000
const MAX_KEYS_PER_BUCKET = 50_000_000
const KEYS_PER_256_MIB = 2_500_000
const BUCKET_MEMORY_UNIT_BYTES = 256 * 1024 ** 2

export const DEFAULT_ROWS_PER_PART = 100_000

export function keysPerBucketForMemory(memoryLimit: string): number {
  const bytes = parseMemoryLimitBytes(memoryLimit)
  if (bytes === undefined) return MIN_KEYS_PER_BUCKET
  const scaled = Math.floor((bytes / BUCKET_MEMORY_UNIT_BYTES) * KEYS_PER_256_MIB)
  return Math.min(MAX_KEYS_PER_BUCKET, Math.max(MIN_KEYS_PER_BUCKET, scaled))
}

export const currentView = (stream: string) => `${stream}__current`

export type StreamRead =
  | 'snapshot'
  | 'incremental'
  | 'scheduled snapshot'
  | 'snapshot in a read for the whole source'
  | 'snapshot ended in a read for the whole source'

export const READS_WHOLE_SOURCE: readonly StreamRead[] = [
  'snapshot in a read for the whole source',
  'snapshot ended in a read for the whole source',
]

export type UndeclaredColumns = Map<string, [string, string][]>

type Replaced = 'replaced' | { warning: string }

interface ApplyStageOptions {
  landed: LandedTables
  mode: WriteMode
  keyed: boolean
  cursorColumn: string | undefined
  reconcile: boolean
  seenFromSeq: number
  hasTombstones?: boolean
}

interface ReplaceLiveOptions {
  namespace: string
  landed: LandedTables
  undeclared: UndeclaredColumns
  skipped: PartitionColumns[]
  skippedAll: boolean
  keyed: boolean
  seq: number
  bounds: StatementBounds
  cursorColumn: string | undefined
}

interface MarkUnseenOptions {
  landed: LandedTables
  history: boolean
  read: StreamRead
  skipped: PartitionColumns[]
  bounds: StatementBounds
}

async function createLiveTable(
  conn: DuckDBConnection,
  table: LandedTable,
  existing: ReadonlyMap<string, string> | undefined,
) {
  if (!existing) {
    for (const statement of table.createLive) await conn.run(statement)
    return
  }
  const [createTable, ...alterColumns] = table.createLive
  if (existing.size === 0) {
    if (createTable) await conn.run(createTable)
    return
  }
  for (const [index, name] of table.liveColumnNames.entries()) {
    const alter = alterColumns[index]
    if (alter && !existing.has(name)) await conn.run(alter)
  }
}

export async function createLiveTables(
  conn: DuckDBConnection,
  namespace: string,
  landed: LandedTables,
  mode: WriteMode,
  live?: LiveTypes | 'empty',
): Promise<boolean> {
  const empty = new Map<string, string>()
  for (const table of landed.all) {
    await createLiveTable(conn, table, live === 'empty' ? empty : live?.get(table.layout.name))
  }
  if (mode === 'append_history') await createCurrentView(conn, namespace, landed)
  if (
    !landed.own.tracksDeleted &&
    live !== 'empty' &&
    live?.get(landed.own.layout.name)?.has(DELETED_COLUMN)
  ) {
    await dropDeletedColumn(conn, landed, mode)
    return true
  }
  return false
}

export async function createCurrentView(conn: DuckDBConnection, namespace: string, landed: LandedTables) {
  const view = qualified(namespace, currentView(landed.own.layout.name))
  await conn.run(`create or replace view ${view} as ${landed.own.currentVersions}`)
}

export async function undeclaredColumns(
  conn: DuckDBConnection,
  namespace: string,
  landed: LandedTables,
): Promise<UndeclaredColumns> {
  const undeclared: UndeclaredColumns = new Map()
  for (const table of landed.all) {
    undeclared.set(
      table.layout.name,
      table.undeclaredIn(await liveColumnTypes(conn, namespace, table.layout.name)),
    )
  }
  return undeclared
}

export async function keepUndeclared(
  conn: DuckDBConnection,
  landed: LandedTables,
  undeclared: UndeclaredColumns,
) {
  for (const table of landed.all) {
    for (const statement of table.keeping(undeclared.get(table.layout.name) ?? [])) {
      await conn.run(statement)
    }
  }
}

export async function retypeStage(
  conn: DuckDBConnection,
  namespace: string,
  current: LandedTables,
  stored: LandedTables,
) {
  for (const table of stored.all) {
    const retyped = table.retypedFrom(current.named(table.layout.name))
    if (retyped.length === 0) continue
    const parentKey = stored.parentKeyHeldBy(table)
    await retypeRows(conn, { namespace, table, retyped, parentKey })
  }
}

export async function emptyStage(conn: DuckDBConnection, landed: LandedTables) {
  for (const table of landed.all) await conn.run(`delete from ${table.stageSql}`)
}

export async function dropStages(conn: DuckDBConnection, landed: LandedTables, seen: 'dropped' | 'kept') {
  for (const table of landed.all) await conn.run(`drop table if exists ${table.stageSql}`)
  if (seen === 'dropped') await conn.run(`drop table if exists ${landed.seen}`)
}

export async function reconcileDeletes(
  conn: DuckDBConnection,
  options: {
    landed: LandedTables
    mode: WriteMode
    history: boolean
    retained: PartitionColumns[] | undefined
    skippedAll: boolean
    reconcile: boolean
    seenCreated: boolean
    read: StreamRead
    skipped: PartitionColumns[]
    bounds: StatementBounds
  },
  warnings: string[],
) {
  let touched = false
  if (options.retained && options.mode !== 'overwrite' && !options.skippedAll) {
    await markRemovedDeleted(conn, options.landed, options.history, options.retained)
    touched = true
  }
  if (options.reconcile && options.seenCreated && !options.skippedAll) {
    const unseen = await markUnseenDeleted(conn, options)
    if (unseen.kind === 'kept') warnings.push(unseen.warning)
    else if (unseen.kind === 'marked') touched = true
  }
  return touched
}

async function prepareAppendStage(
  conn: DuckDBConnection,
  options: ApplyStageOptions,
  hasTombstones: boolean,
) {
  const { landed, keyed, cursorColumn } = options
  if (!landed.own.tracksDeleted && hasTombstones) await discardStagedTombstones(conn, landed)
  if (keyed && cursorColumn && landed.own.hasColumn(cursorColumn)) {
    for (const deletion of repeatDeletions(landed, cursorColumn)) await conn.run(deletion)
  }
}

export async function applyStage(conn: DuckDBConnection, options: ApplyStageOptions) {
  const { landed, mode, reconcile, seenFromSeq } = options
  const hasTombstones = options.hasTombstones ?? true
  if (mode === 'append') await prepareAppendStage(conn, options, hasTombstones)
  for (const child of landed.children) await applyChild(conn, landed, mode, child)
  await applyOwn(conn, landed, mode, hasTombstones)
  if (reconcile) await conn.run(landed.recordSeen(seenFromSeq))
  await emptyStage(conn, landed)
}

async function discardStagedTombstones(conn: DuckDBConnection, landed: LandedTables) {
  const seq = ident(SEQ_COLUMN)
  const deleted = ident(DELETED_COLUMN)
  for (const child of landed.children) {
    await conn.run(
      `delete from ${child.stageSql} where ${seq} in (select ${seq} from ${landed.own.stageSql} where ${deleted} = true)`,
    )
  }
  await conn.run(`delete from ${landed.own.stageSql} where ${deleted} = true`)
}

async function applyChild(conn: DuckDBConnection, landed: LandedTables, mode: WriteMode, child: LandedTable) {
  if (mode === 'append') {
    await conn.run(
      `insert into ${child.liveSql} by name select ${child.asLive} from ${child.stageSql} ${child.inReadOrder}`,
    )
    return
  }
  await conn.run(
    `delete from ${child.liveSql} c where exists (select 1 from ${landed.own.stageSql} s where ${child.keyMatch('c', 's')})`,
  )
  await conn.run(
    `insert into ${child.liveSql} by name select ${child.asLive} from ${child.stageSql}
     where ${landed.itemsOfLatest()} ${child.inReadOrder}`,
  )
}

async function applyOwn(
  conn: DuckDBConnection,
  landed: LandedTables,
  mode: WriteMode,
  hasTombstones: boolean,
) {
  const { liveSql, stageSql, asLive, inReadOrder } = landed.own
  switch (mode) {
    case 'merge':
      await conn.run(mergeIntoLive(landed.own, hasTombstones))
      break
    case 'append':
      await conn.run(`insert into ${liveSql} by name select ${asLive} from ${stageSql} ${inReadOrder}`)
      break
    case 'append_history':
      await appendVersions(conn, landed)
      break
    case 'overwrite':
      break
  }
}

async function appendVersions(conn: DuckDBConnection, landed: LandedTables) {
  const { liveSql, stageSql, asLive, inReadOrder } = landed.own
  const keyMatch = landed.own.keyMatch('t', 'i')
  const active = ident(ACTIVE_COLUMN)
  await conn.run(
    `update ${liveSql} t set ${ident(VALID_TO_COLUMN)} = now()::timestamp, ${active} = false
     from (select * from ${stageSql} ${landed.latestPerKey}) i
     where t.${active} and ${keyMatch} and not ${landed.own.sameContent('t', 'live', 'i')}`,
  )
  await conn.run(
    `insert into ${liveSql} by name
     select ${asLive} from ${stageSql} i
     where not exists (select 1 from ${liveSql} t where t.${active} and ${keyMatch})
     ${landed.latestPerKey}
     ${inReadOrder}`,
  )
}

export async function replaceLiveTables(
  conn: DuckDBConnection,
  options: ReplaceLiveOptions,
): Promise<Replaced> {
  const { namespace, landed, undeclared, skipped, skippedAll, keyed, seq, bounds, cursorColumn } = options
  const stream = landed.own.layout.name
  const live = await liveColumnTypes(conn, namespace, stream)
  const exists = live.size > 0
  if (skippedAll && exists) return { warning: keptAfterSkip(stream) }
  const hasCarried = exists && skipped.length > 0
  if (hasCarried) {
    const keyChange = await keyChangeSinceBuilt(conn, namespace, landed, live)
    if (keyChange !== null) {
      return { warning: keyChangeWaits(stream, keyChange, { partitions: skipped, unlisted: false }) }
    }
    await carrySkipped(conn, namespace, landed, skipped, live)
  }
  await buildAnew(conn, landed, undeclared, keyed, seq, bounds, cursorColumn, hasCarried)
  await clearState(conn, namespace, stream)
  await recordKey(conn, namespace, landed.own.layout)
  return 'replaced'
}

async function keyChangeSinceBuilt(
  conn: DuckDBConnection,
  namespace: string,
  landed: LandedTables,
  live: Map<string, string>,
) {
  const own = landed.own
  const builtWith = await recordedKey(conn, namespace, own.layout.name)
  const columns = builtWith === null ? null : keyColumnsChange(builtWith, own.layout)
  if (columns !== null) return columns
  const ownChanged = keyTypesChanged(own, live, (column) => column)
  const changed = ownChanged.length > 0 ? ownChanged : await childKeyTypesChanged(conn, namespace, landed)
  return changed.length > 0 ? ({ kind: 'types', changed } satisfies ShapeChanged) : null
}

async function childKeyTypesChanged(conn: DuckDBConnection, namespace: string, landed: LandedTables) {
  const changed: ReturnType<typeof keyTypesChanged> = []
  for (const child of landed.children) {
    const live = await liveColumnTypes(conn, namespace, child.layout.name)
    if (live.size === 0) continue
    changed.push(...keyTypesChanged(child, live, (column) => `${child.layout.name}.${column}`))
  }
  return changed
}

async function buildAnew(
  conn: DuckDBConnection,
  landed: LandedTables,
  undeclared: UndeclaredColumns,
  keyed: boolean,
  seq: number,
  bounds: StatementBounds,
  cursorColumn: string | undefined,
  hasCarried: boolean,
) {
  for (const table of landed.all) {
    await conn.run(
      `create or replace table ${table.liveSql} as select ${table.asLive} from ${table.stageSql} limit 0`,
    )
  }
  await keepUndeclared(conn, landed, undeclared)
  const own = landed.own
  if (hasCarried) {
    await conn.run(
      `insert into ${own.liveSql} by name select ${own.asLive} from ${own.stageSql} where ${own.carried}`,
    )
    for (const child of landed.children) {
      await conn.run(
        `insert into ${child.liveSql} by name select ${child.asLive} from ${child.stageSql} where ${child.carried}`,
      )
    }
  }
  for (let from = 0; from < seq; from += bounds.rowsPerPart) {
    const liveHasRows = hasCarried || from > 0
    await buildPart(conn, landed, keyed, { from, to: Math.min(seq, from + bounds.rowsPerPart) }, liveHasRows)
  }
  await clusterLiveTable(conn, own, { cursorColumn, preserveDeletedDefault: false })
}

async function buildPart(
  conn: DuckDBConnection,
  landed: LandedTables,
  keyed: boolean,
  part: ReadPart,
  liveHasRows: boolean,
) {
  const own = landed.own
  const stagedInPart = `select 1 from ${own.stageSql} s where ${own.inPart(part, 's')}`
  for (const child of landed.children) {
    if (liveHasRows) {
      await conn.run(
        `delete from ${child.liveSql} c where exists (${stagedInPart} and ${child.keyMatch('c', 's')})`,
      )
    }
    await conn.run(
      `insert into ${child.liveSql} by name select ${child.asLive} from ${child.stageSql}
       where ${landed.itemsOfLatest(part)} ${child.inReadOrder}`,
    )
  }
  if (keyed && liveHasRows) {
    await conn.run(
      `delete from ${own.liveSql} t where exists (${stagedInPart} and ${own.keyMatch('t', 's')})`,
    )
  }
  const insertSql = own.tracksDeleted
    ? `select ${own.asLive} from ${own.stageSql} where ${own.inPart(part)} ${landed.latestPerKey} ${own.inReadOrder}`
    : `select ${own.asLive} from (select * from ${own.stageSql} where ${own.inPart(part)} ${landed.latestPerKey})
       where ${ident(DELETED_COLUMN)} is distinct from true ${own.inReadOrder}`
  await conn.run(`insert into ${own.liveSql} by name ${insertSql}`)
}

async function carrySkipped(
  conn: DuckDBConnection,
  namespace: string,
  landed: LandedTables,
  skipped: PartitionColumns[],
  live: Map<string, string>,
) {
  const partitions = landed.own.inPartitions(skipped, 't', live)
  if (partitions === undefined) return
  const liveOnly =
    !landed.own.tracksDeleted && live.has(DELETED_COLUMN)
      ? ` and t.${ident(DELETED_COLUMN)} is distinct from true`
      : ''
  await carry(
    conn,
    namespace,
    landed.own,
    live,
    `from ${landed.own.liveSql} t where (${partitions})${liveOnly}`,
  )
  for (const child of landed.children) {
    const childLive = await liveColumnTypes(conn, namespace, child.layout.name)
    if (childLive.size === 0) continue
    const carried = landed.itemOfCarried(child, 'c')
    await carry(conn, namespace, child, childLive, `from ${child.liveSql} c where ${carried}`)
  }
}

async function carry(
  conn: DuckDBConnection,
  namespace: string,
  table: LandedTable,
  live: Map<string, string>,
  rows: string,
) {
  const { projection, retyped } = table.carriedFrom(live)
  const select = `select ${projection} ${rows}`
  if (retyped.length === 0) {
    await conn.run(`insert into ${table.stageSql} by name ${select}`)
    return
  }
  await retypeRows(conn, { namespace, table, retyped, parentKey: [], carried: select })
}

export type UnseenDeletes = { kind: 'marked' } | { kind: 'kept'; warning: string } | { kind: 'none' }

export async function markUnseenDeleted(
  conn: DuckDBConnection,
  options: MarkUnseenOptions,
): Promise<UnseenDeletes> {
  const { landed, history, read, skipped, bounds } = options
  const live = landed.own.liveSql
  const seen = await count(conn, `select count(*) as n from ${landed.seen}`)
  if (seen === 0 && READS_WHOLE_SOURCE.includes(read)) {
    await markDeleted(conn, landed, history, goneCondition(landed, skipped, 't'))
    return { kind: 'marked' }
  }
  if (seen === 0) {
    const rows = await count(
      conn,
      `select count(*) as n from ${live} t where ${goneCondition(landed, skipped, 't')}`,
    )
    const deletes = landed.own.tracksDeleted ? 'mark' : 'remove'
    return rows > 0
      ? { kind: 'kept', warning: emptyReadKept(landed.own.layout.name, rows, deletes) }
      : { kind: 'none' }
  }
  const buckets = Math.ceil(seen / bounds.keysPerBucket)
  for (let index = 0; index < buckets; index++) {
    await markDeleted(conn, landed, history, goneCondition(landed, skipped, 't', { index, of: buckets }))
  }
  return { kind: 'marked' }
}

async function markRemovedDeleted(
  conn: DuckDBConnection,
  landed: LandedTables,
  history: boolean,
  partitions: PartitionColumns[],
) {
  const condition = `${landed.own.undeleted('t')} and not (${landed.own.inPartitions(partitions, 't')})`
  await markDeleted(conn, landed, history, condition)
}

async function markDeleted(
  conn: DuckDBConnection,
  landed: LandedTables,
  history: boolean,
  condition: string,
) {
  const live = landed.own.liveSql
  for (const child of landed.children) {
    await conn.run(
      `delete from ${child.liveSql} c where exists (select 1 from ${live} t where ${child.keyMatch('c', 't')} and ${condition})`,
    )
  }
  if (history) {
    await addDeletedVersions(conn, landed, condition)
    return
  }
  if (!landed.own.tracksDeleted) {
    await conn.run(`delete from ${live} t where ${condition}`)
    return
  }
  await conn.run(
    `update ${live} t set ${ident(DELETED_COLUMN)} = true, ${ident(SYNCED_AT_COLUMN)} = now()::timestamp
     where ${condition}`,
  )
}

async function addDeletedVersions(conn: DuckDBConnection, landed: LandedTables, gone: string) {
  const live = landed.own.liveSql
  await conn.run(
    `insert into ${live} by name select ${landed.own.asDeletedVersion} from ${live} t where ${gone}`,
  )
  await conn.run(
    `update ${live} t set ${ident(VALID_TO_COLUMN)} = now()::timestamp, ${ident(ACTIVE_COLUMN)} = false
     where ${gone}`,
  )
}

function goneCondition(landed: LandedTables, skipped: PartitionColumns[], alias: string, bucket?: KeyBucket) {
  const own = landed.own
  const inBucket = (row: string) => (bucket ? ` and ${own.inKeyBucket(row, bucket)}` : '')
  const unseen = `not exists (select 1 from ${landed.seen} s where ${own.keyMatch(alias, 's')}${inBucket('s')})`
  const kept = skipped.length > 0 ? ` and not (${own.inPartitions(skipped, alias)})` : ''
  return `${own.undeleted(alias)}${inBucket(alias)} and ${unseen}${kept}`
}

async function count(conn: DuckDBConnection, sql: string) {
  const reader = await conn.runAndReadAll(sql)
  const [row] = reader.getRowObjectsJson() as [{ n: string }]
  return Number(row.n)
}

export async function seenFits(conn: DuckDBConnection, landed: LandedTables) {
  const reader = await conn.runAndReadAll(
    `select column_name, data_type from duckdb_columns()
     where database_name = current_database() and schema_name = $schema and table_name = $table order by column_index`,
    { schema: STAGE_SCHEMA, table: landed.seenTable },
  )
  const rows = reader.getRowObjectsJson() as { column_name: string; data_type: string }[]
  const kept = rows.map((row) => [row.column_name, row.data_type])
  return JSON.stringify(kept) === JSON.stringify(landed.seenKeys)
}
