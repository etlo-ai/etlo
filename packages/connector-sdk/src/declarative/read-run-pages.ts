import {
  DELETED_FIELD,
  redact,
  type ConnectorContext,
  type Partition,
  type ResponseShape,
} from '../connector.ts'
import { textMs } from '../timestamps.ts'
import { ExportCheckpoint, ExportJobRunner, type PreparedExport } from './export-job.ts'
import { inject, PageSequence, type PageRequest } from './page-sequence.ts'
import { PartitionCursor, type ReadBounds } from './partition-cursor.ts'
import { describePartition, partitionLabel } from './partitions.ts'
import { FilePageReader } from './read-run-files.ts'
import {
  logSkip,
  PageLimitError,
  skipAfterPages,
  SkipAfterPagesError,
  type PageMessage,
  type PageReadOptions,
  type PageSource,
  type PartitionReadOptions,
  type RecordsMessage,
  type SchemaMessage,
} from './read-run-helpers.ts'
import { ScriptedPageReader } from './read-run-script.ts'
import type { ReadTransport } from './read-run-transport.ts'
import { RecordMapper } from './record-mapper.ts'
import type { BuiltRequest, ExportResult, RecordsPage, RecordWindow } from './request-builder.ts'
import type { RunTables } from './run-tables.ts'
import { requireShape } from './site-change.ts'
import type { StreamSpec } from './spec.ts'

type FirstRequest = BuiltRequest & { laterParams: Record<string, string | null> }

const MAX_PAGES = 10_000

const NEXT_LINK: StreamSpec['pagination'] = { type: 'next_url', path: 'next' }

function applyBounds(
  req: PageRequest,
  incremental: StreamSpec['incremental'],
  bounds: ReadBounds | undefined,
) {
  if (!incremental || !bounds) return
  if (incremental.param !== undefined && bounds.startMs !== undefined) {
    inject(req, incremental.in, incremental.param, formatTime(bounds.startMs, incremental))
  }
  if (incremental.endParam !== undefined && bounds.endMs !== undefined) {
    inject(req, incremental.in, incremental.endParam, formatTime(bounds.endMs, incremental))
  }
}

function messagesForPage(
  items: unknown[],
  mapped: Record<string, unknown>[],
  cursor: PartitionCursor | undefined,
  collect: ((records: unknown[]) => void) | undefined,
): { messages: PageMessage[]; stop: boolean } {
  const verdict = cursor?.page(mapped)
  collect?.(verdict ? keptItems(items, mapped, verdict.keep) : items)
  if (!verdict) return { messages: [{ type: 'records', records: mapped }], stop: false }
  const messages: PageMessage[] = []
  const { checkpoint, takesBack } = verdict
  if (takesBack && checkpoint !== undefined) {
    messages.push({ type: 'cursor', saved: checkpoint, takesBack: true })
  }
  messages.push({ type: 'records', records: verdict.keep })
  if (!takesBack && checkpoint !== undefined) messages.push({ type: 'cursor', saved: checkpoint })
  return { messages, stop: verdict.stop }
}

function recordWindow(bounds: ReadBounds, startedMs: number): RecordWindow {
  const end = new Date(bounds.endMs ?? startedMs).toISOString()
  if (bounds.startMs === undefined) return { end }
  return { start: new Date(bounds.startMs).toISOString(), end }
}

function formatTime(ms: number, { format, in: target }: NonNullable<StreamSpec['incremental']>) {
  const number = (value: number) => (target === 'body' ? value : String(value))
  switch (format) {
    case 'unix':
      return number(Math.floor(ms / 1000))
    case 'unix_ms':
      return number(ms)
    case 'date':
      return new Date(ms).toISOString().slice(0, 10)
    case 'iso':
      return new Date(ms).toISOString()
  }
}

function keptItems(items: unknown[], records: Record<string, unknown>[], keep: Record<string, unknown>[]) {
  const kept = new Set(keep)
  return items.filter((_, index) => {
    const record = records[index]
    return record !== undefined && kept.has(record)
  })
}

async function* emptyPages(): PageSource {}

export class PageReader {
  private readonly records: RecordMapper
  private readonly exportJob: ExportJobRunner
  private readonly files: FilePageReader
  private readonly scriptRunner: ScriptedPageReader

  constructor(
    private readonly tables: RunTables,
    private readonly ctx: ConnectorContext,
    private readonly transport: ReadTransport,
  ) {
    this.records = new RecordMapper(tables, ctx, (stream, label, built, method) =>
      transport.fetchBatch(stream, label, built, method),
    )
    this.exportJob = new ExportJobRunner(tables, ctx, transport)
    this.files = new FilePageReader(tables, ctx, transport, this.exportJob)
    this.scriptRunner = new ScriptedPageReader(tables, ctx, transport, this.records)
  }

  async *readPages(
    stream: StreamSpec,
    partition: Partition,
    options: PageReadOptions,
  ): AsyncGenerator<PageMessage> {
    const checkpoint = options.exportCheckpoint ?? new ExportCheckpoint()
    const prepared = yield* this.prepareExport(stream, partition, options.read, checkpoint)
    const window = prepared && prepared !== 'empty' ? prepared.pollScope.window : options.read?.window
    const source =
      prepared === 'empty'
        ? emptyPages()
        : await this.pageSource(stream, partition, options, window, prepared)
    this.tracePosition(stream, partition, options.read?.bounds)
    yield* this.streamPages(stream, partition, source, options, checkpoint, window)
    const final = checkpoint.finishRead(options.read?.cursor.endRead())
    if (final !== undefined) yield final
  }

  async *readPartition(
    stream: StreamSpec,
    partition: Partition,
    options: PartitionReadOptions,
  ): AsyncGenerator<PageMessage> {
    const { saved, ...pageOptions } = options
    const exportCheckpoint = new ExportCheckpoint(saved)
    const incremental = stream.incremental
    if (!incremental) {
      yield* this.readPages(stream, partition, { ...pageOptions, exportCheckpoint })
      return
    }
    const startMs = await this.startForCursor(stream, partition)
    const nowMs = Date.now()
    const anchorWindow = exportCheckpoint.anchorWindow(stream.export, partition, nowMs)
    const cursor = new PartitionCursor({
      label: partitionLabel(stream, partition),
      incremental,
      primaryKey: stream.primaryKey,
      partition,
      saved: exportCheckpoint.cursorState,
      ...(anchorWindow !== undefined ? { anchorWindow } : {}),
      nowMs,
      startMs,
      log: (message) => this.ctx.log(message),
      secrets: this.ctx.secrets,
    })
    try {
      for (const bounds of cursor.reads()) {
        const window = recordWindow(bounds, nowMs)
        const read = { since: cursor.since, cursor, bounds, window, nowMs }
        yield* this.readPages(stream, partition, { ...pageOptions, read, exportCheckpoint })
      }
    } finally {
      if (options.stats) options.stats.windows += cursor.windows
    }
  }

  async *readTombstones(
    stream: StreamSpec,
    partition: Partition,
    options: Pick<PageReadOptions, 'tombstoneParams' | 'stopAfterPages' | 'stats' | 'drift'>,
  ): AsyncGenerator<RecordsMessage | SchemaMessage> {
    if (stream.export !== undefined) return
    const pages = this.readPages(stream, partition, { ...options, lookups: 'none' })
    try {
      for await (const message of pages) {
        if (message.type === 'schema') {
          yield message
          continue
        }
        if (message.type !== 'records') continue
        const records = message.records.map((record) => ({ ...record, [DELETED_FIELD]: true }))
        if (options.stats) options.stats.tombstones += records.length
        yield { type: 'records', records }
      }
    } catch (error) {
      const skip = error instanceof SkipAfterPagesError ? error.skip : error
      if (!logSkip(this.ctx, `${partitionLabel(stream, partition)}: tombstones`, skip)) throw error
    }
  }

  private async *prepareExport(
    stream: StreamSpec,
    partition: Partition,
    read: PageReadOptions['read'],
    checkpoint: ExportCheckpoint,
  ): AsyncGenerator<PageMessage, PreparedExport | 'empty' | undefined> {
    const exp = stream.export
    if (!exp) return undefined
    const label = partitionLabel(stream, partition)
    return yield* this.exportJob.prepare(stream, exp, partition, label, checkpoint, {
      bounds: read?.bounds,
      window: read?.window,
      nowMs: read?.nowMs ?? Date.now(),
      cursor: read?.since,
    })
  }

  private async *streamPages(
    stream: StreamSpec,
    partition: Partition,
    source: PageSource,
    options: PageReadOptions,
    checkpoint: ExportCheckpoint,
    window: RecordWindow | undefined,
  ): AsyncGenerator<PageMessage> {
    const cursor = options.read?.cursor
    const mapping = {
      window,
      lookups: this.records.lookupsFor(stream, options.lookups),
      drift: options.drift,
      stats: options.stats,
    }
    let pagesRead = 0
    for await (const raw of source) {
      const { items, records: mapped, schema } = await this.records.mapped(stream, raw, partition, mapping)
      if (schema !== null) yield { type: 'schema', ...schema }
      const step = messagesForPage(items, mapped, cursor, options.collect)
      for (const message of step.messages) {
        yield message.type === 'cursor' ? checkpoint.wrapCursor(message) : message
      }
      pagesRead++
      if (step.stop || pagesRead === options.stopAfterPages) break
    }
  }

  private async requestedPage(
    stream: StreamSpec,
    label: string,
    built: BuiltRequest,
    pagesRead: number,
    at: Omit<RecordsPage, 'response'>,
    shape?: ResponseShape,
  ) {
    let response: Awaited<ReturnType<ReadTransport['fetchPage']>>
    try {
      response = await this.transport.fetchPage(stream, label, built)
    } catch (error) {
      throw skipAfterPages(error, label, pagesRead)
    }
    const reads = Object.values(this.tables.fieldPaths.get(stream.name) ?? {}).flat()
    requireShape(stream, response.json, shape, reads)
    const raw = await this.records.raw(stream, label, { ...at, response })
    return { response, raw }
  }

  private async firstRequest(
    stream: StreamSpec,
    partition: Partition,
    options: PageReadOptions,
    exported?: ExportResult,
  ): Promise<FirstRequest> {
    const { requests, templates } = this.tables
    const scope = this.tables.scopeOf(stream.name, { exported })
    const built = await requests.build(this.ctx, stream, partition, scope)
    const req = built.request
    applyBounds(req, stream.incremental, options.read?.bounds)
    const at = `streams.${stream.name}.tombstones.params`
    const extra = await templates.params(options.tombstoneParams ?? {}, at, this.ctx, partition, scope)
    for (const [key, value] of Object.entries(extra.first)) req.url.searchParams.set(key, value)
    return { ...built, laterParams: { ...built.laterParams, ...extra.later } }
  }

  private async pageSource(
    stream: StreamSpec,
    partition: Partition,
    options: PageReadOptions,
    window: RecordWindow | undefined,
    prepared?: PreparedExport,
  ): Promise<PageSource> {
    const label = partitionLabel(stream, partition)
    if (stream.script !== undefined) {
      return this.scriptRunner.read(stream, stream.script, partition, label, options)
    }
    const exported = prepared?.result
    const buildFirst = () => this.firstRequest(stream, partition, options, exported)
    if (stream.file) {
      return this.files.read(stream, stream.file, partition, label, { prepared, buildFirst })
    }
    const first = await buildFirst()
    return this.requestedPages(stream, partition, label, first, options, window, exported)
  }

  private async *requestedPages(
    stream: StreamSpec,
    partition: Partition,
    label: string,
    first: FirstRequest,
    options: PageReadOptions,
    window: RecordWindow | undefined,
    exported?: ExportResult,
  ): PageSource {
    const { ctx } = this
    const { requests } = this.tables
    const pages = new PageSequence({
      label,
      pagination: stream.page?.next === undefined ? stream.pagination : NEXT_LINK,
      keyset: stream.keyset,
      request: first.request,
      laterParams: first.laterParams,
      expressions: {
        input: this.tables.templates.input(ctx, partition, this.tables.scopeOf(stream.name, { exported })),
        at: `streams.${stream.name}`,
      },
    })
    const at = { partition, window }
    let next: PageRequest | null = pages.first
    const maxPages = stream.maxPages ?? MAX_PAGES
    try {
      for (let page = 0; next; page++) {
        ctx.signal.throwIfAborted()
        if (page >= maxPages) {
          throw new PageLimitError(
            `${label}: still more pages after ${maxPages.toLocaleString()}. ` +
              "Pagination may be looping (check the pagination settings), or raise the stream's maxPages.",
          )
        }
        await this.transport.preparePage(stream, next)
        const built =
          page === 0
            ? { request: next, headers: first.headers }
            : await requests.later(ctx, next, first.headers)
        const { response, raw } = stream.page
          ? await this.transport.extractedPage(stream, label, next, stream.page)
          : await this.requestedPage(stream, label, built, page, at, options.shape)
        const step = pages.page(response, raw)
        yield step.items
        next = await step.next()
      }
    } finally {
      if (options.stats) options.stats.restarts += pages.restarts
    }
  }

  private tracePosition(stream: StreamSpec, partition: Partition, bounds?: ReadBounds) {
    const { ctx } = this
    if (!ctx.trace) return
    const from = bounds?.startMs === undefined ? undefined : new Date(bounds.startMs).toISOString()
    const to = bounds?.endMs === undefined ? undefined : new Date(bounds.endMs).toISOString()
    ctx.trace({ type: 'position', stream: stream.name, partition, from, to })
  }

  private async incrementalStart(stream: StreamSpec, partition: Partition) {
    const start = stream.incremental?.start
    if (start === undefined) return undefined
    const field = `streams.${stream.name}.incremental.start`
    const where = Object.keys(partition).length > 0 ? `${field} (${describePartition(partition)})` : field
    const value = await this.tables.templates.value(
      start,
      where,
      this.ctx,
      partition,
      this.tables.scopeOf(stream.name),
    )
    const ms = typeof value === 'number' ? value : textMs(String(value))
    if (ms === undefined || !Number.isFinite(ms)) {
      const message = `${where}: "${String(value)}" isn't a date-time; enter one like 2026-01-02T00:00:00Z`
      throw new Error(redact(message, this.ctx.secrets))
    }
    return ms
  }

  private async startForCursor(stream: StreamSpec, partition: Partition) {
    const start = await this.incrementalStart(stream, partition).then(
      (ms) => ({ ms }),
      (error: unknown) => ({ error }),
    )
    return () => {
      if ('error' in start) throw start.error
      return start.ms
    }
  }
}
