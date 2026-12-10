import { StatementType, type DuckDBConnection, type DuckDBPreparedStatement } from '@duckdb/node-api'
import { errorMessage } from '@etlo/connector-sdk'
import type { QueryResult } from '../shared/types.ts'
import { withTimeout } from './interruptible.ts'
import { toQueryResult } from './query-result.ts'
import { stripTrailingSemicolons } from './sql.ts'

const MAX_IDLE_READERS = 8
const MAX_ACTIVE_READERS = 12
const MAX_PREPARED_PER_READER = 128
const MULTIPLE_STATEMENTS = /Cannot prepare multiple statements/i
const NO_STATEMENT = /No statement to prepare/i

export async function prepareSingleSelect(
  conn: DuckDBConnection,
  sql: string,
): Promise<DuckDBPreparedStatement> {
  let prepared: DuckDBPreparedStatement
  try {
    prepared = await conn.prepare(sql)
  } catch (error) {
    const message = errorMessage(error)
    if (NO_STATEMENT.test(message)) throw new Error('Expected one statement, got 0', { cause: error })
    if (MULTIPLE_STATEMENTS.test(message)) {
      const statements = await conn.extractStatements(sql)
      throw new Error(`Expected one statement, got ${statements.count}`, { cause: error })
    }
    throw error
  }
  if (prepared.statementType !== StatementType.SELECT) {
    prepared.destroySync()
    throw new Error('Only SELECT queries are allowed')
  }
  return prepared
}

export async function selectWithReader(
  reader: PooledReader,
  sql: string,
  maxRows: number,
  timeoutMs: number,
  params?: Record<string, string | number | boolean>,
  signal?: AbortSignal,
  maxResultBytes?: number,
): Promise<QueryResult & { truncated: boolean }> {
  const prepared = await reader.acquireSelect(sql)
  try {
    if (params && Object.keys(params).length > 0) prepared.bind(params)
    const resultReader = await withTimeout(
      reader.conn,
      timeoutMs,
      () => prepared.runAndReadUntil(maxRows + 1),
      () => reader.taint(),
      signal,
    )
    try {
      const truncated = resultReader.currentRowCount > maxRows
      return { ...toQueryResult(resultReader, maxRows, maxResultBytes), truncated }
    } finally {
      resultReader.closeSync()
    }
  } catch (error) {
    reader.evict(sql)
    throw error
  }
}

async function runExplainSelectJson(
  reader: PooledReader,
  sql: string,
  timeoutMs: number,
  analyze: boolean,
): Promise<string | null> {
  const clean = stripTrailingSemicolons(sql).trim()
  if (clean === '') return null
  const directive = analyze ? 'explain (analyze, format json)' : 'explain (format json)'
  const planKey = analyze ? 'analyzed_plan' : 'physical_plan'
  const resultReader = await withTimeout(
    reader.conn,
    timeoutMs,
    async () => {
      const prepared = await prepareSingleSelect(reader.conn, clean)
      prepared.destroySync()
      return reader.conn.runAndReadAll(`${directive} ${clean}`)
    },
    () => reader.taint(),
  )
  try {
    const rows = toQueryResult(resultReader).rows as { explain_key?: string; explain_value?: string }[]
    const plan = rows.find((row) => row.explain_key === planKey) ?? rows[0]
    return typeof plan?.explain_value === 'string' ? plan.explain_value : null
  } finally {
    resultReader.closeSync()
  }
}

export async function explainSelectJson(
  reader: PooledReader,
  sql: string,
  timeoutMs: number,
): Promise<string | null> {
  return runExplainSelectJson(reader, sql, timeoutMs, false)
}

export async function explainAnalyzeSelectJson(
  reader: PooledReader,
  sql: string,
  timeoutMs: number,
): Promise<string | null> {
  return runExplainSelectJson(reader, sql, timeoutMs, true)
}

export class PooledReader {
  private readonly prepared = new Map<string, DuckDBPreparedStatement>()
  private tainted = false

  constructor(
    readonly conn: DuckDBConnection,
    private readonly maxPrepared: number,
  ) {}

  taint() {
    this.tainted = true
  }

  get isTainted() {
    return this.tainted
  }

  async acquireSelect(sql: string): Promise<DuckDBPreparedStatement> {
    const cached = this.prepared.get(sql)
    if (cached) {
      this.prepared.delete(sql)
      this.prepared.set(sql, cached)
      cached.clearBindings()
      return cached
    }
    const statement = await prepareSingleSelect(this.conn, sql)
    if (this.prepared.size >= this.maxPrepared) {
      const oldest = this.prepared.keys().next().value
      if (oldest !== undefined) this.evict(oldest)
    }
    this.prepared.set(sql, statement)
    return statement
  }

  evict(sql: string) {
    const statement = this.prepared.get(sql)
    if (!statement) return
    this.prepared.delete(sql)
    statement.destroySync()
  }

  close() {
    for (const statement of this.prepared.values()) statement.destroySync()
    this.prepared.clear()
    this.conn.closeSync()
  }
}

interface PendingSlot {
  resolve: () => void
  reject: (error: Error) => void
}

export class ReadPool {
  private readonly idle: PooledReader[] = []
  private readonly inFlight = new Set<Promise<unknown>>()
  private readonly waiters: PendingSlot[] = []
  private activeSlots = 0
  private drainDepth = 0
  private closed = false

  constructor(
    private readonly open: () => Promise<DuckDBConnection>,
    private readonly maxIdle = MAX_IDLE_READERS,
    private readonly maxPrepared = MAX_PREPARED_PER_READER,
    private readonly maxActive = MAX_ACTIVE_READERS,
  ) {}

  get activeCount() {
    return this.inFlight.size
  }

  async use<T>(fn: (reader: PooledReader) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Warehouse is closed')
    const work = this.runBounded(fn)
    this.inFlight.add(work)
    try {
      return await work
    } finally {
      this.inFlight.delete(work)
    }
  }

  private async runBounded<T>(fn: (reader: PooledReader) => Promise<T>): Promise<T> {
    await this.acquireSlot()
    try {
      return await this.runWithReader(fn)
    } finally {
      this.releaseSlot()
    }
  }

  private acquireSlot(): Promise<void> {
    if (this.activeSlots < this.maxActive) {
      this.activeSlots++
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }

  private releaseSlot() {
    const next = this.waiters.shift()
    if (next) {
      if (this.closed) {
        this.activeSlots--
        next.reject(new Error('Warehouse is closed'))
        return
      }
      next.resolve()
      return
    }
    this.activeSlots--
  }

  private async runWithReader<T>(fn: (reader: PooledReader) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Warehouse is closed')
    const idleReader = this.idle.pop()
    const reader = idleReader ?? new PooledReader(await this.open(), this.maxPrepared)
    if (this.closed) {
      reader.close()
      throw new Error('Warehouse is closed')
    }
    try {
      return await fn(reader)
    } finally {
      this.release(reader)
    }
  }

  private release(reader: PooledReader) {
    if (this.closed || this.drainDepth > 0 || reader.isTainted || this.idle.length >= this.maxIdle) {
      reader.close()
    } else {
      this.idle.push(reader)
    }
  }

  async drain() {
    this.drainDepth++
    try {
      for (const reader of this.idle.splice(0)) reader.close()
      while (this.inFlight.size > 0) {
        await Promise.allSettled(this.inFlight)
        for (const reader of this.idle.splice(0)) reader.close()
      }
    } finally {
      this.drainDepth--
    }
  }

  async close() {
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('Warehouse is closed'))
    for (const reader of this.idle.splice(0)) reader.close()
    await Promise.allSettled(this.inFlight)
  }
}
