import type { Timezone, WeekStart } from '@etlo/calendar'
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api'
import { errorMessage } from '@etlo/connector-sdk'
import type { QueryResult } from '../shared/types.ts'
import { ident, literal, qualified } from './sql.ts'
import { ROLLUP_SCHEMA, STAGE_SCHEMA, SYNC_SCHEMA } from '../shared/warehouse-names.ts'
import { kindOf, toQueryResult } from './query-result.ts'
import {
  BOUNDED_EXPANSION_MACROS_SQL,
  divideMemoryLimit,
  duckdbConfig,
  maxResultBytesOf,
  WAREHOUSE_STORAGE_VERSION,
  warehouseBootstrapSql,
  type DuckDBSettings,
} from './duckdb-config.ts'
import { withTimeout } from './interruptible.ts'
import { installLocalTimeFunctions } from './local-time.ts'
import {
  dropStagedModelOn,
  publishIncrementalModelOn,
  publishStagedModelOn,
  STAGED_TABLES_FILTER,
  stagedModelName,
  stagedPartitionName,
  stageIncrementalTableSql,
  stageIncrementalViewSql,
  stageModelSql,
  sweepStagedModelsWith,
} from './model-staging.ts'
import {
  listRollupTablesWith,
  patchRollupOn,
  type ReplaceRollupOutcome,
  replaceRollupWith,
  sweepRollupsWith,
} from './rollup-storage.ts'
import {
  explainAnalyzeSelectJson,
  explainSelectJson,
  type PooledReader,
  prepareSingleSelect,
  ReadPool,
  selectWithReader,
} from './read-pool.ts'
import { parseSqlWith, type SqlAstResult } from './sql-ast.ts'
import { fingerprintTable, misfitsOfLiveRows } from './table-state.ts'
import {
  BOOKKEEPING_COLUMNS,
  type Checkpoint,
  type TableScope,
  type Warehouse,
  type WarehouseLimits,
  type WarehouseTable,
} from './warehouse.ts'
import {
  DEFAULT_COMPACTION_THRESHOLDS,
  loadHttpfs,
  needsCompaction,
  readStorageUsage,
  runWarehouseCompaction,
  sweepCompactionArtifacts,
  type CompactionOptions,
  type CompactionResult,
  type WarehouseStorageUsage,
} from './warehouse-compaction.ts'
import { readStorageClustering } from './warehouse-storage.ts'

export { divideMemoryLimit, type DuckDBSettings }

export const WAREHOUSE_CATALOG = 'wh'

export class UnreadableWarehouseError extends Error {}

const NEEDS_KEY = /Cannot open encrypted database/
const NOT_ENCRYPTED = /but database ".*" is not encrypted/
const WRONG_KEY = /Wrong encryption key/
// DuckDB: CHECKPOINT refuses while a query runs on another connection, and FORCE CHECKPOINT waits for it to end.
const CHECKPOINT_REFUSED = /Cannot CHECKPOINT: there are other write transactions active/

const QUERY_TIMEOUT_MS = 30_000
const MODEL_TIMEOUT_MS = 10 * 60_000

const INTERNAL_SCHEMAS = [SYNC_SCHEMA, STAGE_SCHEMA, ROLLUP_SCHEMA, 'information_schema', 'pg_catalog']

type Params = Record<string, string | number | boolean | null>

export class DuckDB implements Warehouse {
  private queue: Promise<unknown> = Promise.resolve()
  private readonly readers = new ReadPool(() => this.connect())
  private readonly staging = new Set<Promise<unknown>>()
  private barrier: Promise<void> | null = null
  private compacting: Promise<CompactionResult> | null = null
  private activeWrites = 0
  private handleOpen = true
  private closed = false

  private constructor(
    private readonly path: string,
    private instance: DuckDBInstance,
    private writer: DuckDBConnection,
    private readonly settings: DuckDBSettings,
    private readonly attached: boolean,
  ) {}

  static async open(path: string, settings: DuckDBSettings = {}) {
    if (path !== ':memory:') await sweepCompactionArtifacts(path)
    const { instance, writer } = await DuckDB.openHandle(path, settings)
    const db = new DuckDB(path, instance, writer, settings, settings.encryptionKey !== undefined)
    try {
      await db.write(async (conn) => {
        await conn.run(warehouseBootstrapSql(SYNC_SCHEMA, STAGE_SCHEMA, ROLLUP_SCHEMA))
      })
    } catch (error) {
      await db.close()
      throw error
    }
    return db
  }

  private static async openHandle(path: string, settings: DuckDBSettings) {
    const key = settings.encryptionKey
    const handle =
      key === undefined
        ? await DuckDB.openPlain(path, settings)
        : await DuckDB.openEncrypted(path, key, settings)
    try {
      await handle.writer.run(`set global TimeZone = 'UTC'; set lock_configuration = true`)
      return handle
    } catch (error) {
      handle.writer.closeSync()
      handle.instance.closeSync()
      throw error
    }
  }

  private static async openPlain(path: string, settings: DuckDBSettings) {
    let instance: DuckDBInstance
    try {
      const wants = { externalAccess: false, defaultTempDirectory: `${path}.tmp`, encrypted: false }
      instance = await DuckDBInstance.create(path, duckdbConfig(settings, wants))
    } catch (error) {
      const message = errorMessage(error)
      if (!NEEDS_KEY.test(message)) throw error
      throw new Error(
        `${path} is encrypted, but the engine was started without a key. Unset ETLO_PLAIN_WAREHOUSE, or start the engine from the desktop app, which provides the key.`,
        { cause: error },
      )
    }
    const writer = await instance.connect()
    return { instance, writer }
  }

  // DuckDB: encryption requires ATTACH on an in-memory instance, and writing an encrypted file requires httpfs (built-in crypto is read-only).
  private static async openEncrypted(path: string, key: string, settings: DuckDBSettings) {
    // DuckDB: an in-memory instance defaults temp_directory to .tmp in the working directory.
    const wants = { externalAccess: true, defaultTempDirectory: `${path}.tmp`, encrypted: true }
    const instance = await DuckDBInstance.create(':memory:', duckdbConfig(settings, wants))
    const writer = await instance.connect()
    try {
      await loadHttpfs(writer)
      await DuckDB.attach(writer, path, key)
      await writer.run(`use ${WAREHOUSE_CATALOG}`)
      // DuckDB: ATTACH requires file system access, so enable_external_access can only be disabled after it.
      await writer.run('set enable_external_access = false')
    } catch (error) {
      writer.closeSync()
      instance.closeSync()
      throw error
    }
    return { instance, writer }
  }

  private static async attach(writer: DuckDBConnection, path: string, key: string) {
    try {
      const options = `encryption_key ${literal(key)}, storage_version ${literal(WAREHOUSE_STORAGE_VERSION)}`
      await writer.run(`attach ${literal(path)} as ${WAREHOUSE_CATALOG} (${options})`)
    } catch (error) {
      const message = errorMessage(error)
      if (NOT_ENCRYPTED.test(message)) throw new UnreadableWarehouseError(`${path} is not encrypted`)
      if (WRONG_KEY.test(message)) {
        throw new UnreadableWarehouseError(`${path} was encrypted with a different key`)
      }
      // DuckDB: a parser error on ATTACH quotes the statement, encryption key included.
      // oxlint-disable-next-line eslint/preserve-caught-error -- no `cause`: Bun prints the chain of an uncaught error, key and all, into engine.log
      throw new Error(message.replaceAll(key, '[warehouse key]'))
    }
  }

  // DuckDB: USE is per connection, so a new connection on an attached warehouse starts in the memory catalog.
  private async connect() {
    const conn = await this.instance.connect()
    try {
      if (this.attached) await conn.run(`use ${WAREHOUSE_CATALOG}`)
      await conn.run(BOUNDED_EXPANSION_MACROS_SQL)
      return conn
    } catch (error) {
      conn.closeSync()
      throw error
    }
  }

  private async withReader<T>(fn: (reader: PooledReader) => Promise<T>): Promise<T> {
    while (this.barrier !== null) await this.barrier
    if (!this.handleOpen) throw new Error('Warehouse is closed')
    return this.readers.use(fn)
  }

  private isBusy() {
    return this.activeWrites > 0 || this.readers.activeCount > 0 || this.staging.size > 0
  }

  private closeHandle() {
    if (!this.handleOpen) return
    this.handleOpen = false
    this.writer.closeSync()
    this.instance.closeSync()
  }

  private async reopenHandle() {
    const { instance, writer } = await DuckDB.openHandle(this.path, this.settings)
    this.instance = instance
    this.writer = writer
    this.handleOpen = true
  }

  async write<T>(fn: (conn: DuckDBConnection) => Promise<T>): Promise<T> {
    while (this.barrier !== null) await this.barrier
    if (this.closed || !this.handleOpen) throw new Error('Warehouse is closed')
    this.activeWrites++
    const next = this.queue.then(async () => {
      if (!this.handleOpen) throw new Error('Warehouse is closed')
      return fn(this.writer)
    })
    const settled = next.finally(() => {
      this.activeWrites--
    })
    this.queue = settled.catch(() => {})
    return next
  }

  transaction<T>(fn: (conn: DuckDBConnection) => Promise<T>): Promise<T> {
    return this.write(async (conn) => {
      await conn.run('begin transaction')
      try {
        const result = await fn(conn)
        await conn.run('commit')
        return result
      } catch (error) {
        await conn.run('rollback').catch(() => {})
        throw error
      }
    })
  }

  async rows<T = Record<string, unknown>>(sql: string, params?: Params) {
    return this.withReader(async (reader) => {
      const resultReader = await reader.conn.runAndReadAll(sql, params)
      try {
        return toQueryResult(resultReader).rows as T[]
      } finally {
        resultReader.closeSync()
      }
    })
  }

  async assertSelect(sql: string) {
    await this.withReader(async (reader) => {
      const prepared = await prepareSingleSelect(reader.conn, sql)
      prepared.destroySync()
    })
  }

  private readonly astCache = new Map<string, SqlAstResult>()

  async parseSqlAst(sql: string) {
    const key = sql.trim()
    const cached = this.astCache.get(key)
    if (cached !== undefined) return cached
    const parsed = await parseSqlWith((q, p) => this.rows(q, p), key)
    if (parsed.kind === 'parsed' || parsed.errorType !== 'exception') {
      if (this.astCache.size >= 2000) {
        const oldest = this.astCache.keys().next().value
        if (oldest !== undefined) this.astCache.delete(oldest)
      }
      this.astCache.set(key, parsed)
    }
    return parsed
  }

  async select(
    sql: string,
    maxRows: number,
    params?: Record<string, string | number | boolean>,
    signal?: AbortSignal,
  ): Promise<QueryResult & { truncated: boolean }> {
    const timeout = this.settings.queryTimeoutMs ?? QUERY_TIMEOUT_MS
    const maxBytes = maxResultBytesOf(this.settings)
    return this.withReader((reader) =>
      selectWithReader(reader, sql, maxRows, timeout, params, signal, maxBytes),
    )
  }

  explainJson(sql: string, ms: number): Promise<string | null> {
    return this.withReader((r) => explainSelectJson(r, sql, ms))
  }

  explainAnalyzeJson(sql: string, ms: number) {
    return this.withReader((r) => explainAnalyzeSelectJson(r, sql, ms))
  }

  storageClustering(tables: readonly string[]) {
    return this.withReader((r) => readStorageClustering(r.conn, tables))
  }

  private async runStaged(sql: string, run: () => Promise<void>) {
    if (this.closed) throw new Error('Warehouse is closed')
    while (this.barrier !== null) await this.barrier
    if (this.closed || !this.handleOpen) throw new Error('Warehouse is closed')
    await this.assertSelect(sql)
    while (this.barrier !== null) await this.barrier
    if (this.closed || !this.handleOpen) throw new Error('Warehouse is closed')
    const work = run()
    this.staging.add(work)
    try {
      await work
    } finally {
      this.staging.delete(work)
    }
  }

  stageModel(name: string, sql: string) {
    return this.runStaged(sql, () => this.runStageModel(name, sql))
  }

  private async runStageModel(name: string, sql: string) {
    const statement = stageModelSql(name, sql)
    const conn = await this.connect()
    try {
      await dropStagedModelOn(conn, name)
      await withTimeout(conn, this.settings.modelTimeoutMs ?? MODEL_TIMEOUT_MS, () => conn.run(statement))
    } finally {
      conn.closeSync()
    }
  }

  stageIncrementalModel(name: string, sql: string, whereSql: string, hasChecks: boolean) {
    return this.runStaged(sql, () => this.runStageIncrementalModel(name, sql, whereSql, hasChecks))
  }

  private async runStageIncrementalModel(name: string, sql: string, whereSql: string, hasChecks: boolean) {
    const stagedTable = hasChecks ? stagedPartitionName(name) : stagedModelName(name)
    const tableSql = stageIncrementalTableSql(stagedTable, sql, whereSql)
    const conn = await this.connect()
    try {
      await dropStagedModelOn(conn, name)
      await withTimeout(conn, this.settings.modelTimeoutMs ?? MODEL_TIMEOUT_MS, () => conn.run(tableSql))
      if (hasChecks) await conn.run(stageIncrementalViewSql(name, whereSql))
    } finally {
      conn.closeSync()
    }
  }

  publishStagedModel(name: string) {
    return this.transaction((conn) => publishStagedModelOn(conn, name))
  }

  publishIncrementalModel(name: string, whereSql: string, hasChecks: boolean) {
    return this.transaction((conn) => publishIncrementalModelOn(conn, name, whereSql, hasChecks))
  }

  async dropStagedModel(name: string) {
    await this.write((conn) => dropStagedModelOn(conn, name))
  }

  sweepStagedModels() {
    return sweepStagedModelsWith(
      (q) => this.rows(q),
      (fn) => this.write(fn),
    )
  }

  replaceRollup(table: string, selectSql: string, maxRows: number): Promise<ReplaceRollupOutcome> {
    const ms = this.settings.modelTimeoutMs ?? MODEL_TIMEOUT_MS
    return replaceRollupWith({
      assertSelect: (sql) => this.assertSelect(sql),
      write: (fn) => this.write(fn),
      transaction: (fn) => this.transaction(fn),
      withTimeout: (conn, fn) => withTimeout(conn, ms, fn),
      table,
      selectSql,
      maxRows,
    })
  }

  patchRollup(table: string, delSql: string, insSql: string): Promise<{ rowCount: number }> {
    return this.transaction((conn) => patchRollupOn(conn, table, delSql, insSql))
  }

  rollupTableNames(): Promise<Set<string>> {
    return listRollupTablesWith((q) => this.rows(q))
  }

  sweepRollups(keep: readonly string[]): Promise<string[]> {
    return sweepRollupsWith(
      (q) => this.rows(q),
      (fn) => this.write(fn),
      keep,
    )
  }

  checkpoint(): Promise<Checkpoint> {
    return this.write(async (conn) => {
      try {
        await conn.run('checkpoint')
        return 'checkpointed'
      } catch (error) {
        if (CHECKPOINT_REFUSED.test(errorMessage(error))) return 'skipped-while-a-query-ran'
        throw error
      }
    })
  }

  storageUsage(): Promise<WarehouseStorageUsage> {
    return this.withReader((reader) => readStorageUsage(reader.conn))
  }

  compactionEpoch = 0

  compact(options: CompactionOptions = {}): Promise<CompactionResult> {
    if (this.closed) return Promise.resolve({ status: 'skipped', reason: 'closed' })
    if (this.path === ':memory:') return Promise.resolve({ status: 'skipped', reason: 'in-memory' })
    if (this.compacting) return Promise.resolve({ status: 'skipped', reason: 'already-running' })
    const work = this.runCompaction(options).finally(() => {
      this.compactionEpoch += 1
      if (this.compacting === work) this.compacting = null
    })
    this.compacting = work
    return work
  }

  private async runCompaction(options: CompactionOptions): Promise<CompactionResult> {
    const thresholds = options.thresholds ?? this.settings.compaction ?? DEFAULT_COMPACTION_THRESHOLDS
    if (options.onlyWhenIdle && this.isBusy()) return { status: 'skipped', reason: 'busy' }
    if (!options.force) {
      const usage = await this.storageUsage()
      if (!needsCompaction(usage, thresholds)) {
        return { status: 'skipped', reason: 'below-threshold', usage }
      }
    }
    if (this.closed) return { status: 'skipped', reason: 'closed' }
    if (options.onlyWhenIdle && this.isBusy()) return { status: 'skipped', reason: 'busy' }
    return this.withBarrier(() =>
      runWarehouseCompaction({
        path: this.path,
        settings: this.settings,
        thresholds,
        force: Boolean(options.force),
        recluster: options.recluster !== false,
        isClosed: () => this.closed,
        writer: () => this.writer,
        closeHandle: () => this.closeHandle(),
        isHandleOpen: () => this.handleOpen,
        reopenHandle: () => this.reopenHandle(),
      }),
    )
  }

  private async withBarrier<T>(fn: () => Promise<T>): Promise<T> {
    while (this.barrier !== null) await this.barrier
    const pendingWrites = this.queue
    const pendingStaging = [...this.staging]
    const gate = Promise.withResolvers<void>()
    this.barrier = gate.promise
    try {
      await pendingWrites
      await Promise.allSettled(pendingStaging)
      await this.readers.drain()
      return await fn()
    } finally {
      this.barrier = null
      gate.resolve()
    }
  }

  async dropTable(schema: string, table: string) {
    await this.write((conn) => conn.run(`drop table if exists ${qualified(schema, table)}`))
  }

  async dropSchema(schema: string) {
    await this.write((conn) => conn.run(`drop schema if exists ${ident(schema)} cascade`))
  }

  async tables({ schema, table, bookkeeping = false }: TableScope = {}): Promise<WarehouseTable[]> {
    const where = [
      'database_name = current_database()',
      `schema_name not in (${INTERNAL_SCHEMAS.map(literal).join(', ')})`,
      STAGED_TABLES_FILTER.replaceAll('table_schema', 'schema_name'),
    ]
    const params: Params = {}
    if (!bookkeeping) where.push(`column_name not in (${BOOKKEEPING_COLUMNS.map(literal).join(', ')})`)
    if (schema !== undefined) {
      where.push('schema_name = $schema')
      params.schema = schema
    }
    if (table !== undefined) {
      where.push('table_name = $table')
      params.table = table
    }
    const found = await this.rows<{
      table_schema: string
      table_name: string
      column_name: string
      data_type: string
    }>(
      `select schema_name as table_schema, table_name, column_name, data_type
       from duckdb_columns()
       where ${where.join('\n         and ')}
       order by schema_name, table_name, column_index`,
      Object.keys(params).length > 0 ? params : undefined,
    )
    const tables: WarehouseTable[] = []
    for (const c of found) {
      const column = { name: c.column_name, type: c.data_type, kind: kindOf(c.data_type) }
      const last = tables.at(-1)
      if (last && last.schema === c.table_schema && last.table === c.table_name) {
        last.columns.push(column)
      } else {
        tables.push({ schema: c.table_schema, table: c.table_name, columns: [column] })
      }
    }
    return tables
  }

  private cachedLimits: WarehouseLimits | undefined

  async limits(): Promise<WarehouseLimits> {
    if (this.cachedLimits !== undefined) return this.cachedLimits
    const answer = await this.rows<{ memory_limit: string; threads: number }>(
      "select current_setting('memory_limit') as memory_limit, current_setting('threads') as threads",
    )
    const row = answer[0]
    if (!row) {
      throw new Error(
        "DuckDB answered current_setting with no row, so the warehouse can't say what it runs with. Restart the engine; if it comes back, report it with the engine log.",
      )
    }
    this.cachedLimits = { memoryLimit: row.memory_limit, threads: row.threads }
    return this.cachedLimits
  }

  async defineLocalTime(timezone: Timezone, weekStart: WeekStart = 'monday') {
    await this.write((conn) => installLocalTimeFunctions(conn, timezone, weekStart))
  }

  fingerprint(schema: string, table: string) {
    return fingerprintTable(this, schema, table)
  }

  misfitsOfLiveRows(schema: string, table: string) {
    return misfitsOfLiveRows(this, schema, table)
  }

  async close() {
    this.closed = true
    if (this.compacting) await this.compacting.catch(() => {})
    await this.queue
    await Promise.allSettled(this.staging)
    await this.readers.close()
    this.closeHandle()
  }
}
