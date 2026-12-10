import {
  blobValue,
  DuckDBDataChunk,
  type DuckDBAppender,
  type DuckDBBlobValue,
  type DuckDBConnection,
  type DuckDBType,
  type DuckDBVector,
} from '@duckdb/node-api'
import type { ColumnType } from '@etlo/connector-sdk'
import { CHUNK_ROWS, type ColumnBatch, type ColumnData } from './column-batch.ts'
import type { TypedRecord } from './destination.ts'
import {
  fillRowBookkeeping,
  fillRowColumn,
  prepareRowColumns,
  type PreparedRowColumn,
} from './row-chunk-fill.ts'
import {
  applyNullMask,
  asDataViewVector,
  asStringCacheVector,
  asTypedArrayVector,
  fillTextVector,
  fillUtf8Vector,
  setAllNull,
  writeDecimalValue,
  writeUuid128,
} from './vector-fill.ts'

const OPEN_APPENDERS = new WeakMap<DuckDBConnection, Map<string, StageAppender>>()
// DuckDB: STANDARD_ROW_GROUP_SIZE is 122,880 rows (60 * 2,048). Flushing on row-group boundaries avoids fragmented mini-groups.
const FLUSH_ROWS = CHUNK_ROWS * 60
const MIN_ADAPTIVE_FLUSH_ROWS = CHUNK_ROWS * 4

export function adaptiveFlushRows(openAppenders: number): number {
  if (openAppenders <= 2) return FLUSH_ROWS
  return Math.max(MIN_ADAPTIVE_FLUSH_ROWS, Math.floor(FLUSH_ROWS / openAppenders))
}

function openAppendersFor(conn: DuckDBConnection) {
  let tableMap = OPEN_APPENDERS.get(conn)
  if (!tableMap) {
    tableMap = new Map()
    OPEN_APPENDERS.set(conn, tableMap)
  }
  return tableMap
}

function yieldEventLoop() {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

function appenderTypes(appender: DuckDBAppender): DuckDBType[] {
  const count = appender.columnCount
  const types: DuckDBType[] = []
  for (let c = 0; c < count; c++) types.push(appender.columnType(c))
  return types
}

function fillBooleanFromColumn(
  vector: DuckDBVector,
  data: Uint8Array,
  nulls: Uint8Array | null,
  offset: number,
  len: number,
) {
  const vec = asDataViewVector(vector)
  if (vec.dataView.byteLength === len) {
    const target = new Uint8Array(vec.dataView.buffer, vec.dataView.byteOffset, len)
    target.set(offset === 0 && data.length === len ? data : data.subarray(offset, offset + len))
    applyNullMask(vec.validity, nulls, offset, len)
  } else {
    for (let i = 0; i < len; i++) {
      const isNull = nulls !== null && nulls[offset + i] === 1
      vec.setItem(i, isNull ? null : data[offset + i] === 1)
    }
  }
  vec.flush()
}

function fillDecimalFromColumn(
  vector: DuckDBVector,
  precision: number,
  data: readonly (bigint | null)[],
  offset: number,
  len: number,
) {
  const vec = asDataViewVector(vector)
  const dv = vec.dataView
  const { validity } = vec
  for (let i = 0; i < len; i++) {
    const value = data[offset + i]
    if (value === null || value === undefined) validity.setItemValid(i, false)
    else writeDecimalValue(dv, i, precision, value)
  }
  vec.flush()
}

function fillUuidFromColumn(
  vector: DuckDBVector,
  data: readonly (bigint | null)[],
  offset: number,
  len: number,
) {
  const vec = asDataViewVector(vector)
  const dv = vec.dataView
  const { validity } = vec
  for (let i = 0; i < len; i++) {
    const value = data[offset + i]
    if (value === null || value === undefined) validity.setItemValid(i, false)
    else writeUuid128(dv, i * 16, value)
  }
  vec.flush()
}

function fillBlobFromColumn(
  vector: DuckDBVector,
  data: readonly (Uint8Array | null)[],
  offset: number,
  len: number,
) {
  const vec = asStringCacheVector<DuckDBBlobValue>(vector)
  const { itemCache, itemCacheDirty, validity } = vec
  for (let i = 0; i < len; i++) {
    const value = data[offset + i]
    if (value === null || value === undefined) {
      validity.setItemValid(i, false)
    } else {
      itemCache[i] = blobValue(value)
      itemCacheDirty[i] = true
    }
  }
  vec.flush()
}

function fillColumnVector(vector: DuckDBVector, col: ColumnData, offset: number, len: number) {
  switch (col.kind) {
    case 'bigint': {
      const vec = asTypedArrayVector<BigInt64Array>(vector)
      vec.items.set(
        offset === 0 && col.data.length === len ? col.data : col.data.subarray(offset, offset + len),
      )
      applyNullMask(vec.validity, col.nulls, offset, len)
      vec.flush()
      return
    }
    case 'double': {
      const vec = asTypedArrayVector<Float64Array>(vector)
      vec.items.set(
        offset === 0 && col.data.length === len ? col.data : col.data.subarray(offset, offset + len),
      )
      applyNullMask(vec.validity, col.nulls, offset, len)
      vec.flush()
      return
    }
    case 'int32': {
      const vec = asTypedArrayVector<Int32Array>(vector)
      vec.items.set(
        offset === 0 && col.data.length === len ? col.data : col.data.subarray(offset, offset + len),
      )
      applyNullMask(vec.validity, col.nulls, offset, len)
      vec.flush()
      return
    }
    case 'boolean':
      fillBooleanFromColumn(vector, col.data, col.nulls, offset, len)
      return
    case 'decimal':
      fillDecimalFromColumn(vector, col.precision, col.data, offset, len)
      return
    case 'uuid':
      fillUuidFromColumn(vector, col.data, offset, len)
      return
    case 'blob':
      fillBlobFromColumn(vector, col.data, offset, len)
      return
    case 'text':
      fillTextVector(vector, col.data, offset, len)
      return
    case 'utf8':
      fillUtf8Vector(vector, col, offset, len)
      return
  }
}

interface BatchBookkeepingFill {
  readonly chunk: DuckDBDataChunk
  readonly colCount: number
  readonly isOwn: boolean
  readonly batch: ColumnBatch
  readonly offset: number
  readonly len: number
  readonly firstSeq: number
}

function fillDeletedFromBatch(
  vector: DuckDBVector,
  tombstones: readonly number[] | null,
  offset: number,
  len: number,
) {
  const vec = asDataViewVector(vector)
  setAllNull(vec.validity, len)
  if (tombstones !== null) {
    const end = offset + len
    const direct = vec.dataView.byteLength === len
    const bytes = direct ? new Uint8Array(vec.dataView.buffer, vec.dataView.byteOffset, len) : null
    for (const idx of tombstones) {
      if (idx < offset || idx >= end) continue
      const slot = idx - offset
      if (bytes !== null) {
        bytes[slot] = 1
        vec.validity.setItemValid(slot, true)
      } else {
        vec.setItem(slot, true)
      }
    }
  }
  vec.flush()
}

function fillBookkeepingFromBatch({
  chunk,
  colCount,
  isOwn,
  batch,
  offset,
  len,
  firstSeq,
}: BatchBookkeepingFill) {
  const errVec = asStringCacheVector<string>(chunk.getColumnVector(colCount))
  setAllNull(errVec.validity, len)
  if (batch.errors.size > 0) {
    const end = offset + len
    for (const [idx, text] of batch.errors) {
      if (idx >= offset && idx < end) errVec.setItem(idx - offset, text)
    }
  }
  errVec.flush()

  const syncedVec = asTypedArrayVector<BigInt64Array>(chunk.getColumnVector(colCount + 1))
  setAllNull(syncedVec.validity, len)
  syncedVec.flush()

  let nextCol = colCount + 2
  if (isOwn) {
    fillDeletedFromBatch(chunk.getColumnVector(nextCol++), batch.tombstones, offset, len)
  }

  const seqVec = asTypedArrayVector<BigInt64Array>(chunk.getColumnVector(nextCol))
  const seqItems = seqVec.items
  let s = BigInt(firstSeq)
  for (let i = 0; i < len; i++) seqItems[i] = s++
  seqVec.flush()
}

export class StageAppender {
  private readonly chunk: DuckDBDataChunk
  private written = false
  private buffered = 0
  private _closed = false

  private constructor(
    readonly conn: DuckDBConnection,
    private readonly stageTableName: string,
    private readonly appender: DuckDBAppender,
    private readonly isOwn: boolean,
  ) {
    this.chunk = DuckDBDataChunk.create(appenderTypes(appender))
  }

  static async open(conn: DuckDBConnection, stageTableName: string, isOwn: boolean) {
    StageAppender.discardFor(conn, stageTableName)
    const appender = await conn.createAppender(stageTableName, 'main', 'temp')
    const opened = new StageAppender(conn, stageTableName, appender, isOwn)
    openAppendersFor(conn).set(stageTableName, opened)
    return opened
  }

  static discardFor(conn: DuckDBConnection, stageTableName: string) {
    OPEN_APPENDERS.get(conn)?.get(stageTableName)?.discard()
  }

  static openCountFor(conn: DuckDBConnection): number {
    return OPEN_APPENDERS.get(conn)?.size ?? 0
  }

  static flushOpenFor(conn: DuckDBConnection) {
    const tableMap = OPEN_APPENDERS.get(conn)
    if (!tableMap) return
    for (const appender of tableMap.values()) appender.appender.flushSync()
  }

  get closed() {
    return this._closed
  }

  async appendColumns(batches: readonly ColumnBatch[], firstSeq: number) {
    let seq = firstSeq
    let chunks = 0
    try {
      for (const batch of batches) {
        for (let offset = 0; offset < batch.rowCount; offset += CHUNK_ROWS) {
          if (chunks > 0) await yieldEventLoop()
          const len = Math.min(CHUNK_ROWS, batch.rowCount - offset)
          this.writeColumnChunk(batch, offset, len, seq)
          seq += len
          chunks++
        }
      }
    } catch (error) {
      this.discard()
      throw error
    }
  }

  async appendRows(
    columns: readonly (readonly [string, ColumnType])[],
    rows: readonly TypedRecord[],
    seqOf: (i: number) => number,
  ) {
    const count = rows.length
    if (count === 0) return
    const prepared = prepareRowColumns(columns)
    let chunks = 0
    try {
      for (let offset = 0; offset < count; offset += CHUNK_ROWS) {
        if (chunks > 0) await yieldEventLoop()
        const len = Math.min(CHUNK_ROWS, count - offset)
        this.writeRowChunk(prepared, rows, offset, len, seqOf)
        chunks++
      }
    } catch (error) {
      this.discard()
      throw error
    }
  }

  flushAndClose() {
    if (this._closed) return
    this._closed = true
    this.unregister()
    try {
      this.appender.flushSync()
    } catch (error) {
      this.appender.clear()
      throw error
    } finally {
      this.appender.closeSync()
    }
  }

  discard() {
    if (this._closed) return
    this._closed = true
    this.unregister()
    try {
      this.appender.clear()
    } finally {
      this.appender.closeSync()
    }
  }

  private unregister() {
    const tableMap = OPEN_APPENDERS.get(this.conn)
    if (tableMap?.get(this.stageTableName) === this) tableMap.delete(this.stageTableName)
  }

  private prepareChunk(len: number) {
    if (this.written) this.chunk.reset()
    this.written = true
    this.chunk.rowCount = len
  }

  private writeColumnChunk(batch: ColumnBatch, offset: number, len: number, firstSeq: number) {
    this.prepareChunk(len)
    const colCount = batch.columns.length
    for (let c = 0; c < colCount; c++) {
      const col = batch.columns[c]
      if (col) fillColumnVector(this.chunk.getColumnVector(c), col, offset, len)
    }
    fillBookkeepingFromBatch({
      chunk: this.chunk,
      colCount,
      isOwn: this.isOwn,
      batch,
      offset,
      len,
      firstSeq,
    })
    this.appender.appendDataChunk(this.chunk)
    this.buffered += len
    if (this.buffered >= adaptiveFlushRows(OPEN_APPENDERS.get(this.conn)?.size ?? 1)) {
      this.appender.flushSync()
      this.buffered = 0
    }
  }

  private writeRowChunk(
    prepared: readonly PreparedRowColumn[],
    rows: readonly TypedRecord[],
    offset: number,
    len: number,
    seqOf: (i: number) => number,
  ) {
    this.prepareChunk(len)
    const colCount = prepared.length
    for (let c = 0; c < colCount; c++) {
      const col = prepared[c]
      if (col) fillRowColumn(this.chunk.getColumnVector(c), col, rows, offset, len)
    }
    fillRowBookkeeping({
      chunk: this.chunk,
      colCount,
      isOwn: this.isOwn,
      rows,
      offset,
      len,
      seqOf,
    })
    this.appender.appendDataChunk(this.chunk)
    this.buffered += len
    if (this.buffered >= adaptiveFlushRows(OPEN_APPENDERS.get(this.conn)?.size ?? 1)) {
      this.appender.flushSync()
      this.buffered = 0
    }
  }
}

export class StageAppenderPool {
  private readonly open = new Map<string, StageAppender>()

  get hasOpen() {
    return this.open.size > 0
  }

  async forTable(conn: DuckDBConnection, stageTableName: string, isOwn: boolean) {
    const existing = this.open.get(stageTableName)
    if (existing && !existing.closed) {
      if (existing.conn === conn) return existing
      this.open.delete(stageTableName)
      existing.flushAndClose()
    }
    const opened = await StageAppender.open(conn, stageTableName, isOwn)
    this.open.set(stageTableName, opened)
    return opened
  }

  flushAll() {
    if (this.open.size === 0) return
    const list = [...this.open.values()]
    this.open.clear()
    let failure: Error | undefined
    for (const appender of list) {
      try {
        appender.flushAndClose()
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error))
      }
    }
    if (failure !== undefined) throw failure
  }

  discardAll() {
    if (this.open.size === 0) return
    const list = [...this.open.values()]
    this.open.clear()
    for (const appender of list) appender.discard()
  }
}

export async function appendColumnBatches(
  conn: DuckDBConnection,
  stageTableName: string,
  isOwn: boolean,
  batches: readonly ColumnBatch[],
  firstSeq: number,
) {
  const total = batches.reduce((sum, each) => sum + each.rowCount, 0)
  if (total === 0) return
  const appender = await StageAppender.open(conn, stageTableName, isOwn)
  await appender.appendColumns(batches, firstSeq)
  appender.flushAndClose()
}

export async function appendRowsAsChunks(
  conn: DuckDBConnection,
  stageTableName: string,
  columns: readonly (readonly [string, ColumnType])[],
  isOwn: boolean,
  rows: readonly TypedRecord[],
  seqOf: (i: number) => number,
) {
  if (rows.length === 0) return
  const appender = await StageAppender.open(conn, stageTableName, isOwn)
  await appender.appendRows(columns, rows, seqOf)
  appender.flushAndClose()
}
