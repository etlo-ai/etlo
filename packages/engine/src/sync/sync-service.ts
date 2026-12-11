import { errorMessage, type LandedNames } from '@etlo/connector-sdk'
import { type MetaDatabase, SCHEDULER } from '../db/meta/index.ts'
import type { Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { systemClock, type Clock } from '../shared/clock.ts'
import type { FailpointHook } from '../shared/failpoints.ts'
import type { Logger } from '../shared/log.ts'
import type { EngineEvent, SourceDef } from '../shared/types.ts'
import type { Workspace } from '../workspace/workspace.ts'
import type { StateStore } from './destination.ts'
import { DEFAULT_RUN_LIMITS, stallNote, type RunLimits } from './limits.ts'
import { resyncWhileSyncing, streamsToResync, type ResyncOf } from './resync.ts'
import { RunInProgress, type StopReason } from './run-in-progress.ts'
import type { Runner } from './runner.ts'
import { nextSyncDue, SCHEDULER_TICK_MS } from './schedule.ts'
import { sourceStreams } from './stream-health.ts'
import { NO_BROWSER_VIEW, STOPPED_WHILE_QUEUED, type SyncLine } from './sync-line.ts'
import {
  connectorRefusal,
  readSourceOverviews,
  tableOf,
  toFinishedRun,
  type ConnectorFacts,
  type FinishedRun,
  type SourceOverview,
  type SourceTable,
  type SyncOutcome,
  type SyncProgress,
} from './sync-overview.ts'
import {
  executeStartedRun,
  notStarted,
  ProgressThrottler,
  recordOutcome,
  resumeSchedule,
  STARTING,
  type RunningSync,
  type SyncRunDeps,
} from './sync-run.ts'
import type { SyncTrace } from './trace.ts'

export type { ConnectorFacts, FinishedRun, SourceOverview, SourceTable, SyncOutcome, SyncProgress }

const SHUTTING_DOWN =
  'The engine is shutting down, so the sync did not start. Start it again once the engine is back.'

export interface SyncCatchUp {
  isPending(sourceId: string): boolean
  waitFor(sourceId: string): Promise<void>
}

export interface SyncServiceOptions {
  workspace: Workspace
  runner: Runner
  meta: MetaDatabase
  revisions: Revisions
  warehouse: Warehouse
  state?: StateStore
  limits?: Partial<RunLimits>
  clock?: Clock
  failpoints?: FailpointHook
  line: SyncLine
  emit: (event: EngineEvent) => void
  log: Logger
  refresh: (changedTables?: readonly string[]) => Promise<void>
  connectorOf: (source: SourceDef) => Promise<ConnectorFacts>
  browserHostConnected: () => boolean
  mask: (texts: string[]) => Promise<string[]>
  catchUp?: SyncCatchUp
  onIdleCheck?: () => void
}

export class SyncRefused extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'SyncRefused'
  }
}

export class SyncService {
  private readonly running = new Map<string, RunningSync>()
  private readonly throttler: ProgressThrottler
  private readonly runDeps: SyncRunDeps
  private scheduler: ReturnType<typeof setInterval> | undefined
  private readonly ticks = new Set<Promise<string[]>>()
  private closing = false
  private readonly holdsOf = new Map<string, number>()
  private readonly firstAskedWhileHeld = new Map<string, string>()
  private readonly limits: RunLimits
  private readonly clock: Clock
  private readonly workspace: Workspace
  private readonly meta: MetaDatabase
  private readonly warehouse: Warehouse
  private readonly state: StateStore | undefined
  private readonly log: Logger
  private readonly connectorOf: (source: SourceDef) => Promise<ConnectorFacts>
  private readonly browserHostConnected: () => boolean
  private readonly line: SyncLine
  private readonly catchUp: SyncCatchUp | undefined
  private readonly onIdleCheck: (() => void) | undefined
  private readonly browserView = Symbol('the browser view of this workspace')

  constructor(options: SyncServiceOptions) {
    this.workspace = options.workspace
    this.meta = options.meta
    this.warehouse = options.warehouse
    this.state = options.state
    this.log = options.log
    this.connectorOf = options.connectorOf
    this.browserHostConnected = options.browserHostConnected
    this.limits = { ...DEFAULT_RUN_LIMITS, ...options.limits }
    this.clock = options.clock ?? systemClock
    this.line = options.line
    this.catchUp = options.catchUp
    this.onIdleCheck = options.onIdleCheck
    this.throttler = new ProgressThrottler(options.emit, this.limits.progressEveryMs)
    this.runDeps = {
      runner: options.runner,
      meta: options.meta,
      revisions: options.revisions,
      warehouse: options.warehouse,
      limits: this.limits,
      clock: this.clock,
      failpoints: options.failpoints,
      log: options.log,
      throttler: this.throttler,
      refresh: options.refresh,
      mask: options.mask,
      abortSync: (sourceId, reason) => this.abortSync(sourceId, reason),
      finishRun: (sourceId) => {
        this.running.delete(sourceId)
      },
    }
  }

  get maxSyncs() {
    return this.line.maxSyncs
  }

  sync(sourceId: string, startedBy: string): Promise<SyncOutcome> {
    const existing = this.running.get(sourceId)
    if (existing) return existing.done
    if (this.closing) return Promise.resolve(notStarted())
    if (this.holdsOf.has(sourceId)) {
      this.askedWhileHeld(sourceId, startedBy)
      return Promise.resolve({ ...notStarted(), status: 'stopped' })
    }
    const progress: RunningSync['progress'] = {
      startedAt: this.clock().toISOString(),
      stream: null,
      partition: null,
      streamsDone: 0,
      streamsTotal: 0,
      records: 0,
      pages: 0,
      message: STARTING,
      stopping: false,
      queued: false,
    }
    const run = {
      startedBy,
      place: this.line.takePlace(),
      progress,
      inProgress: new RunInProgress(this.limits),
      stopAsked: Promise.withResolvers<void>(),
    } as RunningSync
    run.done = this.runSync(sourceId, startedBy, run).finally(() => this.running.delete(sourceId))
    this.running.set(sourceId, run)
    return run.done
  }

  async startSync(sourceId: string, startedBy: string): Promise<{ started: boolean }> {
    await this.startableSource(sourceId)
    resumeSchedule(this.runDeps, sourceId)
    if (this.running.has(sourceId)) return { started: false }
    this.syncUnawaited(sourceId, startedBy)
    return { started: true }
  }

  async resync(sourceId: string, of: ResyncOf, startedBy: string): Promise<{ streams: string[] }> {
    const source = await this.startableSource(sourceId)
    if (this.running.has(sourceId)) throw new SyncRefused(resyncWhileSyncing(source))
    this.holdsOf.set(sourceId, (this.holdsOf.get(sourceId) ?? 0) + 1)
    try {
      const records = this.meta.streamRecords.of(source.id)
      const [lastRun] = this.meta.syncRuns.finishedRuns(source.id, 1)
      const reached = [...records, ...(lastRun?.streams ?? [])].map(({ stream }) => stream)
      const streams = streamsToResync(source, [...new Set(reached)], of)
      if (!this.state) {
        throw new Error(
          `${source.name} keeps no cursors here, so there is nothing to read again. Sync it instead.`,
        )
      }
      await this.catchUp?.waitFor(sourceId)
      await this.state.resync(sourceId, streams)
      resumeSchedule(this.runDeps, sourceId)
      this.firstAskedWhileHeld.set(sourceId, startedBy)
      return { streams }
    } finally {
      this.releaseHold(sourceId)
    }
  }

  private async startableSource(sourceId: string) {
    if (this.closing) throw new Error(SHUTTING_DOWN)
    const source = await this.workspace.source(sourceId)
    if (!source) throw new Error(`Unknown source "${sourceId}"`)
    const refused = connectorRefusal(await this.connectorOf(source), this.browserHostConnected())
    if (refused) throw new SyncRefused(refused)
    return source
  }

  syncUnawaited(sourceId: string, startedBy: string) {
    this.sync(sourceId, startedBy).catch((error: unknown) =>
      this.log.scoped(sourceId).error(`sync: ${errorMessage(error)}`),
    )
  }

  stopSync(sourceId: string): Promise<SyncOutcome | null> {
    return this.abortSync(sourceId, 'stopped')
  }

  async whileStopped<Done>(sourceId: string, work: () => Promise<Done>) {
    this.holdsOf.set(sourceId, (this.holdsOf.get(sourceId) ?? 0) + 1)
    const stopping = this.running.get(sourceId)
    if (stopping && !stopping.stopReason) this.askedWhileHeld(sourceId, stopping.startedBy)
    try {
      await this.stopSync(sourceId)
      return await work()
    } finally {
      this.releaseHold(sourceId)
    }
  }

  private releaseHold(sourceId: string) {
    const left = (this.holdsOf.get(sourceId) ?? 1) - 1
    if (left === 0) this.release(sourceId)
    else this.holdsOf.set(sourceId, left)
  }

  private askedWhileHeld(sourceId: string, startedBy: string) {
    if (!this.firstAskedWhileHeld.has(sourceId)) this.firstAskedWhileHeld.set(sourceId, startedBy)
  }

  private release(sourceId: string) {
    this.holdsOf.delete(sourceId)
    const startedBy = this.firstAskedWhileHeld.get(sourceId)
    this.firstAskedWhileHeld.delete(sourceId)
    if (startedBy === undefined) return
    this.sync(sourceId, startedBy).catch((error: Error) =>
      this.log.scoped(sourceId).error(`sync: ${error.message}`),
    )
  }

  private async abortSync(sourceId: string, reason: StopReason) {
    const run = this.running.get(sourceId)
    if (!run) return null
    if (!run.stopReason) {
      run.stopReason = reason
      if (reason !== 'interrupted') {
        const message = reason === 'stalled' ? `Stalled: ${stallNote(this.limits)}, stopping…` : 'Stopping…'
        Object.assign(run.progress, { stopping: true, message })
        this.throttler.emit({ type: 'sync', sourceId, status: 'running', message })
      }
      run.handle?.stop()
      run.stopAsked.resolve()
    }
    return run.done
  }

  isSyncing(sourceId: string) {
    return this.running.has(sourceId)
  }

  get hasRunningSyncs() {
    return this.running.size > 0
  }

  runningDone(sourceId: string): Promise<SyncOutcome> | null {
    return this.running.get(sourceId)?.done ?? null
  }

  syncProgress(sourceId: string): SyncProgress | null {
    const run = this.running.get(sourceId)
    if (!run) return null
    return { ...run.progress, notes: run.inProgress.notes() }
  }

  async forget(sourceId: string) {
    await this.stopSync(sourceId)
    await this.catchUp?.waitFor(sourceId)
    this.meta.syncRuns.deleteRuns(sourceId)
    this.meta.sourceRuntime.delete(sourceId)
    await this.warehouse.dropSchema(sourceId)
    await this.state?.forget(sourceId)
    const tables = await this.tablesOf(sourceId)
    for (const table of tables) this.meta.tables.forgetTable(table.name)
    this.onIdleCheck?.()
  }

  async lastFinishedRun(sourceId: string) {
    const [run] = this.meta.syncRuns.finishedRuns(sourceId, 1)
    if (!run) return null
    return toFinishedRun(run, this.limits)
  }

  async lastRunFailedIn(sourceId: string, stream: string) {
    const run = this.meta.syncRuns.lastRunFailedIn(sourceId, stream)
    return run ? toFinishedRun(run, this.limits) : null
  }

  async streamsOf(source: SourceDef) {
    const records = this.meta.streamRecords.of(source.id)
    const [run] = this.meta.syncRuns.finishedRuns(source.id, 1)
    const connector = await this.connectorOf(source)
    return sourceStreams(source, records, run?.streams ?? [], { editable: connector.editable })
  }

  async finishedRuns(sourceId: string, limit: number) {
    const runs = this.meta.syncRuns.finishedRuns(sourceId, limit)
    return runs.map((run) => toFinishedRun(run, this.limits))
  }

  async finishedRun(sourceId: string, runId: string) {
    const run = this.meta.syncRuns.syncRun(sourceId, runId)
    if (!run || run.status === 'running') return null
    return toFinishedRun(run, this.limits)
  }

  async trace(sourceId: string, runId?: string): Promise<SyncTrace | null> {
    const trace = this.meta.syncRuns.trace(sourceId, runId) as SyncTrace | undefined
    return trace ?? null
  }

  async landedNames(sourceId: string): Promise<LandedNames[]> {
    return (await this.state?.landedNames(sourceId)) ?? []
  }

  async tablesOf(sourceId: string) {
    const tables = this.meta.tables.tables()
    return tables.filter((table) => tableOf(sourceId, table.name))
  }

  private async waitForSourceCatchUp(sourceId: string, run: RunningSync) {
    if (!this.catchUp?.isPending(sourceId)) return false
    await Promise.race([this.catchUp.waitFor(sourceId), run.stopAsked.promise])
    return this.shouldStopBeforeStart(run)
  }

  private stoppedDuringCatchUp(sourceId: string, run: RunningSync): SyncOutcome {
    const status = run.stopReason ?? 'stopped'
    this.running.delete(sourceId)
    if (status !== 'interrupted') this.throttler.emit({ type: 'sync', sourceId, status })
    return { ...notStarted(), status }
  }

  private async runSync(sourceId: string, startedBy: string, run: RunningSync): Promise<SyncOutcome> {
    if (await this.waitForSourceCatchUp(sourceId, run)) return this.stoppedDuringCatchUp(sourceId, run)
    const source = await this.workspace.source(sourceId)
    if (!source) throw new Error(`Unknown source "${sourceId}"`)
    const connector = await this.connectorOf(source)
    const refused = connectorRefusal(connector, this.browserHostConnected())
    if (refused) return { ...notStarted(), status: 'refused', error: refused }
    const runId = crypto.randomUUID()
    this.meta.syncRuns.startRun(runId, sourceId, startedBy)
    if (!run.stopReason) this.throttler.emit({ type: 'sync', sourceId, status: 'running', message: STARTING })

    const endTurn = await this.line.turn({
      place: run.place,
      browserView: connector.readsWebsite ? this.browserView : NO_BROWSER_VIEW,
      stopAsked: run.stopAsked.promise,
      queued: (startsWhen) => this.queue(run, source, startsWhen),
    })
    const stoppedBeforeItStarted = () =>
      recordOutcome(this.runDeps, source, runId, run.inProgress.ended({ kind: 'stopped' }, run.stopReason))
    if (endTurn === STOPPED_WHILE_QUEUED) return stoppedBeforeItStarted()
    try {
      if (this.shouldStopBeforeStart(run)) return await stoppedBeforeItStarted()
      if (run.progress.queued) this.unqueue(run, source)
      return await executeStartedRun(this.runDeps, source, runId, run, startedBy)
    } finally {
      endTurn()
    }
  }

  private shouldStopBeforeStart(run: RunningSync) {
    if (this.closing) run.stopReason ??= 'interrupted'
    return run.stopReason !== undefined
  }

  private unqueue(run: RunningSync, source: SourceDef) {
    run.progress.queued = false
    if (run.stopReason) return
    run.progress.message = STARTING
    this.throttler.emitProgress(source.id, { message: STARTING, stream: null, partition: null })
  }

  private queue(run: RunningSync, source: SourceDef, message: string) {
    run.progress.queued = true
    if (run.stopReason) return
    run.progress.message = message
    this.throttler.emitProgress(source.id, { message, stream: null, partition: null, queued: true })
  }

  async statuses(): Promise<SourceOverview[]> {
    return this.overviewsFor(await this.workspace.sources())
  }

  async statusesFor(sourceIds: readonly string[]): Promise<SourceOverview[]> {
    if (sourceIds.length === 0) return []
    const wanted = new Set(sourceIds)
    const sources = (await this.workspace.sources()).filter((source) => wanted.has(source.id))
    return this.overviewsFor(sources)
  }

  private overviewsFor(sources: SourceDef[]): Promise<SourceOverview[]> {
    if (sources.length === 0) return Promise.resolve([])
    return readSourceOverviews({
      sources,
      meta: this.meta,
      limits: this.limits,
      clock: this.clock,
      connectorOf: this.connectorOf,
      browserHostConnected: this.browserHostConnected,
      isSyncing: (sourceId) => this.isSyncing(sourceId),
      syncProgress: (sourceId) => this.syncProgress(sourceId),
    })
  }

  startScheduler(intervalMs = SCHEDULER_TICK_MS) {
    const tick = () =>
      void this.scheduleTick().catch((error) => this.log.error(`scheduler: ${(error as Error).message}`))
    tick()
    this.scheduler = setInterval(tick, intervalMs)
  }

  async scheduleTick() {
    if (this.closing) return []
    const tick = this.startDueSources()
    this.ticks.add(tick)
    try {
      const started = await tick
      if (!this.closing && started.length === 0 && !this.hasRunningSyncs) this.onIdleCheck?.()
      return started
    } finally {
      this.ticks.delete(tick)
    }
  }

  private async startDueSources() {
    const sources = await this.workspace.sources()
    const idle = sources.filter(
      (source) =>
        source.schedule !== undefined && !this.running.has(source.id) && !this.catchUp?.isPending(source.id),
    )
    if (idle.length === 0) return []
    const startedBySource = this.meta.syncRuns.latestRunStartedAt()
    const runtime = this.meta.sourceRuntime.all()
    if (this.closing) return []
    const paused = new Set(runtime.filter((r) => r.schedulePaused).map((r) => r.sourceId))
    const nowMs = this.clock().getTime()
    const due = idle.flatMap((source) => {
      const at = nextSyncDue({
        schedule: source.schedule,
        lastStartedAt: startedBySource.get(source.id),
        paused: paused.has(source.id),
      })
      return at === undefined || nowMs < at ? [] : [{ source, at }]
    })
    due.sort((a, b) => a.at - b.at)
    const started: string[] = []
    for (const { source } of due) {
      const startedByHandDuringTheReads = this.running.has(source.id)
      if (startedByHandDuringTheReads || this.holdsOf.has(source.id) || this.catchUp?.isPending(source.id)) {
        continue
      }
      this.syncUnawaited(source.id, SCHEDULER)
      started.push(source.id)
    }
    return started
  }

  async close() {
    this.closing = true
    clearInterval(this.scheduler)
    await Promise.allSettled(this.ticks)
    await Promise.allSettled([...this.running.keys()].map((id) => this.abortSync(id, 'interrupted')))
  }
}
