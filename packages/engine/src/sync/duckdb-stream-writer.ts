import type { DuckDBConnection } from '@duckdb/node-api'
import type { SchemaEvolution, SnapshotFrom, StreamLayout } from '@etlo/connector-sdk'
import type { DuckDB } from '../db/duckdb.ts'
import { FULL_DELTA, type TableDelta, type TableDeltaRecorder } from '../db/table-delta.ts'
import type { Clock } from '../shared/clock.ts'
import { hitFailpoint, type FailpointHook, type FailpointName } from '../shared/failpoints.ts'
import type { WriteMode } from '../shared/types.ts'
import { StageAppender, StageAppenderPool } from './chunk-append.ts'
import type { ColumnBatch } from './column-batch.ts'
import { createdOrAlteredTables, landRebuiltInTablesMode, swapRebuiltTables } from './duckdb-rebuild.ts'
import { captureStageDelta, emitStreamDeltas } from './sync-delta.ts'
import {
  type ChildRows,
  type OpenOptions,
  type PartitionColumns,
  type ScheduledSnapshot,
  type ShapeChanged,
  type StreamWriter,
  type TypedRecord,
  type UnfinishedRead,
  keyChangeWaits,
  resumedWithoutSeenKeys,
  switchWaits,
} from './destination.ts'
import { prepareWriterOpen, type DuckDBEvolver, type OpenedWriter } from './duckdb-evolve.ts'
import {
  READS_WHOLE_SOURCE,
  type StatementBounds,
  type StreamRead,
  type UndeclaredColumns,
  applyStage,
  createLiveTables,
  currentView,
  dropStages,
  emptyStage,
  markUnseenDeleted,
  reconcileDeletes,
  replaceLiveTables,
  seenFits,
  undeclaredColumns,
} from './duckdb-landing.ts'
import {
  MARKS_DELETES,
  clearState,
  finishStreamBookkeeping,
  recordKey,
  recordSnapshot,
  saveState,
  savedState,
} from './duckdb-state-store.ts'
import type { LandedStream, LandedTable, LandedTables, LiveTypes } from './landed-table.ts'
import type { WidenedColumn } from './trace.ts'

export interface WriterDeps {
  db: DuckDB
  bounds: StatementBounds
  clock: Clock
  onTableDelta?: TableDeltaRecorder
  failpoints?: FailpointHook
}

export class DuckDBStreamWriter implements StreamWriter {
  private readonly namespace: string
  private mode: WriteMode
  private stream: LandedStream
  private landed: LandedTables
  private readonly evolver: DuckDBEvolver
  private readonly cursorColumn: string | undefined
  private read: StreamRead
  private readonly skipped: PartitionColumns[] = []
  private retained: PartitionColumns[] | undefined
  private skippedAll = false
  private seenCreated = false
  private seq = 0
  private seenFromSeq = 0
  private readAgainMarkingNothing = false
  private staged = 0
  private hasTombstones = false
  private rebuildState: unknown
  private unfinished: UnfinishedRead | null = null
  private checkpointed = false
  private typeWarnings: string[]
  private readonly touched = new Set<string>()
  private readonly created: LandedTable[] = []
  private readonly appenders = new StageAppenderPool()
  private pendingTouch = false
  private pendingOwnDelta: TableDelta | null = null
  readonly rebuilt: boolean
  readonly readAgainBecause: string | null
  tablesMode: WriteMode

  private constructor(
    private readonly deps: WriterDeps,
    opened: OpenedWriter,
    options: OpenOptions,
    private readonly keyChange: ShapeChanged | null,
    readonly scheduledSnapshot: ScheduledSnapshot,
  ) {
    this.readAgainBecause = opened.because
    this.namespace = options.namespace
    this.mode = options.mode
    this.rebuilt = opened.rebuiltFrom !== undefined
    this.tablesMode = opened.rebuiltFrom ?? options.mode
    this.stream = opened.stream
    this.landed = opened.tables
    this.evolver = opened.evolver
    this.typeWarnings = [...opened.tables.warnings]
    this.cursorColumn = options.cursorColumn
    this.read = options.fullRead
      ? 'snapshot'
      : scheduledSnapshot === 'not due' || options.scheduledSnapshots.readBy === 'the connector'
        ? 'incremental'
        : 'scheduled snapshot'
  }

  static async open(deps: WriterDeps, layout: StreamLayout, options: OpenOptions) {
    return deps.db.write(async (conn) => {
      const { opened, live, keyChange, scheduled } = await prepareWriterOpen(
        conn,
        layout,
        options,
        deps.clock(),
      )
      const writer = new DuckDBStreamWriter(deps, opened, options, keyChange, scheduled)
      await writer.prepare(conn, live)
      return writer
    })
  }

  private hit(point: FailpointName) {
    return hitFailpoint(this.deps.failpoints, point, {
      namespace: this.namespace,
      stream: this.landed.own.layout.name,
    })
  }

  private saveCursor(conn: DuckDBConnection, state: unknown) {
    return saveState(conn, this.namespace, this.landed.own.layout.name, state, this.deps.clock())
  }

  private get history() {
    return this.mode === 'append_history'
  }

  private get reconcile() {
    return (this.mode === 'merge' || this.history) && this.read !== 'incremental' && this.keyed
  }

  get unfinishedRead() {
    return this.unfinished
  }

  private get resumable() {
    const readsWhole = READS_WHOLE_SOURCE.includes(this.read)
    return this.reconcile && (this.unfinished !== null || this.checkpointed || readsWhole)
  }

  private get keyed() {
    return this.landed.own.layout.primaryKey.length > 0
  }

  private get marksDeletes() {
    return this.keyed && MARKS_DELETES.includes(this.mode)
  }

  get layout(): StreamLayout {
    return this.stream.layout
  }

  get evolvedColumns() {
    return this.evolver.initialColumns
  }

  get touchedTables(): readonly string[] {
    return [...this.touched]
  }

  storedColumns(table: string) {
    return [...this.landed.named(table).columns]
  }

  async evolveSchema(changes: SchemaEvolution): Promise<WidenedColumn[]> {
    if (this.appenders.hasOpen) {
      await this.deps.db.write(async () => {
        this.appenders.flushAll()
      })
    }
    const outcome = await this.evolver.evolve(
      {
        db: this.deps.db,
        namespace: this.namespace,
        stream: this.stream,
        landed: this.landed,
        mode: this.mode,
        rebuilt: this.rebuilt,
        staged: this.staged,
        reconcile: this.reconcile,
        seenCreated: this.seenCreated,
      },
      changes,
    )
    if (!outcome) return []
    this.stream = outcome.stream
    this.landed = outcome.landed
    this.seenCreated = outcome.seenCreated
    if (outcome.liveTouched) {
      this.markTouched(this.landed.own)
      this.deps.onTableDelta?.(`${this.namespace}.${this.landed.own.layout.name}`, FULL_DELTA)
    }
    this.typeWarnings.push(...outcome.warnings)
    return outcome.widened
  }

  private markTouched(table: LandedTable) {
    this.touched.add(table.layout.name)
    if (this.history && table.role === 'own') this.touched.add(currentView(table.layout.name))
  }

  private markAllTouched() {
    for (const table of this.landed.all) this.markTouched(table)
    this.created.length = 0
  }

  private markCreatedTouched() {
    for (const table of this.created) this.markTouched(table)
    this.created.length = 0
  }

  private emitDelta(delta: TableDelta) {
    emitStreamDeltas(this.deps.onTableDelta, this.namespace, this.landed, this.history, delta)
  }

  private async prepare(conn: DuckDBConnection, live: LiveTypes | undefined) {
    for (const table of this.landed.all) {
      StageAppender.discardFor(conn, table.stageTableName)
      await conn.run(table.createStage)
    }
    if (this.reconcile) await this.prepareSeen(conn)
    if (this.mode === 'overwrite' || this.rebuilt) return
    if (await createLiveTables(conn, this.namespace, this.landed, this.mode, live)) {
      this.markAllTouched()
      this.emitDelta(FULL_DELTA)
    }
    this.recordAltered(live)
  }

  private recordAltered(live: LiveTypes | undefined) {
    for (const table of createdOrAlteredTables(this.landed, live)) {
      if ((live?.get(table.layout.name)?.size ?? 0) > 0) {
        this.markTouched(table)
        this.deps.onTableDelta?.(`${this.namespace}.${table.layout.name}`, FULL_DELTA)
      } else {
        this.created.push(table)
      }
    }
  }

  private async prepareSeen(conn: DuckDBConnection) {
    if (this.landed.seenKeys.length === 0) return
    const stream = this.landed.own.layout.name
    const saved = this.rebuilt ? null : await savedState(conn, this.namespace, stream)
    if (saved && (await seenFits(conn, this.landed))) {
      this.unfinished = saved
      this.seenCreated = true
      return
    }
    if (saved && this.read === 'snapshot') await clearState(conn, this.namespace, stream)
    await conn.run(this.landed.createSeen)
    this.seenCreated = true
  }

  private async landInTablesMode(conn: DuckDBConnection): Promise<'all' | LandedTable[]> {
    const outcome = await landRebuiltInTablesMode(conn, {
      namespace: this.namespace,
      stream: this.stream,
      current: this.landed,
      tablesMode: this.tablesMode,
      read: this.read,
      staged: this.staged,
      rebuildState: this.rebuildState,
      applyStaged: async (c, tables, mode, seenCreated) => {
        this.mode = mode
        this.landed = tables
        if (seenCreated) this.seenCreated = true
        await this.applyStagedRows(c)
      },
    })
    this.mode = outcome.mode
    this.landed = outcome.landed
    this.typeWarnings = [...this.typeWarnings, ...outcome.warnings]
    if (outcome.seenCreated) this.seenCreated = true
    return outcome.touched
  }

  private appenderFor(conn: DuckDBConnection, table: LandedTable) {
    return this.appenders.forTable(conn, table.stageTableName, table.role === 'own')
  }

  async write(batch: TypedRecord[], children?: ChildRows[]) {
    if (batch.length === 0) return
    const first = this.seq
    await this.deps.db.write(async (conn) => {
      const ownAppender = await this.appenderFor(conn, this.landed.own)
      await this.landed.own.append(conn, batch, (i) => first + i, ownAppender)
      if (children) {
        await this.landed.appendChildren(conn, children, first, (child) => this.appenderFor(conn, child))
      }
    })
    this.seq += batch.length
    this.staged += batch.length
    if (!this.hasTombstones) this.hasTombstones = batch.some((row) => row._deleted === true)
    await this.hit('sync:after-stage-write')
  }

  async writeColumns(batches: readonly ColumnBatch[]) {
    let count = 0
    for (const batch of batches) count += batch.rowCount
    if (count === 0) return
    if (!this.hasTombstones) this.hasTombstones = batches.some((b) => (b.tombstones?.length ?? 0) > 0)
    const first = this.seq
    await this.deps.db.write(async (conn) => {
      const ownAppender = await this.appenderFor(conn, this.landed.own)
      await this.landed.own.appendColumns(conn, batches, first, ownAppender)
    })
    this.seq += count
    this.staged += count
    await this.hit('sync:after-stage-write')
  }

  skip(partition?: PartitionColumns) {
    if (!partition || Object.keys(partition).length === 0) this.skippedAll = true
    else this.skipped.push(partition)
  }

  retain(partitions: PartitionColumns[]) {
    this.retained = partitions
  }

  async startSnapshot(from: SnapshotFrom) {
    if (this.mode === 'overwrite' && from === 'start') {
      await this.deps.db.write(async (conn) => {
        this.appenders.discardAll()
        await emptyStage(conn, this.landed)
      })
      this.hasTombstones = false
      return
    }
    if (!this.marksDeletes) {
      if (from === 'start') this.readAgainMarkingNothing = true
      return
    }
    if (this.read !== 'incremental') return
    await this.deps.db.write(async (conn) => {
      if (from === 'checkpoint' && !(await seenFits(conn, this.landed))) {
        this.typeWarnings.push(resumedWithoutSeenKeys(this.landed.own.layout.name))
        return
      }
      if (from === 'start') await conn.run(this.landed.createSeen)
      this.seenCreated = true
      this.seenFromSeq = this.seq
      this.read = 'snapshot in a read for the whole source'
    })
  }

  endSnapshot() {
    if (this.read === 'snapshot in a read for the whole source') {
      this.read = 'snapshot ended in a read for the whole source'
    } else if (!this.marksDeletes) {
      this.readAgainMarkingNothing = true
    }
  }

  async commit(state?: unknown) {
    if (this.mode === 'overwrite') {
      if (state !== undefined) {
        await this.deps.db.write(async (conn) => {
          await this.hit('sync:before-cursor-save')
          await this.saveCursor(conn, state)
        })
      }
      return
    }
    if (this.rebuilt) {
      if (state !== undefined) this.rebuildState = state
      return
    }
    if (this.staged === 0 && state === undefined) return
    const hadStaged = this.staged > 0
    let delta: TableDelta | null = null
    await this.deps.db.transaction(async (conn) => {
      if (hadStaged) delta = await this.applyStagedRows(conn)
      if (state !== undefined) {
        await this.hit('sync:before-cursor-save')
        await this.saveCursor(conn, state)
      }
    })
    if (hadStaged) {
      this.markAllTouched()
      if (delta !== null) this.emitDelta(delta)
    } else {
      this.markCreatedTouched()
    }
    this.staged = 0
    if (state !== undefined) this.checkpointed = true
  }

  async applyStaged(conn: DuckDBConnection) {
    this.pendingTouch = false
    this.pendingOwnDelta = null
    if (this.mode === 'overwrite' || this.rebuilt) return false
    const ended = this.read === 'snapshot ended in a read for the whole source'
    if (this.staged === 0 && !ended) return false
    if (this.staged > 0) {
      this.pendingOwnDelta = await this.applyStagedRows(conn)
      this.pendingTouch = true
    }
    if (ended && !this.skippedAll) await this.reconcileWholeSourceSnapshot(conn)
    return true
  }

  private async reconcileWholeSourceSnapshot(conn: DuckDBConnection) {
    const { landed, history, read, skipped } = this
    const unseen = await markUnseenDeleted(conn, { landed, history, read, skipped, bounds: this.deps.bounds })
    if (unseen.kind === 'kept') {
      this.typeWarnings.push(unseen.warning)
    } else if (unseen.kind === 'marked') {
      this.pendingTouch = true
      this.pendingOwnDelta = FULL_DELTA
    }
    await conn.run(`drop table if exists ${this.landed.seen}`)
    this.seenCreated = false
    await recordSnapshot(conn, this.namespace, this.landed.own.layout.name, this.deps.clock())
  }

  stageCommitted() {
    if (this.pendingTouch) {
      this.markAllTouched()
      if (this.pendingOwnDelta !== null) this.emitDelta(this.pendingOwnDelta)
      this.pendingTouch = false
      this.pendingOwnDelta = null
    } else {
      this.markCreatedTouched()
    }
    this.staged = 0
    if (this.read === 'snapshot ended in a read for the whole source') this.read = 'incremental'
  }

  async complete() {
    const warnings: string[] = []
    const outcome = await this.deps.db.transaction((conn) => this.completeInTransaction(conn, warnings))
    if (outcome.touchedAll) {
      this.markAllTouched()
      this.emitDelta(FULL_DELTA)
    } else {
      this.markCreatedTouched()
      for (const table of outcome.touchedSome) {
        this.markTouched(table)
        this.deps.onTableDelta?.(`${this.namespace}.${table.layout.name}`, FULL_DELTA)
      }
    }
    if (!outcome.discarded) this.tablesMode = this.mode
    return [...this.typeWarnings, ...warnings]
  }

  private async completeInTransaction(conn: DuckDBConnection, warnings: string[]) {
    if (this.rebuilt && this.skippedAny() && this.keyChange !== null) {
      warnings.push(keyChangeWaits(this.landed.own.layout.name, this.keyChange, this.skippedSpec()))
      this.appenders.discardAll()
      await dropStages(conn, this.landed, 'dropped')
      return { discarded: true, touchedAll: false, touchedSome: [] as LandedTable[] }
    }
    this.appenders.flushAll()
    const undeclared =
      this.mode === 'overwrite' || (this.rebuilt && !this.skippedAny())
        ? await undeclaredColumns(conn, this.namespace, this.landed)
        : new Map()
    const finalized = await this.finalizeLiveTables(conn, undeclared, warnings)
    const deleted = await this.reconcileDeletesOn(conn, warnings)
    await this.finishBookkeeping(conn)
    await dropStages(conn, this.landed, 'dropped')
    return {
      discarded: false,
      touchedAll: finalized === 'all' || deleted,
      touchedSome: finalized === 'all' ? [] : finalized,
    }
  }

  private reconcileDeletesOn(conn: DuckDBConnection, warnings: string[]) {
    const { landed, mode, history, retained, skippedAll, reconcile, seenCreated, read, skipped } = this
    return reconcileDeletes(
      conn,
      {
        landed,
        mode,
        history,
        retained,
        skippedAll,
        reconcile,
        seenCreated,
        read,
        skipped,
        bounds: this.deps.bounds,
      },
      warnings,
    )
  }

  private async finalizeLiveTables(
    conn: DuckDBConnection,
    undeclared: UndeclaredColumns,
    warnings: string[],
  ): Promise<'all' | LandedTable[]> {
    let result: 'all' | LandedTable[] = []
    if (this.rebuilt && this.skippedAny()) {
      warnings.push(switchWaits(this.landed.own.layout.name, this.tablesMode, this.mode, this.skippedSpec()))
      result = await this.landInTablesMode(conn)
    } else if (this.rebuilt) {
      await swapRebuiltTables(conn, {
        namespace: this.namespace,
        landed: this.landed,
        mode: this.mode,
        undeclared,
        staged: this.staged,
        cursorColumn: this.cursorColumn,
        rebuildState: this.rebuildState,
        applyStaged: (c) => this.applyStagedRows(c),
      })
      result = 'all'
    } else if (this.mode !== 'overwrite' && this.keyChange !== null) {
      await recordKey(conn, this.namespace, this.landed.own.layout)
    }
    const { namespace, landed, mode, keyed, cursorColumn } = this
    if (mode === 'overwrite') {
      const kept = await replaceLiveTables(conn, {
        namespace,
        landed,
        undeclared,
        skipped: this.skipped,
        skippedAll: this.skippedAll,
        keyed,
        seq: this.seq,
        bounds: this.deps.bounds,
        cursorColumn,
      })
      if (kept === 'replaced') result = 'all'
      else warnings.push(kept.warning)
    }
    return result
  }

  private finishBookkeeping(conn: DuckDBConnection) {
    const stream = this.landed.own.layout.name
    const isSnap = this.read === 'scheduled snapshot' || READS_WHOLE_SOURCE.includes(this.read)
    return finishStreamBookkeeping(conn, {
      namespace: this.namespace,
      stream,
      dropView: this.mode === 'append_history' ? undefined : currentView(stream),
      clearCursor: this.read === 'snapshot' || this.mode === 'overwrite',
      snapshotCompleted: isSnap && !this.skippedAny(),
      clearResync: this.scheduledSnapshot === 'not due' || this.readAgainMarkingNothing,
      now: this.deps.clock(),
    })
  }
  private async applyStagedRows(conn: DuckDBConnection): Promise<TableDelta> {
    this.appenders.flushAll()
    const hasTombstones = this.hasTombstones
    const delta =
      this.deps.onTableDelta && !this.created.includes(this.landed.own)
        ? await captureStageDelta(conn, this.landed.own, this.mode, this.keyed, hasTombstones)
        : FULL_DELTA
    await applyStage(conn, {
      landed: this.landed,
      mode: this.mode,
      keyed: this.keyed,
      cursorColumn: this.cursorColumn,
      reconcile: this.reconcile && this.seenCreated,
      seenFromSeq: this.seenFromSeq,
      hasTombstones,
    })
    this.hasTombstones = false
    return delta
  }

  private skippedAny() {
    return this.skippedAll || this.skipped.length > 0
  }

  private skippedSpec() {
    return { partitions: this.skipped, unlisted: this.skippedAll }
  }

  async abort() {
    await this.deps.db.write((conn) => {
      this.appenders.discardAll()
      return dropStages(conn, this.landed, this.resumable ? 'kept' : 'dropped')
    })
  }
}
