import {
  errorMessage,
  isRepairNeeded,
  isSignInNeeded,
  parentFailureOf,
  redact,
  secretNamed,
  type CallContext,
  type ChangeNote,
  type Connector,
  type ParentFailure,
  type ReplicationApproval,
  type StreamExpectations,
  type StreamSchema,
  type TraceEvent,
} from '@etlo/connector-sdk'
import type { ConnectorSession } from '../connector-process/launcher.ts'
import type { Logger } from '../shared/log.ts'
import type { FailureKind, SourceDef, StreamStats, StreamOutcome } from '../shared/types.ts'
import type { Destination } from './destination.ts'
import { planStreams, type PlannedStream } from './plan.ts'
import type { Runner, RunEnding, RunEvents, RunHandle, RunProgress, StreamEnded, SyncJob } from './runner.ts'
import { SourceSync, type TableRead } from './source-sync.ts'
import { StreamSync, type StreamProgress } from './stream-sync.ts'
import { TraceRecorder } from './trace.ts'

type PartitionEvent = Extract<TraceEvent, { type: 'partition' }>

interface LocalRunnerOptions {
  destination: Destination
  open(source: SourceDef, signal: AbortSignal): Promise<OpenedRun>
  log: Logger
}

interface OpenedRun {
  connector: Pick<Connector, 'id' | 'version'>
  session: ConnectorSession
  ctx: CallContext
  changeNotes: ChangeNote[]
  expected?: Map<string, StreamExpectations>
  readsSource: boolean
  hasStreamTemplates?: boolean
  approval: ReplicationApproval
}

function failureKind(error: unknown): FailureKind | undefined {
  if (!(error instanceof Error)) return undefined
  if (isSignInNeeded(error)) return 'sign_in'
  if (isRepairNeeded(error)) return 'repair'
  return undefined
}

interface Unsynced {
  status: Extract<StreamOutcome, 'failed' | 'skipped'>
  error: string
  failure?: FailureKind
  parentFailure?: ParentFailure
}

type StreamRead = { status: 'succeeded'; warnings: string[] } | Unsynced

type EndedStream = StreamRead | { status: 'stopped' }

function unsyncedBy(error: unknown, secrets: Record<string, string>): Unsynced {
  const message = redact(errorMessage(error), secrets)
  const skip = parentFailureOf(error)
  if (skip) {
    const parentFailure = { parent: skip.parent, error: redact(skip.error, secrets) }
    return { status: 'skipped', error: message, parentFailure }
  }
  const failure = failureKind(error)
  return { status: 'failed', error: message, ...(failure ? { failure } : {}) }
}

async function endStream(
  stream: StreamSync,
  signal: AbortSignal,
  secrets: Record<string, string>,
): Promise<StreamRead> {
  try {
    return { status: 'succeeded', warnings: await stream.sync() }
  } catch (error) {
    if (signal.aborted) throw error
    return unsyncedBy(error, secrets)
  }
}

function tableRead(read: TableRead, secrets: Record<string, string>): StreamRead {
  return read.status === 'succeeded' ? read : unsyncedBy(read.error, secrets)
}

async function endSource(
  sync: SourceSync,
  planned: PlannedStream[],
  signal: AbortSignal,
  secrets: Record<string, string>,
): Promise<Map<string, StreamRead>> {
  try {
    const reads = await sync.sync()
    return new Map([...reads].map(([stream, read]) => [stream, tableRead(read, secrets)]))
  } catch (error) {
    if (signal.aborted) throw error
    const unsynced = unsyncedBy(error, secrets)
    return new Map(planned.map(({ stream }) => [stream.name, unsynced]))
  }
}

interface ReadTable {
  readonly progress: StreamProgress
  stats(): Pick<StreamStats, 'stream' | 'records' | 'pages' | 'seconds'>
}

function outcomeStats(ending: EndedStream): Pick<StreamStats, 'status' | 'error' | 'failure' | 'parent'> {
  if (ending.status === 'stopped' || ending.status === 'succeeded') return { status: ending.status }
  const { parentFailure, ...unsynced } = ending
  return { ...unsynced, ...(parentFailure ? { parent: parentFailure.parent } : {}) }
}

function streamEndedEvent(stream: ReadTable, ending: EndedStream): StreamEnded {
  const stats: StreamStats = { ...stream.stats(), ...outcomeStats(ending) }
  const event: StreamEnded = { stats, errorRows: stream.progress.errorRows }
  if (ending.status === 'succeeded') event.warnings = ending.warnings
  else if (ending.status !== 'stopped' && ending.parentFailure) event.parentError = ending.parentFailure.error
  return event
}

class RunStopped extends Error {
  override name = 'AbortError'
  constructor() {
    super('Sync stopped')
  }
}

interface StreamReading {
  session: ConnectorSession
  stalled?: string
  closed?: Promise<void>
}

const unopened = (stream: string): ReadTable => ({
  progress: { records: 0, pages: 0, errorRows: 0, commits: 0 },
  stats: () => ({ stream, records: 0, pages: 0, seconds: 0 }),
})

function peakOf(sessions: ConnectorSession[]) {
  const peaks = sessions.map((session) => session.peakMemory()).filter((peak) => peak !== null)
  return peaks.length > 0 ? Math.max(...peaks) : undefined
}

export class LocalRunner implements Runner {
  constructor(private readonly options: LocalRunnerOptions) {}

  start(job: SyncJob, events: RunEvents): RunHandle {
    const run = new LocalRun(this.options, job, events)
    return {
      stop: () => run.stop(),
      failStream: (error) => run.failStream(error),
      done: run.run(),
    }
  }
}

class LocalRun {
  private readonly controller = new AbortController()
  private readonly progress: RunProgress = {
    stream: null,
    partition: null,
    streamsDone: 0,
    streamsTotal: 0,
    records: 0,
    pages: 0,
    commits: 0,
    message: 'Starting',
  }
  private readonly done: StreamProgress = { records: 0, pages: 0, errorRows: 0, commits: 0 }
  private planned: PlannedStream[] = []
  private readonly unsynced: ParentFailure[] = []
  private secrets: Record<string, string> = {}
  private session: OpenedRun | undefined
  private readsSource = false
  private failedBefore: ParentFailure[] = []
  private readonly sessions: ConnectorSession[] = []
  private readonly trace = new TraceRecorder()
  private reading: StreamReading | null = null

  constructor(
    private readonly options: LocalRunnerOptions,
    private readonly job: SyncJob,
    private readonly events: RunEvents,
  ) {}

  private get signal() {
    return this.controller.signal
  }

  stop() {
    if (!this.signal.aborted) this.controller.abort(new RunStopped())
  }

  failStream(error: string) {
    const reading = this.reading
    if (!reading || reading.stalled !== undefined) return
    reading.stalled = error
    reading.closed = reading.session.close(error)
  }

  async run(): Promise<RunEnding> {
    try {
      await this.plan()
      if (this.readsSource) await this.syncSource()
      else for (const entry of this.planned) await this.syncStream(entry)
      return this.ending({ kind: 'finished' })
    } catch (error) {
      return this.cutShort(error)
    } finally {
      await this.session?.session.close()
    }
  }

  private async plan() {
    const first = await this.openSession()
    this.events.opened({
      syncedWith: { connector: first.connector.id, version: first.connector.version },
      changeNotes: first.changeNotes,
    })
    this.readsSource = first.readsSource
    const { state } = this.options.destination
    const landed = await state.landedNames(this.job.source.id)
    const selected = Object.entries(this.job.source.streams ?? {})
      .filter(([, cfg]) => cfg.enabled !== false)
      .map(([name]) => name)
    const discovered = await first.session.discover(first.ctx, {
      landed,
      ...(selected.length > 0 ? { selected } : {}),
    })
    this.refuseSecretNames(discovered)
    await state.keepNames(this.job.source.id, discovered)
    this.planned = planStreams(this.job.source, discovered, this.job.heldOut, {
      allowAbsentStreams: first.hasStreamTemplates === true,
    })
    this.progress.streamsTotal = this.planned.length
    this.events.planned(this.planned.map(({ stream }) => stream.name))
  }

  private refuseSecretNames(discovered: StreamSchema[]) {
    const streamLeaks = secretNamed(
      discovered.map(({ name }) => name),
      this.secrets,
    )
    if (streamLeaks.length > 0) {
      throw new Error(
        `The connector names a stream with one of the source's secret values (${streamLeaks.join(', ')}), so the run reads nothing ` +
          "rather than show it. Take the value out of the source's settings where it names a table or a stream.",
      )
    }
    const columnNames = discovered.flatMap(({ columns, sourceNames }) => [
      ...Object.keys(columns),
      ...Object.values(sourceNames?.columnSources ?? {}),
    ])
    const columnLeaks = secretNamed(columnNames, this.secrets)
    if (columnLeaks.length > 0) {
      throw new Error(
        `The connector names a column with one of the source's secret values (${columnLeaks.join(', ')}), so the run reads nothing ` +
          'rather than store or show it.',
      )
    }
  }

  private async openSession() {
    const opened = await this.options.open(this.job.source, this.signal)
    this.sessions.push(opened.session)
    const ctx = this.runContext(opened.ctx)
    this.secrets = ctx.secrets
    this.session = { ...opened, ctx }
    return this.session
  }

  private async syncStream(entry: PlannedStream) {
    this.signal.throwIfAborted()
    const { unavailable } = entry.stream
    if (unavailable !== undefined) {
      this.streamStarting(entry)
      this.unavailableEnded(entry.stream.name, unavailable)
      return
    }
    const opened = this.session ?? (await this.openSession())
    this.streamStarting(entry)
    const stream = this.streamSync(entry, opened)
    const reading: StreamReading = { session: opened.session }
    this.reading = reading
    let ended: EndedStream = { status: 'stopped' }
    try {
      ended = await this.read(stream, reading)
    } finally {
      this.reading = null
      this.streamEnded(stream, ended)
    }
    if (ended.status !== 'succeeded') this.unsynced.push({ parent: entry.stream.name, error: ended.error })
    if (reading.closed || !opened.session.takesCalls()) await this.dropSession(opened, reading)
    this.streamDone()
  }

  private unavailableEnded(stream: string, reason: string) {
    const error = redact(reason, this.secrets)
    this.streamEnded(unopened(stream), { status: 'failed', error })
    this.unsynced.push({ parent: stream, error })
    this.streamDone()
  }

  private streamDone() {
    Object.assign(this.progress, {
      records: this.done.records,
      pages: this.done.pages,
      streamsDone: this.progress.streamsDone + 1,
    })
    this.report()
  }

  private async syncSource() {
    this.signal.throwIfAborted()
    const opened = this.session ?? (await this.openSession())
    this.progress.stream = null
    this.report()
    for (const { stream } of this.planned) this.events.streamStarted(stream.name)
    const available = this.planned.filter(({ stream }) => stream.unavailable === undefined)
    const sync = this.sourceSync(opened, available)
    const reading: StreamReading = { session: opened.session }
    this.reading = reading
    let ended = new Map<string, StreamRead>()
    try {
      ended = await this.readSource(sync, available, reading)
    } finally {
      this.reading = null
      for (const { stream } of this.planned) {
        const table = sync.table(stream.name)
        this.trace.streamStarted(stream.name)
        const unavailable: StreamRead | undefined =
          stream.unavailable === undefined
            ? undefined
            : { status: 'failed', error: redact(stream.unavailable, this.secrets) }
        const read = unavailable ?? ended.get(stream.name) ?? { status: 'stopped' }
        this.streamEnded(table ?? unopened(stream.name), read)
      }
    }
    Object.assign(this.progress, {
      records: this.done.records,
      pages: this.done.pages,
      streamsDone: this.planned.length,
    })
    this.report()
  }

  private sourceSync(opened: OpenedRun, available: PlannedStream[]) {
    const run = {
      destination: this.options.destination,
      source: this.job.source,
      connector: opened.session,
      ctx: opened.ctx,
      approval: opened.approval,
      log: this.options.log,
      tablesCommitted: (tables: string[]) => this.events.tablesCommitted(tables),
      commitLanded: (tables: string[]) => this.events.commitLanded(tables),
      progress: (read: StreamProgress, line?: string) => this.streamProgressed(read, line),
      warned: (message: string) => this.events.warned(message),
    }
    return new SourceSync(run, available)
  }

  private async readSource(sync: SourceSync, available: PlannedStream[], reading: StreamReading) {
    const ended = await endSource(sync, available, this.signal, this.secrets)
    if (reading.stalled === undefined) return ended
    const stalled: StreamRead = { status: 'failed', error: reading.stalled }
    return new Map([...ended].map(([stream, read]) => [stream, read.status === 'succeeded' ? read : stalled]))
  }

  private async dropSession(opened: OpenedRun, reading: StreamReading) {
    await (reading.closed ?? opened.session.close())
    this.session = undefined
    this.failedBefore = [...this.unsynced]
  }

  private streamStarting(entry: PlannedStream) {
    this.progress.stream = entry.stream.name
    this.progress.partition = null
    this.report()
    this.events.streamStarted(entry.stream.name)
    this.trace.streamStarted(entry.stream.name)
  }

  private streamSync(entry: PlannedStream, opened: OpenedRun) {
    const run = {
      destination: this.options.destination,
      source: this.job.source,
      connector: opened.session,
      ctx: opened.ctx,
      expected: opened.expected?.get(entry.stream.name),
      failedParents: this.failedBefore,
      log: this.options.log,
      tablesCommitted: (tables: string[]) => this.events.tablesCommitted(tables),
      commitLanded: (tables: string[]) => this.events.commitLanded(tables),
      progress: (read: StreamProgress, line?: string) => this.streamProgressed(read, line),
      nowMs: () => performance.now(),
    }
    return new StreamSync(run, entry)
  }

  private streamProgressed(read: StreamProgress, line: string | undefined) {
    this.trace.progress(read)
    if (this.signal.aborted) return
    if (line) this.progress.message = line
    this.progress.records = this.done.records + read.records
    this.progress.pages = this.done.pages + read.pages
    this.progress.commits = this.done.commits + read.commits
    this.report()
  }

  private async read(stream: StreamSync, reading: StreamReading): Promise<StreamRead> {
    const ended = await endStream(stream, this.signal, this.secrets)
    if (reading.stalled !== undefined && ended.status !== 'succeeded') {
      return { status: 'failed', error: reading.stalled }
    }
    return ended
  }

  private streamEnded(stream: ReadTable, ended: EndedStream) {
    const event = streamEndedEvent(stream, ended)
    this.events.streamEnded(event)
    this.trace.streamEnded(event.stats)
    const read = stream.progress
    this.done.records += read.records
    this.done.pages += read.pages
    this.done.errorRows += read.errorRows
    this.done.commits += read.commits
  }

  private cutShort(error: unknown): RunEnding {
    if (this.signal.aborted) return this.ending({ kind: 'stopped' })
    const failure = failureKind(error)
    return this.ending({
      kind: 'failed',
      error: redact(errorMessage(error), this.secrets),
      ...(failure ? { failure } : {}),
    })
  }

  private ending(how: RunEnding): RunEnding {
    const peak = peakOf(this.sessions)
    return { ...how, ...(peak === undefined ? {} : { peakMemoryBytes: peak }), trace: this.trace.finish() }
  }

  private report() {
    this.events.progress({ ...this.progress })
  }

  private runContext(opened: CallContext): CallContext {
    const traced = this.trace.attach(opened)
    return {
      ...traced,
      trace: (event) => {
        if (event.type === 'partition') this.partitionStarted(event)
        traced.trace?.(event)
      },
      waitingUntil: (untilMs) => this.events.waiting(untilMs),
      log: (message) => {
        opened.log(message)
        this.events.note(redact(message, opened.secrets))
      },
    }
  }

  private partitionStarted({ stream, number, total, kind }: PartitionEvent) {
    if (this.signal.aborted) return
    if (this.readsSource && this.planned.some((entry) => entry.stream.name === stream)) {
      this.progress.stream = stream
    }
    if (stream !== this.progress.stream) return
    this.progress.partition = { number, total, kind }
    this.report()
  }
}
