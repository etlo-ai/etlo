import type { DuckDBConnection } from '@duckdb/node-api'
import { qualified } from '../db/sql.ts'
import type { WriteMode } from '../shared/types.ts'
import { clusterLiveTable } from './cluster-order.ts'
import {
  createLiveTables,
  currentView,
  keepUndeclared,
  retypeStage,
  type StreamRead,
  type UndeclaredColumns,
} from './duckdb-landing.ts'
import { clearState, liveTypesOf, recordKey, recordMode, saveState } from './duckdb-state-store.ts'
import { LandedTables, type LandedStream, type LandedTable, type LiveTypes } from './landed-table.ts'

export interface RebuildSwapOptions {
  namespace: string
  landed: LandedTables
  mode: WriteMode
  undeclared: UndeclaredColumns
  staged: number
  cursorColumn: string | undefined
  rebuildState: unknown
  applyStaged: (conn: DuckDBConnection) => Promise<unknown>
}

export async function swapRebuiltTables(conn: DuckDBConnection, options: RebuildSwapOptions) {
  const { namespace, landed, mode, undeclared, staged, cursorColumn, rebuildState, applyStaged } = options
  const stream = landed.own.layout.name
  await conn.run(`drop view if exists ${qualified(namespace, currentView(stream))}`)
  for (const table of landed.all) await conn.run(`drop table if exists ${table.liveSql}`)
  await clearState(conn, namespace, stream)
  await recordMode(conn, namespace, stream, mode)
  await recordKey(conn, namespace, landed.own.layout)
  if (mode === 'overwrite') return
  await createLiveTables(conn, namespace, landed, mode, 'empty')
  await keepUndeclared(conn, landed, undeclared)
  if (staged > 0) {
    await applyStaged(conn)
    await clusterLiveTable(conn, landed.own, { cursorColumn, preserveDeletedDefault: true })
  }
  if (rebuildState !== undefined) await saveState(conn, namespace, stream, rebuildState)
}

export function createdOrAlteredTables(landed: LandedTables, live: LiveTypes | undefined) {
  return landed.all.filter((table) => {
    const existing = live?.get(table.layout.name)
    return !existing || table.liveColumnNames.some((column) => !existing.has(column))
  })
}

export interface LandTablesModeOptions {
  namespace: string
  stream: LandedStream
  current: LandedTables
  tablesMode: WriteMode
  read: StreamRead
  staged: number
  rebuildState: unknown
  applyStaged: (
    conn: DuckDBConnection,
    tables: LandedTables,
    mode: WriteMode,
    seenCreated: boolean,
  ) => Promise<unknown>
}

export interface LandTablesModeOutcome {
  mode: WriteMode
  landed: LandedTables
  warnings: readonly string[]
  seenCreated: boolean
  touched: 'all' | LandedTable[]
}

export async function landRebuiltInTablesMode(
  conn: DuckDBConnection,
  options: LandTablesModeOptions,
): Promise<LandTablesModeOutcome> {
  const { namespace, stream, current, tablesMode, read, staged, rebuildState } = options
  const live = await liveTypesOf(conn, stream)
  const landed = LandedTables.forLive(stream, tablesMode, live)
  await retypeStage(conn, namespace, current, landed)
  if (tablesMode === 'overwrite') {
    return { mode: tablesMode, landed, warnings: landed.warnings, seenCreated: false, touched: [] }
  }
  await createLiveTables(conn, namespace, landed, tablesMode, live)
  const altered = createdOrAlteredTables(landed, live)
  const reconcile =
    (tablesMode === 'merge' || tablesMode === 'append_history') &&
    read !== 'incremental' &&
    landed.own.layout.primaryKey.length > 0
  let seenCreated = false
  if (reconcile && landed.seenKeys.length > 0) {
    await conn.run(landed.createSeen)
    seenCreated = true
  }
  const hadStaged = staged > 0
  if (hadStaged) await options.applyStaged(conn, landed, tablesMode, seenCreated)
  if (rebuildState !== undefined) await saveState(conn, namespace, landed.own.layout.name, rebuildState)
  return {
    mode: tablesMode,
    landed,
    warnings: landed.warnings,
    seenCreated,
    touched: hadStaged ? 'all' : altered,
  }
}
