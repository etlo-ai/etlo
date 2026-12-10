import {
  StreamSkipped,
  type ColumnType,
  type ConnectorContext,
  type LandedNames,
  type ParentFailure,
  type Partition,
  type ReadMessage,
  type StreamExpectations,
  type StreamSchema,
} from '../connector.ts'
import { landedOf } from '../landed-names.ts'
import { hasFreshPendingJob, type CursorMessage } from './export-job.ts'
import { isPartitionValue } from './page-records.ts'
import { checkStream, partitionLabel, syncOrder } from './partitions.ts'
import {
  inPartition,
  labelOr,
  logSkip,
  PageLimitError,
  recordsCollector,
  SkipAfterPagesError,
  skipLabel,
  skippedPart,
  statsLine,
  withRetries,
  type ParentView,
  type PartitionReadOptions,
  type ReadStats,
  type ResolvedPartitions,
  type StreamRead,
} from './read-run-helpers.ts'
import { PageReader } from './read-run-pages.ts'
import { PartitionResolver } from './read-run-partitions.ts'
import { ReadTransport } from './read-run-transport.ts'
import { RunTables, type StaticSpecTables } from './run-tables.ts'
import { SchemaDrift } from './schema-drift.ts'
import { SchemaFromResolver } from './schema-from.ts'
import { requireRows, requireValues } from './site-change.ts'
import { schemaDriftOf, type AccountSpec, type FieldOptionsSpec, type StreamSpec } from './spec.ts'
import { CheckpointState } from './stream-state.ts'
import { StreamTemplateExpander } from './stream-templates.ts'

export { PageLimitError }

function isChangedOnly(stream: StreamSpec) {
  return stream.partition?.type === 'parent' && stream.partition.changedOnly === true
}

function finalCheckpoint(read: StreamRead, resolved: ResolvedPartitions, changedOnly: boolean) {
  const { stream, state } = read
  if (!stream.incremental || !stream.partition) return undefined
  return state.final({
    read: resolved.partitions,
    changedOnly,
    parentAfter: resolved.parentState,
    parentSkipped: resolved.skipped,
    skippedPartitions: read.skippedPartitions,
  })
}

interface StreamReadOptions {
  parentView?: ParentView
  expected?: StreamExpectations
  requested?: StreamSchema
  evolvedColumns?: Record<string, ColumnType>
  evolvedColumnSources?: Record<string, string>
  overwrite?: true
}

function checkpointMessage(
  read: StreamRead,
  partition: Partition,
  remaining: readonly Partition[],
  message: CursorMessage,
): ReadMessage {
  const committed = read.state.commit(partition, message.saved)
  const resumable =
    message.resumable === true ||
    (read.overwrite === true && hasFreshPendingJob(read.stream.export, remaining, committed, Date.now()))
  return {
    type: 'checkpoint',
    state: committed,
    ...(message.takesBack ? { takesBack: true as const } : {}),
    ...(resumable ? { resumable: true as const } : {}),
  }
}

export class ReadRun {
  private readonly tables: RunTables
  private readonly transport: ReadTransport
  private readonly pages: PageReader
  private readonly partitions: PartitionResolver
  private readonly schemaFrom: SchemaFromResolver
  private readonly streamTemplates: StreamTemplateExpander
  private templatesExpanded = false

  constructor(
    base: StaticSpecTables,
    private readonly ctx: ConnectorContext,
  ) {
    this.tables = new RunTables(base)
    this.transport = new ReadTransport(this.tables.spec, this.tables.requests, ctx)
    this.pages = new PageReader(this.tables, ctx, this.transport)
    this.partitions = new PartitionResolver(this.tables, ctx, this.pages, (stream, state, parentView) =>
      this.readStream(stream, state, { parentView }),
    )
    this.schemaFrom = new SchemaFromResolver(this.tables, ctx, this.pages, this.partitions)
    this.streamTemplates = new StreamTemplateExpander(this.tables, ctx, this.pages, this.partitions)
  }

  async discover(landed: readonly LandedNames[], selected?: readonly string[]): Promise<StreamSchema[]> {
    const synced = syncOrder(this.tables.spec).filter((stream) => !stream.hidden)
    const discovered: StreamSchema[] = []
    for (const stream of synced) {
      const resolved = await this.schemaFrom.resolve(stream, landed)
      discovered.push(resolved.schema)
    }
    const expanded = await this.streamTemplates.expand(landed, selected)
    this.templatesExpanded = true
    for (const instance of expanded.instances) {
      const resolved = await this.schemaFrom.resolve(instance.stream, landed, {
        sourceStream: instance.source,
        defaultSelected: instance.defaultSelected,
      })
      discovered.push(resolved.schema)
    }
    discovered.push(...expanded.unavailable)
    return discovered
  }

  async *readRequested(
    requested: StreamSchema,
    state: unknown,
    options: Omit<StreamReadOptions, 'parentView' | 'requested'> = {},
  ): AsyncGenerator<ReadMessage> {
    let stream = this.tables.byName.get(requested.name)
    if (!stream && !this.templatesExpanded && this.tables.spec.streamTemplates.length > 0) {
      await this.streamTemplates.expand(landedOf([requested]))
      this.templatesExpanded = true
      stream = this.tables.byName.get(requested.name)
    }
    if (!stream) {
      throw new Error(
        `Unknown stream ${requested.name}: the spec declares no stream of that name; read one that discover() lists`,
      )
    }
    if (stream.hidden) {
      throw new Error(
        `streams.${requested.name} is hidden: it's only read as another stream's parent, not synced`,
      )
    }
    yield* this.readStream(stream, state, { ...options, requested })
  }

  parentsFailed(failures: ParentFailure[]) {
    this.partitions.parentsFailed(failures)
  }

  readOptions(options: FieldOptionsSpec, limit?: number) {
    return this.partitions.readOptions(options, limit)
  }

  async readAccount(account: AccountSpec) {
    const stream = this.tables.byName.get(account.stream)
    if (!stream) throw new Error(`account.stream: no stream named "${account.stream}"`)
    let record: unknown
    const pages = this.pages.readPages(
      stream,
      {},
      { collect: (records) => (record ??= records[0]), lookups: 'all' },
    )
    for await (const _ of pages) {
    }
    const { templates } = this.tables
    const input = templates.recordInput(this.ctx, { partition: {}, record })
    const id = await templates.compute(account.id, 'account.id', input)
    if (!isPartitionValue(id)) {
      throw new Error(`account.id: streams.${stream.name} gave no account id for this credential`)
    }
    const label = await templates.compute(account.label, 'account.label', input)
    return { id: String(id), label: labelOr(label, String(id)) }
  }

  async *readStream(
    stream: StreamSpec,
    state: unknown,
    options: StreamReadOptions = {},
  ): AsyncGenerator<ReadMessage> {
    const { parentView, expected, requested } = options
    const active = await this.resolvedForRead(stream, parentView, requested)
    const stats: ReadStats = { windows: 0, restarts: 0, lookupBatches: 0, tombstones: 0 }
    try {
      const read = this.streamRead(active, state, stats, options)
      if (!parentView && this.tables.spec.transport === 'browser') read.expected = expected
      yield* this.readParts(read)
    } catch (error) {
      if (!parentView && this.tables.parentPaths.has(active.name)) {
        this.partitions.markParentFailed(active.name, error)
      }
      throw error
    } finally {
      const line = statsLine(`streams.${active.name}`, stats)
      if (line && !parentView) this.ctx.log(line)
    }
  }

  private async resolvedForRead(
    stream: StreamSpec,
    parentView: ParentView | undefined,
    requested: StreamSchema | undefined,
  ): Promise<StreamSpec> {
    if (parentView || !stream.schemaFrom) return this.tables.byName.get(stream.name) ?? stream
    const cached = this.schemaFrom.cached(stream.name)
    if (cached) return cached.stream
    const resolved = await this.schemaFrom.resolve(stream, requested ? landedOf([requested]) : [])
    return resolved.stream
  }

  async check() {
    const target = await this.checkTarget()
    if (!target) return
    const stream = target.stream.schemaFrom
      ? (await this.schemaFrom.resolve(target.stream, [])).stream
      : target.stream
    const built = await this.tables.requests.build(
      this.ctx,
      stream,
      target.partition,
      this.tables.scopeOf(stream.name),
    )
    const label = `streams.${target.stream.name}`
    if (target.stream.page) {
      await this.transport.startPageOpened()
      await this.transport.extractedPage(stream, label, built.request, target.stream.page)
      return
    }
    const isFile =
      target.stream.file !== undefined &&
      target.stream.file.url === undefined &&
      target.stream.file.urls === undefined
    if (isFile) {
      const file = await this.transport.requestedFile(target.stream, built, { retries: 1 })
      await file.body.cancel()
      return
    }
    await this.transport.fetchPage(target.stream, label, built, { retries: 1 })
  }

  private streamRead(
    stream: StreamSpec,
    saved: unknown,
    stats: ReadStats,
    { parentView, evolvedColumns, evolvedColumnSources, overwrite }: StreamReadOptions,
  ): StreamRead {
    const state = new CheckpointState(saved, { overwrite })
    return {
      stream,
      state,
      stats,
      drift: parentView ? undefined : this.driftTracker(stream, evolvedColumns, evolvedColumnSources),
      capture: this.partitions.captureRows(stream, state),
      parentView,
      pages: 0,
      records: 0,
      expected: undefined,
      full: saved === undefined || saved === null,
      skipped: false,
      skippedPartitions: [],
      ...(overwrite ? { overwrite: true as const } : {}),
    }
  }

  private async *readParts(read: StreamRead): AsyncGenerator<ReadMessage> {
    const { stream, state, parentView } = read
    const resolved = await this.partitions.partitionsOf(stream, state)
    if (resolved.skipped) yield { type: 'skipped' }
    const listed = await this.listedForStream(stream, resolved, parentView)
    if (listed) yield { type: 'partitions', partitions: listed }
    read.skipped = resolved.skipped
    const changedOnly = isChangedOnly(stream)
    const partitions = changedOnly ? withRetries(resolved.partitions, state.retries) : resolved.partitions
    for (const [index, partition] of partitions.entries()) {
      this.tracePartition(stream, index, partitions.length, parentView)
      if (yield* this.readPart(read, partition, partitions.slice(index))) return
    }
    requireRows(stream, read)
    read.capture?.done(read.skipped)
    const checkpoint = finalCheckpoint(read, resolved, changedOnly)
    if (checkpoint) yield { type: 'checkpoint', state: checkpoint }
  }

  private listedForStream(
    stream: StreamSpec,
    resolved: ResolvedPartitions,
    parentView: ParentView | undefined,
  ) {
    if (parentView || this.ctx.partitions || resolved.skipped) return null
    return this.partitions.listedPartitions(stream)
  }

  private tracePartition(
    stream: StreamSpec,
    index: number,
    total: number,
    parentView: ParentView | undefined,
  ) {
    if (!stream.partition || parentView) return
    this.ctx.trace?.({
      type: 'partition',
      stream: stream.name,
      number: index + 1,
      total,
      kind: 'partition',
    })
  }

  private async *readPart(
    read: StreamRead,
    partition: Partition,
    remaining: readonly Partition[],
  ): AsyncGenerator<ReadMessage, boolean> {
    const { stream } = read
    yield* this.tombstonesOf(read, partition, true)
    let partitionSkipped = false
    try {
      yield* this.partitionMessages(read, partition, remaining)
    } catch (error) {
      if (error instanceof StreamSkipped) {
        if (read.pages > 0) {
          throw new SkipAfterPagesError(partitionLabel(stream, partition), read.pages, error)
        }
        logSkip(this.ctx, skipLabel(stream, partition, error), error)
        yield { type: 'skipped' }
        read.capture?.done(true)
        return true
      }
      if (!logSkip(this.ctx, partitionLabel(stream, partition), error)) {
        throw inPartition(error, stream, partition)
      }
      partitionSkipped = true
    }
    if (partitionSkipped) {
      yield skippedPart(partition)
      read.skippedPartitions.push(partition)
      read.skipped = true
    }
    yield* this.tombstonesOf(read, partition, false)
    return false
  }

  private async *partitionMessages(
    read: StreamRead,
    partition: Partition,
    remaining: readonly Partition[],
  ): AsyncGenerator<ReadMessage> {
    const { stream, state, parentView } = read
    const options: PartitionReadOptions = {
      saved: state.savedOf(partition),
      collect: recordsCollector(read, partition),
      lookups: parentView ? 'children' : 'all',
      stats: read.stats,
      drift: read.drift,
      shape: read.expected?.shape,
    }
    const checked = this.tables.spec.transport === 'browser' && !parentView
    for await (const message of this.pages.readPartition(stream, partition, options)) {
      if (message.type === 'schema') {
        yield message
      } else if (message.type === 'records') {
        if (checked) requireValues(stream, message.records)
        read.pages++
        read.records += message.records.length
        yield message
      } else {
        yield checkpointMessage(read, partition, remaining, message)
      }
    }
  }

  private async *tombstonesOf(read: StreamRead, partition: Partition, before: boolean) {
    const { stream, parentView, stats, drift } = read
    const test = this.ctx.partitions !== undefined
    const tombstones = stream.tombstones
    if (parentView || !tombstones || before !== test) return
    const stopAfterPages = test ? 1 : undefined
    const options = { tombstoneParams: tombstones.params, stopAfterPages, stats, drift }
    for await (const message of this.pages.readTombstones(stream, partition, options)) {
      if (message.type === 'records') read.pages++
      yield message
    }
  }

  private driftTracker(
    stream: StreamSpec,
    evolvedColumns?: Record<string, ColumnType>,
    evolvedColumnSources?: Record<string, string>,
  ) {
    const known = this.tables.knownFields.get(stream.name) ?? new Set<string>()
    const declaredColumns = Object.keys(this.tables.columnsByStream.get(stream.name) ?? {})
    return new SchemaDrift({
      stream: stream.name,
      rule: schemaDriftOf(stream),
      known,
      declaredColumns,
      ...(evolvedColumns ? { evolvedColumns } : {}),
      ...(evolvedColumnSources ? { evolvedColumnSources } : {}),
      ...(stream.incremental ? { cursorField: stream.incremental.cursorField } : {}),
      ctx: this.ctx,
    })
  }

  private async checkTarget() {
    const stream = checkStream(this.tables.spec)
    if (!stream) return null
    if (!stream.partition) return { stream, partition: {} }
    const [partition] = (await this.partitions.partitionsOf(stream)).partitions
    return partition ? { stream, partition } : null
  }
}
