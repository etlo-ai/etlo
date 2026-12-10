import { wireBatchToRecords, type StreamLayout, type WireColumnBatch } from '@etlo/connector-sdk'
import {
  CHUNK_ROWS,
  compileColumnBatchTyper,
  sliceColumnBatch,
  typeColumnBatch,
  type ColumnBatch,
  type CompiledColumnBatchTyper,
} from './column-batch.ts'
import { typeWireColumnBatch } from './wire-column-batch.ts'
import {
  DELETED_COLUMN,
  type BatchLimits,
  type ChildRows,
  type StreamWriter,
  type TypedRecord,
} from './destination.ts'
import {
  compileRecordTyper,
  requireKey,
  requireParentKey,
  type ChildKey,
  type RecordTyper,
} from './typing.ts'

interface AddedRecord {
  bytes: number
  hasErrors: boolean
}

export interface AddedSlice {
  count: number
  bytes: number
  errorRows: number
}

interface ChildTyper {
  key: ChildKey
  typeRow: RecordTyper
}

export class StagedRecords {
  private readonly typeOwn: RecordTyper
  private readonly childTypers: ChildTyper[]
  private readonly columnTyper: CompiledColumnBatchTyper | null
  private readonly splitColumnTyper: CompiledColumnBatchTyper | null
  private buffer: TypedRecord[] = []
  private childBuffer: ChildRows[] = []
  private segments: ColumnBatch[] = []
  private segmentRows = 0
  private bufferBytes = 0
  private inflight: Promise<void> = Promise.resolve()
  private writeFailed = false

  constructor(
    private readonly layout: StreamLayout,
    private readonly writer: StreamWriter,
    private readonly limits: BatchLimits,
  ) {
    const ownColumns = writer.storedColumns(layout.table.name)
    this.typeOwn = compileRecordTyper(ownColumns, layout.table.primaryKey)
    this.childTypers = layout.children.map((child) => {
      const columns = writer.storedColumns(child.name)
      const key: ChildKey = {
        table: child.name,
        columns,
        parentKey: child.parentKey,
        streamKey: layout.table.primaryKey,
      }
      return { key, typeRow: compileRecordTyper(columns, child.parentKey) }
    })
    if (layout.directFields !== null) {
      this.columnTyper = compileColumnBatchTyper(
        ownColumns,
        layout.table.primaryKey,
        layout.directFields,
        (field) => layout.column(field),
      )
      const identity = new Map(ownColumns.map(([name]) => [name, name]))
      this.splitColumnTyper = compileColumnBatchTyper(
        ownColumns,
        layout.table.primaryKey,
        identity,
        (field) => field,
      )
    } else {
      this.columnTyper = null
      this.splitColumnTyper = null
    }
  }

  get buffered() {
    return this.columnTyper !== null ? this.segmentRows : this.buffer.length
  }

  get full() {
    return this.buffered >= this.limits.maxRecords || this.bufferBytes >= this.limits.maxBytes
  }

  get failed() {
    return this.writeFailed
  }

  addSlice(records: readonly Record<string, unknown>[], start: number): AddedSlice {
    if (this.columnTyper !== null) return this.addColumnSlice(this.columnTyper, records, start)
    let count = 0
    let bytes = 0
    let errorRows = 0
    for (let i = start; i < records.length; i++) {
      const record = records[i]
      if (!record) continue
      const added = this.addRow(record)
      count++
      bytes += added.bytes
      if (added.hasErrors) errorRows++
      if (this.full) break
    }
    return { count, bytes, errorRows }
  }

  addColumnBatch(batch: WireColumnBatch, start: number): AddedSlice {
    if (this.columnTyper !== null) {
      const remaining = Math.max(1, this.limits.maxRecords - this.segmentRows)
      const len = Math.min(batch.rowCount - start, remaining, CHUNK_ROWS)
      const budget = Math.max(1, this.limits.maxBytes - this.bufferBytes)
      const typed = typeWireColumnBatch(this.columnTyper, batch, start, len, budget)
      this.segments.push(typed.batch)
      this.segmentRows += typed.consumed
      this.bufferBytes += typed.bytes
      return { count: typed.consumed, bytes: typed.bytes, errorRows: typed.batch.errors.size }
    }
    const remaining = Math.max(1, this.limits.maxRecords - this.buffer.length)
    const len = Math.min(batch.rowCount - start, remaining, CHUNK_ROWS)
    const records = wireBatchToRecords(batch, start, start + len)
    let count = 0
    let bytes = 0
    let errorRows = 0
    for (const record of records) {
      const added = this.addRow(record)
      count++
      bytes += added.bytes
      if (added.hasErrors) errorRows++
      if (this.full) break
    }
    return { count, bytes, errorRows }
  }

  private addColumnSlice(
    columnTyper: CompiledColumnBatchTyper,
    records: readonly Record<string, unknown>[],
    start: number,
  ): AddedSlice {
    const remaining = Math.max(1, this.limits.maxRecords - this.segmentRows)
    const len = Math.min(records.length - start, remaining, CHUNK_ROWS)
    const budget = Math.max(1, this.limits.maxBytes - this.bufferBytes)
    const typed = typeColumnBatch(columnTyper, records, start, len, budget)
    if (typed === null) {
      const first = records[start]
      if (!first) return { count: 0, bytes: 0, errorRows: 0 }
      return this.addSplitRowIntoSegments(first)
    }
    this.segments.push(typed.batch)
    this.segmentRows += typed.consumed
    this.bufferBytes += typed.bytes
    return { count: typed.consumed, bytes: typed.bytes, errorRows: typed.batch.errors.size }
  }

  private addSplitRowIntoSegments(raw: Record<string, unknown>): AddedSlice {
    const { row } = this.layout.split(raw)
    if (raw !== null && typeof raw === 'object' && raw[DELETED_COLUMN] === true) {
      row[DELETED_COLUMN] = true
    }
    const typer = this.splitColumnTyper
    if (!typer) throw new Error('Split column typer is unavailable for columnar staging')
    const typed = typeColumnBatch(typer, [row], 0, 1, Infinity)
    if (!typed) throw new Error('Split row could not be typed into a columnar segment')
    this.segments.push(typed.batch)
    this.segmentRows += 1
    this.bufferBytes += typed.bytes
    return { count: 1, bytes: typed.bytes, errorRows: typed.batch.errors.size }
  }

  private addRow(raw: Record<string, unknown>): AddedRecord {
    const split = this.layout.split(raw)
    const { record, bytes, hasErrors } = this.typeOwn(split.row)
    requireKey(record, this.layout.table.primaryKey)
    const tombstone = raw[DELETED_COLUMN] === true
    if (tombstone) record[DELETED_COLUMN] = true
    let recordBytes = bytes
    if (this.childTypers.length > 0) {
      const children: ChildRows = {}
      for (const { key, typeRow } of this.childTypers) {
        const rows: TypedRecord[] = []
        const items = tombstone ? [] : (split.children[key.table] ?? [])
        for (const item of items) {
          const typed = typeRow(item)
          requireParentKey(typed.record, record, key)
          rows.push(typed.record)
          recordBytes += typed.bytes
        }
        children[key.table] = rows
      }
      this.childBuffer.push(children)
    }
    this.buffer.push(record)
    this.bufferBytes += recordBytes
    return { bytes: recordBytes, hasErrors }
  }

  private takeSegments(count: number): ColumnBatch[] {
    if (count === this.segmentRows) {
      const taken = this.segments
      this.segments = []
      this.segmentRows = 0
      this.bufferBytes = 0
      return taken
    }
    const taken: ColumnBatch[] = []
    let remaining = count
    let index = 0
    while (remaining > 0 && index < this.segments.length) {
      const seg = this.segments[index]
      if (!seg) break
      if (remaining >= seg.rowCount) {
        taken.push(seg)
        remaining -= seg.rowCount
        index++
      } else {
        taken.push(sliceColumnBatch(seg, 0, remaining))
        this.segments[index] = sliceColumnBatch(seg, remaining, seg.rowCount)
        remaining = 0
      }
    }
    if (index > 0) this.segments = this.segments.slice(index)
    this.segmentRows -= count
    if (this.segmentRows === 0) this.bufferBytes = 0
    return taken
  }

  async send(count = this.buffered) {
    if (count === 0) return
    if (this.columnTyper !== null) {
      const batches = this.takeSegments(count)
      await this.inflight
      this.inflight = this.writer.writeColumns(batches)
      this.inflight.catch(() => {
        this.writeFailed = true
      })
      return
    }
    const all = count === this.buffer.length
    const batch = all ? this.buffer : this.buffer.slice(0, count)
    const children = all ? this.childBuffer : this.childBuffer.slice(0, count)
    this.buffer = all ? [] : this.buffer.slice(count)
    this.childBuffer = all ? [] : this.childBuffer.slice(count)
    if (this.buffer.length === 0) this.bufferBytes = 0
    await this.inflight
    this.inflight =
      this.childTypers.length > 0 ? this.writer.write(batch, children) : this.writer.write(batch)
    this.inflight.catch(() => {
      this.writeFailed = true
    })
  }

  async flush(count = this.buffered) {
    await this.send(count)
    await this.inflight
  }

  drop() {
    this.buffer = []
    this.childBuffer = []
    this.segments = []
    this.segmentRows = 0
    this.bufferBytes = 0
  }

  settled() {
    return this.inflight.catch(() => {})
  }
}
