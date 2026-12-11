import { errorMessage } from '@etlo/connector-sdk'
import { type FinishedRunFields, type MetaDatabase, SCHEDULER, type SourceRuntime } from '../db/meta/index.ts'
import type { Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { Clock } from '../shared/clock.ts'
import { hitFailpoint, type FailpointHook } from '../shared/failpoints.ts'
import type { Logger } from '../shared/log.ts'
import type { EngineEvent, PartitionProgress, SourceDef, SyncStatus } from '../shared/types.ts'
import { Paced, RunWatchdog, stallNote, type RunLimits } from './limits.ts'
import type { RunInProgress, RunRecord, StopReason } from './run-in-progress.ts'
import type { RunEnding, RunHandle, Runner, RunProgress } from './runner.ts'
import type { Place } from './sync-line.ts'
import type { SyncOutcome, SyncProgress } from './sync-overview.ts'

export const STARTING = 'Starting'

export interface RunningSync {
  done: Promise<SyncOutcome>
  startedBy: string
  place: Place
  progress: Omit<SyncProgress, 'notes'>
  inProgress: RunInProgress
  handle?: RunHandle
  stopReason?: StopReason
  stopAsked: ReturnType<typeof Promise.withResolvers<void>>
}

export interface SyncRunDeps {
  runner: Runner
  meta: MetaDatabase
  revisions: Revisions
  warehouse?: Pick<Warehouse, 'tables'>
  limits: RunLimits
  clock: Clock
  failpoints?: FailpointHook
  log: Logger
  throttler: ProgressThrottler
  refresh: (changedTables?: readonly string[]) => Promise<void>
  mask: (texts: string[]) => Promise<string[]>
  abortSync: (sourceId: string, reason: StopReason) => Promise<SyncOutcome | null>
  finishRun: (sourceId: string) => void
}

export function notStarted(): SyncOutcome {
  return {
    status: 'interrupted',
    records: 0,
    errorRows: 0,
    changedTables: [],
    warnings: [],
  }
}

export class ProgressThrottler {
  private readonly states = new Map<
    string,
    { last: number; pending?: EngineEvent; timer?: ReturnType<typeof setTimeout> }
  >()
  private readonly dispatch: (event: EngineEvent) => void
  private readonly everyMs: number

  constructor(dispatch: (event: EngineEvent) => void, everyMs: number) {
    this.dispatch = dispatch
    this.everyMs = everyMs
  }

  emit(event: EngineEvent) {
    if (event.type === 'sync') this.flush(event.sourceId, event.status !== 'running')
    this.dispatch(event)
  }

  emitProgress(
    sourceId: string,
    at: Pick<RunProgress, 'message' | 'stream' | 'partition'> & { queued?: true },
  ) {
    const throttle = this.states.get(sourceId) ?? { last: 0 }
    this.states.set(sourceId, throttle)
    const wait = throttle.last + this.everyMs - Date.now()
    const where = { stream: at.stream ?? undefined, partition: at.partition ?? undefined }
    const queued = at.queued ? { queued: at.queued } : {}
    throttle.pending = { type: 'sync', sourceId, status: 'running', message: at.message, ...where, ...queued }
    if (wait <= 0) this.flush(sourceId)
    else throttle.timer ??= setTimeout(() => this.flush(sourceId), wait)
  }

  private flush(sourceId: string, end = false) {
    const throttle = this.states.get(sourceId)
    if (!throttle) return
    clearTimeout(throttle.timer)
    throttle.timer = undefined
    if (end) this.states.delete(sourceId)
    if (!throttle.pending) return
    const event = throttle.pending
    throttle.pending = undefined
    throttle.last = Date.now()
    this.dispatch(event)
  }
}

export async function executeStartedRun(
  deps: SyncRunDeps,
  source: SourceDef,
  runId: string,
  run: RunningSync,
  startedBy: string,
): Promise<SyncOutcome> {
  const sourceId = source.id
  const { progress, inProgress } = run
  let streamsDirty = false
  let finished = false
  const saveStreams = () => {
    if (streamsDirty || finished) return
    streamsDirty = true
    queueMicrotask(() => {
      streamsDirty = false
      if (finished) return
      try {
        deps.meta.syncRuns.saveRunStreams(runId, inProgress.streams())
      } catch (error: unknown) {
        deps.log.scoped(sourceId).warn(`saving the run's streams: ${errorMessage(error)}`)
      }
    })
  }
  let committedAny = false
  const catchUps = new Paced(deps.limits.catchUpEveryMs)
  let catchingUp: Promise<void> = Promise.resolve()
  let rechecking: Promise<void> = Promise.resolve()
  const landedSinceCatchUp = new Set<string>()
  const catchUpOnLanded = () => {
    const tables = [...landedSinceCatchUp]
    if (tables.length === 0) return
    landedSinceCatchUp.clear()
    const checked = recheckTables(deps.revisions, sourceId, inProgress, tables, deps.failpoints)
    rechecking = checked.then(
      () => {},
      () => {},
    )
    catchingUp = catchUps.turn(() => catchUpTables(deps, sourceId, tables, checked))
  }
  const watchdog = new RunWatchdog(deps.limits, undefined, deps.clock)
  const timer = setInterval(() => {
    const reason = watchdog.check()
    if (!reason) return
    if (inProgress.readingStreams().length === 0) void deps.abortSync(sourceId, reason)
    else run.handle?.failStream(stallNote(deps.limits))
  }, deps.limits.checkEveryMs)
  let ending: RunEnding
  try {
    const heldOut = startedBy === SCHEDULER ? leftOutStreams(deps.meta, sourceId) : new Set<string>()
    const handle = deps.runner.start(
      { runId, source, heldOut },
      {
        opened: (opened) => inProgress.opened(opened),
        planned: (streams) => inProgress.planned(streams),
        streamStarted: (stream) => {
          inProgress.streamStarted(stream)
          saveStreams()
        },
        streamEnded: (ended) => {
          inProgress.streamEnded(ended)
          saveStreams()
        },
        progress: (update) => {
          watchdog.progress(update)
          const { stream, streamsDone, streamsTotal, records, pages, partition } = update
          const moved = !samePartition(partition, progress.partition)
          Object.assign(progress, { stream, partition, streamsDone, streamsTotal, records, pages })
          if (run.stopReason || (update.message === progress.message && !moved)) return
          progress.message = update.message
          deps.throttler.emitProgress(sourceId, { message: update.message, stream, partition })
        },
        waiting: (until) => watchdog.waiting(until),
        note: (message) => inProgress.note(message),
        warned: (message) => inProgress.warned(message),
        tablesCommitted: async (tables) => {
          committedAny = true
          for (const table of tables) landedSinceCatchUp.delete(table)
          await rechecking
          try {
            await recheckTables(deps.revisions, sourceId, inProgress, tables, deps.failpoints)
          } catch (error) {
            markPendingRecheck(deps.meta, sourceId)
            throw error
          }
        },
        commitLanded: (tables) => {
          for (const table of tables) landedSinceCatchUp.add(table)
          catchUps.whenDue(catchUpOnLanded)
        },
      },
    )
    run.handle = handle
    if (run.stopReason) handle.stop()
    ending = await handle.done
    if (ending.kind === 'finished') {
      await recheckPendingSource(deps, sourceId, inProgress)
    }
  } catch (error) {
    ending = { kind: 'failed', error: await maskedError(deps.mask, error) }
  } finally {
    finished = true
    clearInterval(timer)
    catchUps.stop()
    await catchingUp
    if (committedAny) await deps.revisions.forgetDropped(sourceId).catch(() => {})
  }
  return recordOutcome(deps, source, runId, inProgress.ended(ending, run.stopReason))
}

export async function recordOutcome(
  deps: SyncRunDeps,
  source: SourceDef,
  runId: string,
  record: RunRecord,
): Promise<SyncOutcome> {
  const sourceId = source.id
  const { status, error, records, errorRows, changedTables, changeNotes, summary } = record
  const warnings = [...record.warnings]
  persistRunRecord(deps.meta, sourceId, runId, record, warnings)
  deps.log.scoped(sourceId)[record.level](`sync ${status}: ${summary}`)
  for (const warning of warnings) deps.log.scoped(sourceId).warn(warning)
  if (status === 'succeeded' || changedTables.length > 0) {
    await deps
      .refresh(changedTables)
      .catch(async (caught: unknown) =>
        deps.log.scoped(sourceId).error(`refresh after sync: ${await maskedError(deps.mask, caught)}`),
      )
  }
  try {
    noteRunEnded(deps, source, status)
  } catch (caught: unknown) {
    deps.log.scoped(sourceId).error(`saving the stall streak: ${await maskedError(deps.mask, caught)}`)
  }
  deps.finishRun(sourceId)
  deps.throttler.emit({
    type: 'sync',
    sourceId,
    status,
    message: summary,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(changeNotes.length > 0 ? { changeNotes } : {}),
  })
  return { status, ...(error ? { error } : {}), records, errorRows, changedTables, warnings }
}

export function resumeSchedule(deps: Pick<SyncRunDeps, 'meta' | 'log' | 'throttler'>, sourceId: string) {
  const state = runtimeState(deps.meta, sourceId)
  if (state.consecutiveStalls === 0 && !state.schedulePaused) return
  deps.meta.sourceRuntime.save({ sourceId, consecutiveStalls: 0, schedulePaused: false })
  if (state.schedulePaused) {
    deps.log.scoped(sourceId).info('schedule resumed')
    deps.throttler.emit({ type: 'schedule', sourceId, paused: false, message: 'Schedule resumed' })
  }
}

function persistRunRecord(
  meta: MetaDatabase,
  sourceId: string,
  runId: string,
  record: RunRecord,
  warnings: string[],
) {
  if (record.trace) {
    const trace = record.trace
    saveOrWarn(
      warnings,
      () => meta.syncRuns.saveTrace(runId, sourceId, trace),
      (why) => `Couldn't save this run's trace: ${why}. The run itself is unaffected.`,
    )
  }
  if (record.movesSourceOnto) {
    const synced = record.movesSourceOnto
    saveOrWarn(
      warnings,
      () => meta.sourceRuntime.saveSyncedConnector(sourceId, synced),
      (why) =>
        `Couldn't save the connector version this run synced with: ${why}. Its change notes keep showing until the next successful sync saves it.`,
    )
  }
  const fields = finishedRunFields(record, warnings)
  saveOrWarn(
    warnings,
    () => meta.syncRuns.finishRun(runId, sourceId, fields),
    (why) =>
      `Couldn't save how this run ended: ${why}. What it synced is kept, but the source shows its previous run and stream health until another sync finishes, or shows this one as interrupted once Etlo restarts. If this keeps happening, check what the reason says, such as free disk space or another program holding meta.sqlite.`,
  )
}

function finishedRunFields(record: RunRecord, warnings: string[]): FinishedRunFields {
  return {
    status: record.status,
    error: record.error ?? null,
    failure: record.failure ?? null,
    records: record.records,
    changedTables: record.changedTables,
    warnings,
    notes: record.notes,
    streams: record.streams,
    changeNotes: record.changeNotes,
    syncedWith: record.syncedWith ?? null,
    peakMemoryBytes: record.peakMemoryBytes ?? null,
  }
}

function noteRunEnded(
  deps: Pick<SyncRunDeps, 'meta' | 'limits' | 'log' | 'throttler'>,
  source: SourceDef,
  status: SyncStatus,
) {
  if (status === 'interrupted') return
  const state = runtimeState(deps.meta, source.id)
  if (status !== 'stalled') {
    if (state.consecutiveStalls > 0) deps.meta.sourceRuntime.save({ ...state, consecutiveStalls: 0 })
    return
  }
  const consecutiveStalls = state.consecutiveStalls + 1
  const pause =
    !state.schedulePaused &&
    source.schedule !== undefined &&
    consecutiveStalls >= deps.limits.pauseAfterStalls
  deps.meta.sourceRuntime.save({
    sourceId: source.id,
    consecutiveStalls,
    schedulePaused: state.schedulePaused || pause,
  })
  if (pause) {
    const message = `Paused the schedule after ${consecutiveStalls} stalled syncs in a row. Sync it by hand to resume.`
    deps.log.scoped(source.id).warn(message)
    deps.throttler.emit({ type: 'schedule', sourceId: source.id, paused: true, message })
  }
}

function runtimeState(meta: MetaDatabase, sourceId: string): SourceRuntime {
  return meta.sourceRuntime.get(sourceId) ?? { sourceId, consecutiveStalls: 0, schedulePaused: false }
}

function leftOutStreams(meta: MetaDatabase, sourceId: string) {
  try {
    return meta.streamRecords.leftOut(sourceId)
  } catch (error) {
    throw new Error(
      `Couldn't read which streams the schedule leaves out: ${errorMessage(error)}. The next sync tries again.`,
      { cause: error },
    )
  }
}

async function maskedError(mask: (texts: string[]) => Promise<string[]>, error: unknown) {
  try {
    const [masked] = await mask([errorMessage(error)])
    return masked ?? ''
  } catch (maskFailed) {
    return (
      "The sync failed. Its error isn't shown, because the secrets to hide in it couldn't be read; fix this, " +
      `then sync again: ${errorMessage(maskFailed)}`
    )
  }
}

async function recheckTables(
  revisions: Revisions,
  sourceId: string,
  inProgress: RunInProgress,
  tables: string[],
  failpoints: FailpointHook | undefined,
) {
  const changed: string[] = []
  for (const table of tables) {
    const name = `${sourceId}.${table}`
    await hitFailpoint(failpoints, 'sync:after-duckdb-commit-before-revision', {
      namespace: sourceId,
      table: name,
    })
    const advanced = await revisions.check(sourceId, table)
    if (!advanced) continue
    inProgress.tableChanged(name)
    changed.push(name)
  }
  return changed
}

function markPendingRecheck(meta: MetaDatabase, sourceId: string) {
  try {
    meta.syncRuns.markPendingRecheck(sourceId)
  } catch {}
}

async function recheckPendingSource(deps: SyncRunDeps, sourceId: string, inProgress: RunInProgress) {
  if (!deps.warehouse) return
  let pending = false
  try {
    pending = deps.meta.syncRuns.hasPendingRecheck(sourceId)
  } catch {
    return
  }
  if (!pending) return
  const tables = (await deps.warehouse.tables({ schema: sourceId })).map(({ table }) => table)
  let allRechecked = true
  for (const table of tables) {
    try {
      await recheckTables(deps.revisions, sourceId, inProgress, [table], deps.failpoints)
    } catch (error) {
      allRechecked = false
      deps.log
        .scoped(sourceId)
        .warn(
          `Couldn't re-check ${sourceId}.${table} from an earlier interrupted check (${errorMessage(error)}).`,
        )
    }
  }
  if (!allRechecked) return
  await deps.revisions.forgetDropped(sourceId).catch(() => {})
  deps.meta.syncRuns.clearPendingRecheck(sourceId)
}

async function catchUpTables(
  deps: Pick<SyncRunDeps, 'refresh' | 'log'>,
  sourceId: string,
  tables: string[],
  checked: Promise<string[]>,
) {
  try {
    const changed = await checked
    if (changed.length === 0) return
    await deps.refresh(changed)
  } catch (error: unknown) {
    deps.log
      .scoped(sourceId)
      .warn(
        `Couldn't catch up on ${tables.join(', ')} while the stream is read (${errorMessage(error)}). ` +
          'Dashboards reading them show older results until the next catch-up or the end of the sync.',
      )
  }
}

function saveOrWarn(warnings: string[], write: () => void, warningFor: (why: string) => string) {
  try {
    write()
  } catch (error) {
    warnings.push(warningFor(errorMessage(error)))
  }
}

function samePartition(a: PartitionProgress | null, b: PartitionProgress | null) {
  return a?.number === b?.number && a?.total === b?.total && a?.kind === b?.kind
}
