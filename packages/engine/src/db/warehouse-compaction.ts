import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import { errorMessage } from '@etlo/connector-sdk'
import { chmod, rename, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import type { Logger } from '../shared/log.ts'
import {
  duckdbConfig,
  WAREHOUSE_STORAGE_VERSION,
  type CompactionThresholds,
  type DuckDBSettings,
} from './duckdb-config.ts'
import { literal, qualified } from './sql.ts'
import type { Warehouse } from './warehouse.ts'
import { reclusterDriftedTables } from './warehouse-recluster.ts'

export interface WarehouseStorageUsage {
  blockSizeBytes: number
  totalBlocks: number
  usedBlocks: number
  freeBlocks: number
  totalBytes: number
  usedBytes: number
  freeBytes: number
  freeRatio: number
}

export interface CompactionOptions {
  thresholds?: CompactionThresholds
  force?: boolean
  onlyWhenIdle?: boolean
  recluster?: boolean
}

type CompactionSkipReason = 'closed' | 'in-memory' | 'already-running' | 'busy' | 'below-threshold'

export type CompactionResult =
  | {
      status: 'compacted'
      bytesBefore: number
      bytesAfter: number
      reclaimedBytes: number
      reclusteredTables: string[]
      usageBefore: WarehouseStorageUsage
      usageAfter: WarehouseStorageUsage
    }
  | {
      status: 'skipped'
      reason: CompactionSkipReason
      usage?: WarehouseStorageUsage
    }

interface TableCountSnapshot {
  schema: string
  table: string
  rowCount: number
}

interface WarehouseIntegritySnapshot {
  schemas: string[]
  tables: TableCountSnapshot[]
  views: { schema: string; view: string }[]
  macros: { schema: string; name: string }[]
}

export interface CompactWarehouseFileOptions {
  sourcePath: string
  compactPath: string
  settings: DuckDBSettings
  expectedSnapshot: WarehouseIntegritySnapshot
}

export interface RunWarehouseCompactionOptions {
  path: string
  settings: DuckDBSettings
  thresholds: CompactionThresholds
  force: boolean
  recluster: boolean
  isClosed: () => boolean
  writer: () => DuckDBConnection
  closeHandle: () => void
  isHandleOpen: () => boolean
  reopenHandle: () => Promise<void>
}

export const DEFAULT_COMPACTION_THRESHOLDS: CompactionThresholds = {
  minFreeRatio: 0.35,
  minReclaimableBytes: 64 * 1024 * 1024,
  minAbsoluteFreeBytes: 512 * 1024 * 1024,
}

const COMPACT_SOURCE_CATALOG = '__etlo_src'
const COMPACT_TARGET_CATALOG = '__etlo_compact'
const SYSTEM_SCHEMAS = ['information_schema', 'pg_catalog']

export function compactionPaths(warehousePath: string) {
  const compactPath = `${warehousePath}.compact`
  return {
    compactPath,
    compactWalPath: `${compactPath}.wal`,
    compactTempDir: `${compactPath}.tmp`,
  }
}

export async function sweepCompactionArtifacts(warehousePath: string): Promise<string[]> {
  const { compactPath, compactWalPath, compactTempDir } = compactionPaths(warehousePath)
  const removed: string[] = []
  for (const target of [compactPath, compactWalPath, compactTempDir]) {
    if (!existsSync(target)) continue
    await rm(target, { recursive: true, force: true })
    removed.push(target)
  }
  return removed
}

export function sanitizeCompactionError(error: unknown, encryptionKey: string | undefined): Error {
  const raw = errorMessage(error)
  const message = encryptionKey ? raw.replaceAll(encryptionKey, '[warehouse key]') : raw
  // DuckDB: omit `cause` so an uncaught error chain never prints the raw ATTACH statement containing the warehouse key.
  return new Error(message)
}

export async function loadHttpfs(conn: DuckDBConnection) {
  try {
    await conn.run('install httpfs')
  } catch (error) {
    throw new Error(
      "The warehouse encryption needs DuckDB's httpfs extension, which is downloaded once (about 16 MB). Connect to the internet and start the app again. Developers running the engine on its own can set ETLO_PLAIN_WAREHOUSE=1 for an unencrypted warehouse instead.",
      { cause: error },
    )
  }
  try {
    await conn.run('load httpfs')
  } catch (error) {
    throw new Error(
      `DuckDB's httpfs extension is installed but could not be loaded, so the encrypted warehouse can't open: ${errorMessage(error)}`,
      { cause: error },
    )
  }
}

export function needsCompaction(
  usage: WarehouseStorageUsage,
  thresholds: CompactionThresholds = DEFAULT_COMPACTION_THRESHOLDS,
): boolean {
  if (usage.totalBlocks <= 0) return false
  const meetsRatio =
    usage.freeRatio > thresholds.minFreeRatio && usage.freeBytes > thresholds.minReclaimableBytes
  const meetsAbsolute =
    thresholds.minAbsoluteFreeBytes !== undefined && usage.freeBytes >= thresholds.minAbsoluteFreeBytes
  return meetsRatio || meetsAbsolute
}

export async function readStorageUsage(conn: DuckDBConnection): Promise<WarehouseStorageUsage> {
  const reader = await conn.runAndReadAll(
    `select total_blocks, used_blocks, free_blocks, block_size
     from pragma_database_size()
     where database_name = current_database()`,
  )
  const row = reader.getRowObjectsJson()[0] as
    | {
        total_blocks?: string | number
        used_blocks?: string | number
        free_blocks?: string | number
        block_size?: string | number
      }
    | undefined
  if (!row) {
    return {
      blockSizeBytes: 0,
      totalBlocks: 0,
      usedBlocks: 0,
      freeBlocks: 0,
      totalBytes: 0,
      usedBytes: 0,
      freeBytes: 0,
      freeRatio: 0,
    }
  }
  const blockSizeBytes = Number(row.block_size ?? 0)
  const totalBlocks = Number(row.total_blocks ?? 0)
  const usedBlocks = Number(row.used_blocks ?? 0)
  const freeBlocks = Number(row.free_blocks ?? 0)
  return {
    blockSizeBytes,
    totalBlocks,
    usedBlocks,
    freeBlocks,
    totalBytes: totalBlocks * blockSizeBytes,
    usedBytes: usedBlocks * blockSizeBytes,
    freeBytes: freeBlocks * blockSizeBytes,
    freeRatio: totalBlocks > 0 ? freeBlocks / totalBlocks : 0,
  }
}

async function listSchemas(conn: DuckDBConnection): Promise<string[]> {
  const reader = await conn.runAndReadAll(
    `select schema_name from duckdb_schemas()
     where database_name = current_database()
       and schema_name not in (${SYSTEM_SCHEMAS.map(literal).join(', ')})
     order by schema_name`,
  )
  return (reader.getRowObjectsJson() as { schema_name: string }[]).map((row) => row.schema_name)
}

async function listTablesAndViews(conn: DuckDBConnection) {
  const excluded = SYSTEM_SCHEMAS.map(literal).join(', ')
  const [tablesReader, viewsReader] = await Promise.all([
    conn.runAndReadAll(
      `select schema_name, table_name from duckdb_tables()
       where database_name = current_database()
         and schema_name not in (${excluded})
       order by schema_name, table_name`,
    ),
    conn.runAndReadAll(
      `select schema_name, view_name from duckdb_views()
       where database_name = current_database()
         and schema_name not in (${excluded})
       order by schema_name, view_name`,
    ),
  ])
  const baseTables = (tablesReader.getRowObjectsJson() as { schema_name: string; table_name: string }[]).map(
    (row) => ({ schema: row.schema_name, table: row.table_name }),
  )
  const views = (viewsReader.getRowObjectsJson() as { schema_name: string; view_name: string }[]).map(
    (row) => ({ schema: row.schema_name, view: row.view_name }),
  )
  return { baseTables, views }
}

async function listMacros(conn: DuckDBConnection): Promise<{ schema: string; name: string }[]> {
  const reader = await conn.runAndReadAll(
    `select distinct schema_name, function_name from duckdb_functions()
     where database_name = current_database()
       and function_type = 'macro'
     order by schema_name, function_name`,
  )
  return (reader.getRowObjectsJson() as { schema_name: string; function_name: string }[]).map((row) => ({
    schema: row.schema_name,
    name: row.function_name,
  }))
}

const COUNT_BATCH_SIZE = 32

async function countTablesBatch(
  conn: DuckDBConnection,
  entries: readonly { schema: string; table: string }[],
): Promise<TableCountSnapshot[]> {
  if (entries.length === 0) return []
  const tables: TableCountSnapshot[] = []
  for (let start = 0; start < entries.length; start += COUNT_BATCH_SIZE) {
    const chunk = entries.slice(start, start + COUNT_BATCH_SIZE)
    const union = chunk
      .map(
        (entry, index) =>
          `select ${index} as idx, count(*)::bigint as n from ${qualified(entry.schema, entry.table)}`,
      )
      .join(' union all ')
    const reader = await conn.runAndReadAll(`select idx, n from (${union}) order by idx`)
    const rows = reader.getRowObjectsJson() as { idx: number | string; n?: number | string }[]
    for (const row of rows) {
      const entry = chunk[Number(row.idx)]
      if (entry) tables.push({ ...entry, rowCount: Number(row.n ?? 0) })
    }
  }
  return tables
}

async function captureIntegritySnapshot(conn: DuckDBConnection): Promise<WarehouseIntegritySnapshot> {
  const [schemas, { baseTables, views }, macros] = await Promise.all([
    listSchemas(conn),
    listTablesAndViews(conn),
    listMacros(conn),
  ])
  const tables = await countTablesBatch(conn, baseTables)
  return { schemas, tables, views, macros }
}

function assertSetsMatch(kind: string, expected: readonly string[], actual: readonly string[]) {
  const actualSet = new Set(actual)
  const missing = expected.filter((item) => !actualSet.has(item))
  if (missing.length > 0) {
    throw new Error(
      `Compacted warehouse verification failed: missing ${kind} (${missing.join(', ')}). The live warehouse was left untouched.`,
    )
  }
}

async function verifyIntegritySnapshot(
  conn: DuckDBConnection,
  expected: WarehouseIntegritySnapshot,
): Promise<void> {
  const actual = await captureIntegritySnapshot(conn)
  assertSetsMatch('schemas', expected.schemas, actual.schemas)
  assertSetsMatch(
    'tables',
    expected.tables.map((t) => `${t.schema}.${t.table}`),
    actual.tables.map((t) => `${t.schema}.${t.table}`),
  )
  assertSetsMatch(
    'views',
    expected.views.map((v) => `${v.schema}.${v.view}`),
    actual.views.map((v) => `${v.schema}.${v.view}`),
  )
  assertSetsMatch(
    'macros',
    expected.macros.map((m) => `${m.schema}.${m.name}`),
    actual.macros.map((m) => `${m.schema}.${m.name}`),
  )
  const actualCounts = new Map(actual.tables.map((t) => [`${t.schema}.${t.table}`, t.rowCount]))
  for (const table of expected.tables) {
    const key = `${table.schema}.${table.table}`
    const actualCount = actualCounts.get(key)
    if (actualCount !== table.rowCount) {
      throw new Error(
        `Compacted warehouse verification failed: ${key} has ${actualCount} rows instead of ${table.rowCount}. The live warehouse was left untouched.`,
      )
    }
  }
  for (const view of expected.views) {
    await conn.run(`select 1 from ${qualified(view.schema, view.view)} limit 0`)
  }
}

function attachOptions(key: string | undefined, extra: string[]): string {
  const parts = key === undefined ? [...extra] : [`encryption_key ${literal(key)}`, ...extra]
  return parts.length > 0 ? ` (${parts.join(', ')})` : ''
}

export async function compactWarehouseFile(
  options: CompactWarehouseFileOptions,
): Promise<{ bytesBefore: number; bytesAfter: number }> {
  const { sourcePath, compactPath, settings, expectedSnapshot } = options
  const key = settings.encryptionKey
  const { compactWalPath, compactTempDir } = compactionPaths(sourcePath)
  const wants = {
    externalAccess: true,
    defaultTempDirectory: compactTempDir,
    encrypted: key !== undefined,
  }
  let instance: DuckDBInstance | undefined
  let conn: DuckDBConnection | undefined
  try {
    const bytesBefore = (await stat(sourcePath)).size
    await rm(compactPath, { force: true })
    await rm(compactWalPath, { force: true })
    await rm(compactTempDir, { recursive: true, force: true })
    instance = await DuckDBInstance.create(':memory:', duckdbConfig(settings, wants))
    conn = await instance.connect()
    if (key !== undefined) await loadHttpfs(conn)
    const srcOpts = attachOptions(key, ['read_only'])
    const dstOpts = attachOptions(key, [`storage_version ${literal(WAREHOUSE_STORAGE_VERSION)}`])
    await conn.run(`attach ${literal(sourcePath)} as ${COMPACT_SOURCE_CATALOG}${srcOpts}`)
    await conn.run(`attach ${literal(compactPath)} as ${COMPACT_TARGET_CATALOG}${dstOpts}`)
    await conn.run(`copy from database ${COMPACT_SOURCE_CATALOG} to ${COMPACT_TARGET_CATALOG}`)
    await conn.run(`checkpoint ${COMPACT_TARGET_CATALOG}`)
    await conn.run(`use ${COMPACT_TARGET_CATALOG}`)
    await verifyIntegritySnapshot(conn, expectedSnapshot)
    await conn.run('use memory')
    await conn.run(`detach ${COMPACT_TARGET_CATALOG}`)
    await conn.run(`detach ${COMPACT_SOURCE_CATALOG}`)
    conn.closeSync()
    conn = undefined
    instance.closeSync()
    instance = undefined
    await rm(compactWalPath, { force: true })
    await rm(compactTempDir, { recursive: true, force: true })
    await chmod(compactPath, 0o600)
    const bytesAfter = (await stat(compactPath)).size
    return { bytesBefore, bytesAfter }
  } catch (error) {
    conn?.closeSync()
    instance?.closeSync()
    await rm(compactPath, { recursive: true, force: true }).catch(() => {})
    await rm(compactWalPath, { force: true }).catch(() => {})
    await rm(compactTempDir, { recursive: true, force: true }).catch(() => {})
    throw sanitizeCompactionError(error, key)
  }
}

async function swapCompactedWarehouse(warehousePath: string, compactPath: string): Promise<void> {
  await rm(`${warehousePath}.wal`, { force: true })
  await rename(compactPath, warehousePath)
}

export async function runWarehouseCompaction(
  params: RunWarehouseCompactionOptions,
): Promise<CompactionResult> {
  if (params.isClosed()) return { status: 'skipped', reason: 'closed' }
  const writer = params.writer()
  await writer.run('checkpoint')
  const usageBefore = await readStorageUsage(writer)
  if (!params.force && !needsCompaction(usageBefore, params.thresholds)) {
    return { status: 'skipped', reason: 'below-threshold', usage: usageBefore }
  }
  const reclusteredTables = params.recluster ? await reclusterDriftedTables(writer) : []
  if (reclusteredTables.length > 0) await writer.run('checkpoint')
  const expectedSnapshot = await captureIntegritySnapshot(writer)
  const { compactPath } = compactionPaths(params.path)
  params.closeHandle()
  try {
    const { bytesBefore, bytesAfter } = await compactWarehouseFile({
      sourcePath: params.path,
      compactPath,
      settings: params.settings,
      expectedSnapshot,
    })
    await swapCompactedWarehouse(params.path, compactPath)
    await params.reopenHandle()
    const usageAfter = await readStorageUsage(params.writer())
    return {
      status: 'compacted',
      bytesBefore,
      bytesAfter,
      reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
      reclusteredTables,
      usageBefore,
      usageAfter,
    }
  } catch (error) {
    if (!params.isHandleOpen() && !params.isClosed()) await params.reopenHandle()
    throw error
  }
}

export interface BackgroundCompactorOptions {
  db: Warehouse
  isBusy: () => boolean
  log: Logger
  thresholds?: CompactionThresholds
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export class BackgroundCompactor {
  private readonly db: Warehouse
  private readonly isBusy: () => boolean
  private readonly log: Logger
  private readonly thresholds: CompactionThresholds
  private running: Promise<void> | null = null
  private closing = false

  constructor(options: BackgroundCompactorOptions) {
    this.db = options.db
    this.isBusy = options.isBusy
    this.log = options.log
    this.thresholds = options.thresholds ?? DEFAULT_COMPACTION_THRESHOLDS
  }

  schedule() {
    if (this.closing || this.running) return
    const task = this.runOnce().finally(() => {
      if (this.running === task) this.running = null
    })
    this.running = task
  }

  private async runOnce() {
    if (this.closing || this.isBusy()) return
    try {
      const result = await this.db.compact({
        thresholds: this.thresholds,
        onlyWhenIdle: true,
      })
      if (result.status === 'compacted') {
        this.log.info(
          `Compacted warehouse: ${formatMiB(result.bytesBefore)} -> ${formatMiB(result.bytesAfter)} (reclaimed ${formatMiB(result.reclaimedBytes)})`,
        )
      }
    } catch (error) {
      if (this.closing) return
      this.log.warn(
        `Background warehouse compaction skipped after an error (${errorMessage(error)}). The warehouse was left unchanged and will retry later.`,
      )
    }
  }

  async close() {
    this.closing = true
    if (this.running) await this.running
  }
}
