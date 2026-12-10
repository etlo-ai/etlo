import {
  columnName,
  containsSecretName,
  errorMessage,
  EVOLVE_EXTRA_COLUMN,
  maskSecretName,
  redact,
  type CallContext,
  type ParentFailure,
  type Partition,
  type SessionCalls,
  type ReadMessage,
  type SchemaEvolution,
  type StreamExpectations,
  type StreamLayout,
  type StreamSchema,
  type WireColumnBatch,
} from '@etlo/connector-sdk'
import type { Logger } from '../shared/log.ts'
import type { SourceDef, StreamStats } from '../shared/types.ts'
import {
  scheduledSnapshotsOf,
  type BatchLimits,
  type Destination,
  type PartitionColumns,
  type StreamWriter,
} from './destination.ts'
import { currentView } from './duckdb-destination.ts'
import type { PlannedStream } from './plan.ts'
import { StagedRecords } from './staged-records.ts'

const DEFAULT_BATCH: BatchLimits = { maxBytes: 8 * 1024 * 1024, maxRecords: 10_000 }

interface CommitPolicy {
  bytes: number
  intervalMs: number
}

const DEFAULT_COMMIT: CommitPolicy = { bytes: 16 * 1024 * 1024, intervalMs: 10_000 }

export interface StreamProgress {
  records: number
  pages: number
  errorRows: number
  commits: number
}

export interface StreamRun {
  destination: Destination
  source: SourceDef
  connector: Pick<SessionCalls, 'read'>
  ctx: CallContext
  expected?: StreamExpectations | undefined
  failedParents?: ParentFailure[] | undefined
  progress(progress: StreamProgress, line?: string): void
  tablesCommitted(tables: string[]): Promise<void>
  commitLanded(tables: string[]): void
  log: Logger
  nowMs(): number
  tuning?: { batch?: Partial<BatchLimits>; commit?: Partial<CommitPolicy> }
}

export function batchLimits(destination: Destination, preferred: Partial<BatchLimits> | undefined) {
  const wanted = { ...DEFAULT_BATCH, ...preferred }
  const hint = destination.batchHint
  return {
    maxBytes: Math.min(wanted.maxBytes, hint?.maxBytes ?? Infinity),
    maxRecords: Math.min(wanted.maxRecords, hint?.maxRecords ?? Infinity),
  }
}

export class SourceError extends Error {
  constructor(override readonly cause: unknown) {
    super(errorMessage(cause))
  }
}

export function progressLine(stream: string, progress: StreamProgress) {
  const bad = progress.errorRows > 0 ? ` (${progress.errorRows.toLocaleString()} with bad values)` : ''
  const pages = `${progress.pages.toLocaleString()} ${progress.pages === 1 ? 'page' : 'pages'}`
  return `${stream}: ${progress.records.toLocaleString()} records${bad}, ${pages}`
}

export function streamOutputs({ layout, mode }: Pick<PlannedStream, 'layout' | 'mode'>) {
  const tables = [layout.table.name, ...layout.children.map((child) => child.name)]
  if (mode === 'append_history') tables.push(currentView(layout.table.name))
  return tables
}

function partitionColumns(layout: StreamLayout, partition: Partition | undefined) {
  if (!partition) return undefined
  const columns: PartitionColumns = {}
  for (const [name, value] of Object.entries(partition)) {
    const column = layout.column(name)
    if (!column) return undefined
    columns[column] = value
  }
  return columns
}

const OVERWRITE_RESUME_KEY = '__etloOverwriteResume'

interface OverwriteResumeEnvelope {
  [OVERWRITE_RESUME_KEY]: true
  state: unknown
}

function wrapOverwriteResume(state: unknown): OverwriteResumeEnvelope {
  return { [OVERWRITE_RESUME_KEY]: true, state }
}

function unwrapOverwriteResume(saved: unknown): { state: unknown } | undefined {
  if (
    saved === null ||
    typeof saved !== 'object' ||
    Array.isArray(saved) ||
    (saved as Record<string, unknown>)[OVERWRITE_RESUME_KEY] !== true ||
    !Object.hasOwn(saved, 'state')
  ) {
    return undefined
  }
  return { state: (saved as OverwriteResumeEnvelope).state }
}

export class StreamSync {
  private readonly counts: StreamProgress = { records: 0, pages: 0, errorRows: 0, commits: 0 }
  private readonly startedAt: number
  private readonly limits: BatchLimits
  private readonly commitPolicy: CommitPolicy
  private readonly keepState: boolean
  private readonly declaredColumns: ReadonlySet<string>
  private resumableSnapshot = false
  private hasCheckpoint = false
  private hasOverwriteResume = false
  private layout: StreamLayout
  private staged: StagedRecords | undefined
  private writer: StreamWriter | undefined
  private bytesSinceCommit = 0
  private lastCommitAt: number
  private batchOpenedAt: number
  private recordsSinceCommit = 0
  private pending: { state: unknown } | undefined
  private pendingAt: number | null = null

  constructor(
    private readonly run: StreamRun,
    private readonly entry: PlannedStream,
  ) {
    this.layout = entry.layout
    this.declaredColumns = new Set(Object.keys(entry.layout.table.columns))
    this.limits = batchLimits(run.destination, run.tuning?.batch)
    this.commitPolicy = { ...DEFAULT_COMMIT, ...run.tuning?.commit }
    this.keepState = entry.mode !== 'overwrite'
    this.startedAt = run.nowMs()
    this.lastCommitAt = this.startedAt
    this.batchOpenedAt = this.startedAt
  }

  get progress(): StreamProgress {
    return { ...this.counts }
  }

  stats(): Pick<StreamStats, 'stream' | 'records' | 'pages' | 'seconds'> {
    const seconds = (this.run.nowMs() - this.startedAt) / 1000
    return {
      stream: this.entry.stream.name,
      records: this.counts.records,
      pages: this.counts.pages,
      seconds: Math.round(seconds * 10) / 10,
    }
  }

  async sync() {
    let warnings: string[]
    try {
      warnings = await this.read()
    } catch (error) {
      await this.recheckCommitted()
      throw error
    }
    const touched = this.writer?.touchedTables ?? []
    if (touched.length > 0) await this.run.tablesCommitted([...touched])
    return warnings
  }

  private async read() {
    const { destination, source, connector, ctx } = this.run
    const { stream, mode, deletes, layout } = this.entry
    const cursorColumn =
      stream.cursorField === undefined
        ? undefined
        : (layout.column(stream.cursorField) ?? columnName(stream.cursorField))
    const writer = await destination.openStream(layout, {
      namespace: source.id,
      mode,
      deletes,
      fullRead: stream.syncMode === 'snapshot',
      onShapeChange: stream.onShapeChange ?? 'keep-the-table',
      scheduledSnapshots: scheduledSnapshotsOf(stream, 'the runtime'),
      ...(cursorColumn ? { cursorColumn } : {}),
      ...(stream.evolvesColumns ? { evolvesColumns: true } : {}),
    })
    this.writer = writer
    this.layout = writer.layout
    this.resumableSnapshot = this.keepState && this.readsInFull(writer)
    if (writer.readAgainBecause !== null) ctx.log(writer.readAgainBecause)
    if (typeof writer.scheduledSnapshot === 'object') ctx.log(writer.scheduledSnapshot.note)
    this.staged = new StagedRecords(this.layout, writer, this.limits)
    const state = await this.savedState(writer)
    if (state !== undefined && this.keepState) this.hasCheckpoint = true
    const { expected, failedParents } = this.run
    const evolved = writer.evolvedColumns
    const hasEvolved = Object.keys(evolved).length > 0
    const evolvedColumnSources = stream.evolvesColumns ? await this.evolvedColumnSources(stream) : undefined
    const request = {
      stream,
      state,
      ...(!this.keepState ? { overwrite: true as const } : {}),
      ...(expected ? { expected } : {}),
      ...(failedParents?.length ? { failedParents } : {}),
      ...(hasEvolved ? { evolvedColumns: { ...evolved } } : {}),
      ...(evolvedColumnSources ? { evolvedColumnSources } : {}),
    }
    return this.pipe(connector.read(ctx, request), writer)
  }

  private async evolvedColumnSources(stream: StreamSchema): Promise<Record<string, string> | undefined> {
    const landed = await this.run.destination.state.landedNames(this.run.source.id)
    const sourceStream = stream.sourceNames?.stream
    const match = landed.find(
      (entry) => entry.name === stream.name && (sourceStream === undefined || entry.source === sourceStream),
    )
    if (!match) return undefined
    const sources: Record<string, string> = {}
    for (const { name, source } of match.columns) {
      if (!this.declaredColumns.has(name) && name !== EVOLVE_EXTRA_COLUMN) sources[name] = source
    }
    return Object.keys(sources).length > 0 ? sources : undefined
  }

  private readsInFull(writer: StreamWriter) {
    return this.entry.stream.syncMode === 'snapshot' || writer.scheduledSnapshot !== 'not due'
  }

  private async savedState(writer: StreamWriter) {
    if (writer.rebuilt) return undefined
    if (!this.keepState) {
      const saved = await this.run.destination.state.get(this.run.source.id, this.entry.stream.name)
      const resumed = unwrapOverwriteResume(saved)
      if (resumed === undefined) return undefined
      this.hasOverwriteResume = true
      return resumed.state
    }
    if (this.readsInFull(writer)) return writer.unfinishedRead?.state
    const saved = await this.run.destination.state.get(this.run.source.id, this.entry.stream.name)
    return unwrapOverwriteResume(saved) === undefined ? saved : undefined
  }

  private async pipe(messages: AsyncIterable<ReadMessage>, writer: StreamWriter) {
    const iterator = messages[Symbol.asyncIterator]()
    let finished = false
    try {
      for (;;) {
        this.run.ctx.signal.throwIfAborted()
        const next = await this.next(iterator)
        if (next.done) {
          finished = true
          break
        }
        await this.take(next.value, writer)
      }
      this.run.ctx.signal.throwIfAborted()
      await this.commit(writer)
      const warnings = await writer.complete()
      if (!this.keepState && this.hasOverwriteResume) await this.clearOverwriteResume()
      return warnings
    } catch (error) {
      const cause = await this.endEarly(error, writer)
      throw cause
    } finally {
      if (!finished) await iterator.return?.().catch(() => {})
    }
  }

  private async next(iterator: AsyncIterator<ReadMessage>) {
    try {
      return await iterator.next()
    } catch (error) {
      throw new SourceError(error)
    }
  }

  private async take(message: ReadMessage, writer: StreamWriter) {
    if (message.type === 'checkpoint') {
      if (!this.keepState) {
        await this.syncOverwriteResume(message, writer)
        return
      }
      this.hasCheckpoint = true
      this.pending = { state: message.state }
      this.pendingAt = this.stagedRecords().buffered
      if (this.shouldCommitCheckpoint(message, writer)) await this.commitWhileReading(writer)
      return
    }
    if (message.type === 'skipped') {
      writer.skip(partitionColumns(this.layout, message.partition))
      return
    }
    if (message.type === 'partitions') {
      this.retain(message.partitions, writer)
      return
    }
    if (message.type === 'schema') {
      await this.evolveSchema(message, writer)
      return
    }
    if (message.type === 'columns') {
      await this.addColumns(message.batch, writer)
    } else {
      await this.addRecords(message.records, writer)
    }
    this.counts.pages++
    this.report(progressLine(this.entry.stream.name, this.counts))
    if (this.partFilledBatchDue()) await this.commitWhileReading(writer)
  }

  private async evolveSchema(changes: SchemaEvolution, writer: StreamWriter) {
    this.refuseSecretColumnNames(changes)
    await this.send(writer)
    await this.stagedRecords().flush(0)
    const widened = await writer.evolveSchema(changes)
    for (const { column, from, to } of widened) {
      this.run.ctx.trace?.({
        type: 'column_widened',
        stream: this.entry.stream.name,
        column,
        from,
        to,
      })
    }
    this.layout = writer.layout
    this.staged = new StagedRecords(this.layout, writer, this.limits)
    await this.keepEvolvedColumnSources(changes)
  }

  private async keepEvolvedColumnSources(changes: SchemaEvolution) {
    const columnSources: Record<string, string> = {}
    const added = changes.addColumns ?? {}
    for (const [column, source] of Object.entries(changes.columnSources ?? {})) {
      if (
        !Object.hasOwn(added, column) ||
        this.declaredColumns.has(column) ||
        column === EVOLVE_EXTRA_COLUMN
      ) {
        continue
      }
      columnSources[column] = source
    }
    if (Object.keys(columnSources).length === 0) return
    const stream = this.entry.stream
    await this.run.destination.state.keepNames(this.run.source.id, [
      {
        ...stream,
        sourceNames: {
          stream: stream.sourceNames?.stream ?? stream.name,
          columnSources,
        },
      },
    ])
  }

  private refuseSecretColumnNames(changes: SchemaEvolution) {
    const names = [
      ...Object.keys(changes.addColumns ?? {}),
      ...Object.keys(changes.widenColumns ?? {}),
      ...Object.keys(changes.columnSources ?? {}),
      ...Object.values(changes.columnSources ?? {}),
    ]
    const leaked = names.filter((name) => containsSecretName(name, this.run.ctx.secrets))
    if (leaked.length === 0) return
    const shown = leaked.map((name) => maskSecretName(name, this.run.ctx.secrets)).join(', ')
    throw new Error(
      `${this.entry.stream.name}: an evolved column name contains one of the source's secret values (${shown}), ` +
        'so the stream stopped rather than expose it in the table schema.',
    )
  }

  private retain(partitions: Partition[], writer: StreamWriter) {
    const columns = partitions.map((partition) => partitionColumns(this.layout, partition))
    const known = columns.filter((partition) => partition !== undefined)
    if (known.length === columns.length) writer.retain(known)
  }

  private async syncOverwriteResume(
    message: Extract<ReadMessage, { type: 'checkpoint' }>,
    writer: StreamWriter,
  ) {
    if (writer.rebuilt) return
    if (message.resumable === true) {
      await writer.commit(wrapOverwriteResume(message.state))
      this.hasOverwriteResume = true
      return
    }
    if (this.hasOverwriteResume) await this.clearOverwriteResume()
  }

  private async clearOverwriteResume() {
    await this.run.destination.state.clear(this.run.source.id, this.entry.stream.name)
    this.hasOverwriteResume = false
  }

  private shouldCommitCheckpoint(
    message: Extract<ReadMessage, { type: 'checkpoint' }>,
    writer: StreamWriter,
  ) {
    if (message.takesBack === true || this.commitDue()) return true
    if (!this.keepState || writer.rebuilt) return false
    return (
      message.resumable === true || (this.stagedRecords().buffered === 0 && this.recordsSinceCommit === 0)
    )
  }

  private commitDue() {
    if (this.writer?.rebuilt) return false
    const elapsed = this.run.nowMs() - this.lastCommitAt
    return this.bytesSinceCommit >= this.commitPolicy.bytes || elapsed >= this.commitPolicy.intervalMs
  }

  private partFilledBatchDue() {
    if (!this.commitsWithoutCheckpoint() || this.writer?.rebuilt || this.recordsSinceCommit === 0) {
      return false
    }
    return this.run.nowMs() - this.batchOpenedAt >= this.commitPolicy.intervalMs
  }

  private async addRecords(records: Record<string, unknown>[], writer: StreamWriter) {
    const staged = this.stagedRecords()
    let offset = 0
    while (offset < records.length) {
      const { count, bytes, errorRows } = staged.addSlice(records, offset)
      offset += count
      this.bytesSinceCommit += bytes
      this.recordsSinceCommit += count
      this.counts.records += count
      this.counts.errorRows += errorRows
      if (!staged.full) continue
      if (this.commitsWithoutCheckpoint() && this.commitDue()) await this.commitWhileReading(writer)
      else await this.send(writer)
    }
  }

  private async addColumns(batch: WireColumnBatch, writer: StreamWriter) {
    const staged = this.stagedRecords()
    let offset = 0
    while (offset < batch.rowCount) {
      const { count, bytes, errorRows } = staged.addColumnBatch(batch, offset)
      offset += count
      this.bytesSinceCommit += bytes
      this.recordsSinceCommit += count
      this.counts.records += count
      this.counts.errorRows += errorRows
      if (!staged.full) continue
      if (this.commitsWithoutCheckpoint() && this.commitDue()) await this.commitWhileReading(writer)
      else await this.send(writer)
    }
  }

  private commitsWithoutCheckpoint() {
    return this.resumableSnapshot && !this.hasCheckpoint
  }

  private stagedRecords() {
    if (!this.staged) throw new Error('A stream took a message before its writer opened')
    return this.staged
  }

  private async send(writer: StreamWriter, count = this.stagedRecords().buffered) {
    const covered = this.pendingAt ?? count
    if (this.resumableSnapshot && this.pending !== undefined && count > covered) {
      await this.commitWhileReading(writer, covered)
      await this.stagedRecords().send(count - covered)
      return
    }
    if (this.pendingAt !== null) this.pendingAt = this.pendingAt >= count ? this.pendingAt - count : null
    await this.stagedRecords().send(count)
    this.batchOpenedAt = this.run.nowMs()
  }

  private async commitWhileReading(writer: StreamWriter, upTo?: number) {
    await this.commit(writer, upTo)
    if (!this.publishesAtEnd() && writer.touchedTables.length > 0) {
      this.run.commitLanded([...writer.touchedTables])
    }
  }

  private publishesAtEnd() {
    return this.entry.mode === 'overwrite' || this.writer?.rebuilt === true
  }

  private async commit(writer: StreamWriter, upTo = this.stagedRecords().buffered) {
    await this.stagedRecords().flush(upTo)
    const checkpoint = this.keepState ? this.pending : undefined
    await writer.commit(checkpoint?.state)
    this.counts.commits++
    this.pending = undefined
    this.pendingAt = null
    this.bytesSinceCommit = 0
    this.recordsSinceCommit = 0
    this.lastCommitAt = this.run.nowMs()
    this.batchOpenedAt = this.lastCommitAt
    this.report()
  }

  private async endEarly(failure: unknown, writer: StreamWriter) {
    const cause = failure instanceof SourceError ? failure.cause : failure
    const salvage = failure instanceof SourceError || this.run.ctx.signal.aborted
    const committable = this.committableRecords(writer)
    const staged = this.staged
    if (salvage && committable !== null && staged && !staged.failed) {
      try {
        await this.send(writer, committable)
        staged.drop()
        await this.commit(writer)
      } catch {}
    }
    await staged?.settled()
    await writer.abort(cause).catch(() => {})
    return cause
  }

  private committableRecords(writer: StreamWriter) {
    if (!this.keepState || writer.rebuilt || this.pending === undefined) return null
    return this.pendingAt
  }

  private async recheckCommitted() {
    if (this.publishesAtEnd()) return
    const outputs = [...(this.writer?.touchedTables ?? [])]
    if (outputs.length === 0) return
    try {
      await this.run.tablesCommitted(outputs)
    } catch (error: unknown) {
      const message = redact(errorMessage(error), this.run.ctx.secrets)
      this.run.log
        .scoped(this.run.source.id)
        .warn(
          `Couldn't re-check ${outputs.join(', ')} after the stream ended early (${message}). ` +
            'Dashboards reading them may show older results until the next sync succeeds.',
        )
    }
  }

  private report(line?: string) {
    this.run.progress(this.progress, line)
  }
}
