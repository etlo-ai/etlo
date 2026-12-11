import {
  CommittedStates,
  errorMessage,
  redact,
  type CallContext,
  type ReplicationApproval,
  type SessionCalls,
  type SnapshotFrom,
  type SourceReadMessage,
  type WireColumnBatch,
} from '@etlo/connector-sdk'
import { FailpointTriggeredError } from '../shared/failpoints.ts'
import type { Logger } from '../shared/log.ts'
import type { SourceDef, StreamStats } from '../shared/types.ts'
import {
  scheduledSnapshotsOf,
  type BatchLimits,
  type Destination,
  type SourceCheckpoint,
  type StreamWriter,
} from './destination.ts'
import type { PlannedStream } from './plan.ts'
import { StagedRecords } from './staged-records.ts'
import { batchLimits, progressLine, SourceError, streamOutputs, type StreamProgress } from './stream-sync.ts'

export interface SourceRun {
  destination: Destination
  source: SourceDef
  connector: Pick<SessionCalls, 'readSource'>
  ctx: CallContext
  approval: ReplicationApproval
  progress(progress: StreamProgress, line?: string): void
  warned(message: string): void
  tablesCommitted(tables: string[]): Promise<void>
  commitLanded(tables: string[]): void
  log: Logger
  tuning?: { batch?: Partial<BatchLimits> }
}

export type TableRead = { status: 'succeeded'; warnings: string[] } | { status: 'failed'; error: unknown }

type TableState = { status: 'reading' } | { status: 'failed'; error: unknown }

const ALL_TABLES = 'all tables'

const MISSED_CHANGES = { missed: 'changes' }

const missedChanges = (state: unknown) =>
  typeof state === 'object' && state !== null && (state as { missed?: unknown }).missed === 'changes'

interface MissedMarks {
  missed(stream: string): Promise<void>
}

class SourceTable {
  private readonly counts: StreamProgress = { records: 0, pages: 0, errorRows: 0, commits: 0 }
  private state: TableState = { status: 'reading' }

  constructor(
    readonly entry: PlannedStream,
    readonly writer: StreamWriter,
    private readonly staged: StagedRecords,
    private readonly seconds: () => number,
    private readonly marks: MissedMarks,
  ) {}

  get progress(): StreamProgress {
    return { ...this.counts }
  }

  get reading() {
    return this.state.status === 'reading'
  }

  get publishesAtEnd() {
    return this.entry.mode === 'overwrite'
  }

  outputs() {
    return streamOutputs({ layout: this.entry.layout, mode: this.writer.tablesMode })
  }

  stats(): Pick<StreamStats, 'stream' | 'records' | 'pages' | 'seconds'> {
    const { records, pages } = this.counts
    return { stream: this.entry.stream.name, records, pages, seconds: this.seconds() }
  }

  async add(records: Record<string, unknown>[]) {
    if (!this.reading) return
    try {
      let offset = 0
      while (offset < records.length) {
        const { count, errorRows } = this.staged.addSlice(records, offset)
        offset += count
        this.counts.records += count
        this.counts.errorRows += errorRows
        if (this.staged.full) await this.staged.send()
      }
      this.counts.pages++
    } catch (error) {
      await this.failAlone(error)
    }
  }

  async addColumns(batch: WireColumnBatch) {
    if (!this.reading) return
    try {
      let offset = 0
      while (offset < batch.rowCount) {
        const { count, errorRows } = this.staged.addColumnBatch(batch, offset)
        offset += count
        this.counts.records += count
        this.counts.errorRows += errorRows
        if (this.staged.full) await this.staged.send()
      }
      this.counts.pages++
    } catch (error) {
      await this.failAlone(error)
    }
  }

  async startSnapshot(from: SnapshotFrom) {
    if (!this.reading) return
    try {
      await this.staged.flush()
      await this.writer.startSnapshot(from)
    } catch (error) {
      await this.failAlone(error)
    }
  }

  endSnapshot() {
    if (this.reading) this.writer.endSnapshot()
  }

  async flush() {
    if (!this.reading) return
    try {
      await this.staged.flush()
    } catch (error) {
      await this.failAlone(error)
    }
  }

  async complete(): Promise<TableRead> {
    if (this.state.status === 'failed') return this.state
    try {
      return { status: 'succeeded', warnings: await this.writer.complete() }
    } catch (error) {
      await this.failAlone(error)
      return { status: 'failed', error }
    }
  }

  private async failAlone(cause: unknown) {
    if (cause instanceof FailpointTriggeredError) throw cause
    await this.fail(cause)
    await this.marks.missed(this.entry.stream.name)
  }

  async fail(cause: unknown) {
    if (!this.reading) return
    this.state = { status: 'failed', error: cause }
    this.staged.drop()
    await this.staged.settled()
    await this.writer.abort(cause).catch(() => {})
  }
}

export class SourceSync {
  private readonly tables = new Map<string, SourceTable>()
  private readonly committed = new CommittedStates()
  private readonly startedAt = performance.now()
  private readonly limits: BatchLimits
  private commits = 0
  private missed: string[] = []
  private readonly toReadWhole: string[] = []

  constructor(
    private readonly run: SourceRun,
    private readonly planned: PlannedStream[],
  ) {
    this.limits = batchLimits(run.destination, run.tuning?.batch)
  }

  table(stream: string) {
    return this.tables.get(stream)
  }

  async sync(): Promise<Map<string, TableRead>> {
    await this.open()
    try {
      await this.pipe()
    } catch (error) {
      const cause = error instanceof SourceError ? error.cause : error
      for (const table of this.tables.values()) await table.fail(cause)
      await this.recheckCommitted()
      throw cause
    } finally {
      this.committed.end()
    }
    const reads = new Map<string, TableRead>()
    for (const [stream, table] of this.tables) reads.set(stream, await table.complete())
    await this.clearLanded(reads)
    const succeeded = [...this.tables.values()].filter(
      (table) => reads.get(table.entry.stream.name)?.status === 'succeeded',
    )
    const touched = succeeded.flatMap((table) => table.writer.touchedTables)
    if (touched.length > 0) await this.run.tablesCommitted(touched)
    return reads
  }

  private async open() {
    const { destination, source } = this.run
    const seconds = () => Math.round((performance.now() - this.startedAt) / 100) / 10
    for (const entry of this.planned) {
      const { stream, mode, deletes, layout } = entry
      const cursorColumn = stream.cursorField === undefined ? undefined : layout.column(stream.cursorField)
      const writer = await destination.openStream(layout, {
        namespace: source.id,
        mode,
        deletes,
        fullRead: stream.syncMode === 'snapshot',
        scheduledSnapshots: scheduledSnapshotsOf(stream, 'the connector'),
        onShapeChange: stream.onShapeChange ?? 'keep-the-table',
        ...(cursorColumn ? { cursorColumn } : {}),
      })
      const staged = new StagedRecords(layout, writer, this.limits)
      const table = new SourceTable(entry, writer, staged, seconds, this.marks)
      this.tables.set(stream.name, table)
      if (typeof writer.scheduledSnapshot === 'object') {
        this.run.ctx.log?.(writer.scheduledSnapshot.note)
        this.toReadWhole.push(stream.name)
      }
      if (writer.readAgainBecause !== null && writer.tablesMode === mode) {
        this.run.ctx.log?.(writer.readAgainBecause)
        this.toReadWhole.push(stream.name)
      } else if (writer.rebuilt && mode !== 'overwrite') {
        const refused = new Error(rebuildRefused(source.id, stream.name, writer.tablesMode, mode))
        for (const opened of this.tables.values()) await opened.fail(refused)
        throw refused
      }
    }
  }

  private get marks(): MissedMarks {
    const { destination, source } = this.run
    return { missed: (stream) => destination.state.put(source.id, stream, MISSED_CHANGES) }
  }

  private async missedChanges() {
    const { destination, source } = this.run
    const missed: string[] = []
    for (const { stream, mode } of this.planned) {
      const readWhole = mode === 'overwrite' || this.toReadWhole.includes(stream.name)
      if (readWhole || missedChanges(await destination.state.get(source.id, stream.name))) {
        missed.push(stream.name)
      }
    }
    this.missed = missed
    return missed
  }

  private async clearLanded(reads: Map<string, TableRead>) {
    const { destination, source } = this.run
    for (const stream of this.missed) {
      if (reads.get(stream)?.status === 'succeeded') await destination.state.clear(source.id, stream)
    }
  }

  private async pipe() {
    const { connector, ctx, destination, source } = this.run
    const state = await destination.state.sourceState(source.id)
    const streams = this.planned.map(({ stream }) => stream)
    const missedChanges = await this.missedChanges()
    const request = { streams, state, committed: this.committed, approval: this.run.approval, missedChanges }
    const messages = connector.readSource(ctx, request)
    const iterator = messages[Symbol.asyncIterator]()
    let finished = false
    try {
      for (;;) {
        ctx.signal.throwIfAborted()
        const next = await this.next(iterator)
        if (next.done) {
          finished = true
          break
        }
        await this.take(next.value)
      }
      ctx.signal.throwIfAborted()
      await this.commit(null)
    } finally {
      if (!finished) await iterator.return?.().catch(() => {})
    }
  }

  private async next(iterator: AsyncIterator<SourceReadMessage>) {
    try {
      return await iterator.next()
    } catch (error) {
      throw new SourceError(error)
    }
  }

  private requireTable(stream: string) {
    const table = this.tables.get(stream)
    if (!table) throw new Error(unknownStream(stream))
    return table
  }

  private async take(message: SourceReadMessage) {
    switch (message.type) {
      case 'records':
        await this.requireTable(message.stream).add(message.records)
        this.report(progressLine(ALL_TABLES, this.progress()))
        return
      case 'columns':
        await this.requireTable(message.stream).addColumns(message.batch)
        this.report(progressLine(ALL_TABLES, this.progress()))
        return
      case 'snapshot':
        await this.requireTable(message.stream).startSnapshot(message.from)
        return
      case 'snapshot-end':
        this.requireTable(message.stream).endSnapshot()
        return
      case 'warning':
        this.run.warned(redact(message.message, this.run.ctx.secrets))
        return
      case 'checkpoint':
        await this.commit({ state: message.state })
        this.committed.committed(message.state)
        return
      default:
        throw new Error(unknownMessage((message as { type: unknown }).type))
    }
  }

  private async commit(checkpoint: SourceCheckpoint | null) {
    const reading = [...this.tables.values()].filter((table) => table.reading)
    for (const table of reading) await table.flush()
    const live = reading.filter((table) => table.reading)
    await this.run.destination.commitSource(
      this.run.source.id,
      live.map((table) => table.writer),
      checkpoint,
    )
    this.commits++
    this.report()
    const landed = live
      .filter((table) => !table.publishesAtEnd)
      .flatMap((table) => table.writer.touchedTables)
    if (landed.length > 0) this.run.commitLanded(landed)
  }

  private async recheckCommitted() {
    const outputs = [...this.tables.values()]
      .filter((table) => !table.publishesAtEnd)
      .flatMap((table) => table.writer.touchedTables)
    if (outputs.length === 0) return
    try {
      await this.run.tablesCommitted(outputs)
    } catch (error: unknown) {
      const message = redact(errorMessage(error), this.run.ctx.secrets)
      this.run.log
        .scoped(this.run.source.id)
        .warn(
          `Couldn't re-check ${outputs.join(', ')} after the read for the whole source ended early (${message}). ` +
            'Dashboards reading them may show older results until the next sync succeeds.',
        )
    }
  }

  private progress(): StreamProgress {
    const total: StreamProgress = { records: 0, pages: 0, errorRows: 0, commits: this.commits }
    for (const table of this.tables.values()) {
      const { records, pages, errorRows } = table.progress
      total.records += records
      total.pages += pages
      total.errorRows += errorRows
    }
    return total
  }

  private report(line?: string) {
    this.run.progress(this.progress(), line)
  }
}

const unknownStream = (stream: string) =>
  `The connector sent a message for "${stream}", which this sync doesn't read: a read for the whole source names ` +
  'only the streams in its request. This is a bug in the connector.'

const unknownMessage = (type: unknown) =>
  `The connector sent a "${String(type)}" message, which a read for the whole source doesn't take: it sends ` +
  'records, checkpoints, snapshots and warnings. This is a bug in the connector.'

const rebuildRefused = (source: string, stream: string, built: string, mode: string) =>
  `Invalid stream settings in sources/${source}.json: streams.${stream}: its tables were built in ${built} mode, and ` +
  `a read for the whole source can't rebuild one table in ${mode} mode, since every table moves from the source's ` +
  `one checkpoint. Set its mode back to ${built}, or to overwrite, which replaces the table at each sync.`
