import { redact, waitFor, withDisplayUrls, type ConnectorContext, type Partition } from '../connector.ts'
import { durationMs, formatDuration } from '../duration.ts'
import type { PageResponse } from './page-sequence.ts'
import type { AnchorWindow, CursorState, CursorValue, ReadBounds } from './partition-cursor.ts'
import { partitionKey } from './partitions.ts'
import { readPath } from './paths.ts'
import type { ReadTransport } from './read-run-transport.ts'
import type { ExportResult, RecordWindow, RequestScope } from './request-builder.ts'
import type { RunTables } from './run-tables.ts'
import type { ExportJobSpec, ExportRequestSpec, ExportStatusValues, StreamSpec } from './spec.ts'
import type { PartitionState, SavedCheckpointState } from './stream-state.ts'

export interface PendingExportJob {
  id: string
  createdAt: string
  createResponse: unknown
  createHeaders?: Record<string, string>
  partition: Partition
  window?: { start?: string; end: string }
  liveEnd?: true
}

export interface PreparedExport {
  spec: ExportJobSpec
  result: ExportResult
  pollScope: RequestScope
}

export interface CursorMessage {
  type: 'cursor'
  saved: PartitionState
  takesBack?: true
  resumable?: true
}

type ExportOutcome = { kind: 'done'; result: ExportResult } | { kind: 'empty' }

interface ExportPrepareOptions {
  bounds?: ReadBounds
  window?: RecordWindow
  nowMs: number
  cursor?: CursorValue
}

type StatusVerdict =
  | { kind: 'done'; result: ExportResult }
  | { kind: 'empty' }
  | { kind: 'failed'; error: Error }
  | { kind: 'pending'; status: unknown }

interface PollStart {
  initialStatus: unknown
  createHeaders: Headers
  immediateFirstPoll: boolean
}

const DEFAULT_TTL_MS = 6 * 60 * 60_000

function matchesStatus(actual: unknown, expected: ExportStatusValues | undefined): boolean {
  if (expected === undefined) return false
  return Array.isArray(expected) ? expected.some((item) => item === actual) : actual === expected
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function normalizeJobId(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function stripPendingJob(saved: PartitionState): CursorState {
  const base: CursorState = {}
  if (saved.cursor !== undefined) base.cursor = saved.cursor
  if (saved.startMs !== undefined) base.startMs = saved.startMs
  return base
}

function parsePendingWindow(pending: PendingExportJob): AnchorWindow | undefined {
  const window = pending.window
  if (!window) return undefined
  const endMs = Date.parse(window.end)
  if (!Number.isFinite(endMs)) return undefined
  if (window.start === undefined) return { endMs, liveEnd: pending.liveEnd === true }
  const startMs = Date.parse(window.start)
  return Number.isFinite(startMs) ? { startMs, endMs, liveEnd: pending.liveEnd === true } : undefined
}

function isLiveEnd(bounds: ReadBounds | undefined, nowMs: number, step: string | undefined): boolean {
  if (bounds === undefined) return false
  if (bounds.endMs === undefined) return true
  if (bounds.endMs !== nowMs) return false
  if (bounds.startMs === undefined || step === undefined) return true
  const stepMs = durationMs(step)
  return stepMs === undefined || bounds.endMs - bounds.startMs < stepMs
}

function windowsMatch(
  pending: PendingExportJob,
  window: RecordWindow | undefined,
  liveEnd: boolean,
): boolean {
  if (pending.window === undefined && window === undefined) return true
  if (pending.window === undefined || window === undefined) return false
  if (pending.window.start !== window.start) return false
  if (pending.window.end === window.end) return true
  return pending.liveEnd === true && liveEnd
}

function canMatchLaterWindow(
  pending: PendingExportJob,
  window: RecordWindow | undefined,
  liveEnd: boolean,
  nowMs: number,
): boolean {
  if (liveEnd || window === undefined || pending.window?.start === undefined) return false
  const endMs = Date.parse(window.end)
  const pendingStartMs = Date.parse(pending.window.start)
  return (
    Number.isFinite(endMs) &&
    Number.isFinite(pendingStartMs) &&
    endMs <= pendingStartMs &&
    pendingStartMs < nowMs
  )
}

function isPendingJobFresh(exp: ExportJobSpec, pending: PendingExportJob, nowMs: number): boolean {
  if (exp.jobId === undefined) return false
  const createdMs = Date.parse(pending.createdAt)
  const ttlMs = durationMs(exp.ttl) ?? DEFAULT_TTL_MS
  return Number.isFinite(createdMs) && nowMs - createdMs <= ttlMs
}

function isFreshForPartition(
  exp: ExportJobSpec,
  partition: Partition,
  pending: PendingExportJob,
  nowMs: number,
): boolean {
  return isPendingJobFresh(exp, pending, nowMs) && partitionKey(pending.partition) === partitionKey(partition)
}

export function pendingJobOnly(saved: PartitionState): PartitionState {
  return saved.pendingJob !== undefined ? { pendingJob: saved.pendingJob } : {}
}

export function hasFreshPendingJob(
  exp: ExportJobSpec | undefined,
  partitions: readonly Partition[],
  state: SavedCheckpointState,
  nowMs: number,
): boolean {
  if (exp === undefined) return false
  return partitions.some((partition) => {
    const pending = state.partitions[partitionKey(partition)]?.pendingJob
    return pending !== undefined && isFreshForPartition(exp, partition, pending, nowMs)
  })
}

export class ExportCheckpoint {
  private base: CursorState
  private queuedPending: PendingExportJob | undefined
  private activePending: PendingExportJob | undefined
  private needsClear = false

  constructor(saved: PartitionState = {}) {
    this.base = stripPendingJob(saved)
    this.queuedPending = saved.pendingJob
  }

  get cursorState(): CursorState {
    return this.base
  }

  anchorWindow(
    exp: ExportJobSpec | undefined,
    partition: Partition,
    nowMs: number,
  ): AnchorWindow | undefined {
    const pending = this.queuedPending
    if (!exp || !pending || !isFreshForPartition(exp, partition, pending, nowMs)) return undefined
    return parsePendingWindow(pending)
  }

  matchPending(
    exp: ExportJobSpec,
    partition: Partition,
    window: RecordWindow | undefined,
    liveEnd: boolean,
    nowMs: number,
  ): PendingExportJob | undefined {
    const pending = this.queuedPending
    if (pending === undefined) {
      this.activePending = undefined
      return undefined
    }
    if (!isFreshForPartition(exp, partition, pending, nowMs)) {
      this.queuedPending = undefined
      this.activePending = undefined
      this.needsClear = true
      return undefined
    }
    if (!windowsMatch(pending, window, liveEnd)) {
      if (!canMatchLaterWindow(pending, window, liveEnd, nowMs)) {
        this.queuedPending = undefined
        this.needsClear = true
      }
      this.activePending = undefined
      return undefined
    }
    this.queuedPending = undefined
    this.activePending = pending
    this.needsClear = true
    return pending
  }

  onPending(job: PendingExportJob): CursorMessage {
    this.activePending = job
    this.needsClear = true
    return { type: 'cursor', saved: { ...this.base, pendingJob: job }, resumable: true }
  }

  clearPending(): CursorMessage | undefined {
    if (!this.needsClear) return undefined
    this.activePending = undefined
    this.needsClear = false
    return { type: 'cursor', saved: this.withQueued(this.base) }
  }

  wrapCursor(message: CursorMessage): CursorMessage {
    this.base = stripPendingJob(message.saved)
    if (this.activePending !== undefined) {
      return {
        ...message,
        saved: { ...this.base, pendingJob: this.activePending },
        resumable: true,
      }
    }
    this.needsClear = false
    if (this.queuedPending !== undefined) {
      return { ...message, saved: { ...this.base, pendingJob: this.queuedPending } }
    }
    return message
  }

  finishRead(end: CursorState | undefined): CursorMessage | undefined {
    const shouldClear = this.needsClear
    this.activePending = undefined
    this.needsClear = false
    if (end !== undefined) this.base = end
    if (end === undefined && !shouldClear) return undefined
    return { type: 'cursor', saved: this.withQueued(this.base) }
  }

  private withQueued(base: CursorState): PartitionState {
    return this.queuedPending !== undefined ? { ...base, pendingJob: this.queuedPending } : base
  }
}

function retryAfterMs(headers: Headers): number | undefined {
  const value = headers.get('retry-after')
  if (value === null) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000)
  const at = Date.parse(value)
  if (Number.isFinite(at) && at > Date.now()) return at - Date.now()
  return undefined
}

function safeExportText(value: unknown, secrets: Record<string, string>): string {
  return redact(withDisplayUrls(formatValue(value)), secrets)
}

function timeoutError(
  label: string,
  timeoutMs: number,
  lastStatus: unknown,
  secrets: Record<string, string>,
) {
  const shown = lastStatus === undefined ? 'unknown' : safeExportText(lastStatus, secrets)
  return new Error(
    `${label}: export job timed out after ${formatDuration(timeoutMs)} (last status: ${shown})`,
  )
}

export class ExportJobRunner {
  constructor(
    private readonly tables: RunTables,
    private readonly ctx: ConnectorContext,
    private readonly transport: ReadTransport,
  ) {}

  async *prepare(
    stream: StreamSpec,
    exp: ExportJobSpec,
    partition: Partition,
    label: string,
    checkpoint: ExportCheckpoint,
    options: ExportPrepareOptions,
  ): AsyncGenerator<CursorMessage, PreparedExport | 'empty'> {
    const liveEnd = isLiveEnd(options.bounds, options.nowMs, stream.incremental?.step)
    const pending = checkpoint.matchPending(exp, partition, options.window, liveEnd, options.nowMs)
    if (pending) {
      return yield* this.resumePending(stream, exp, partition, label, pending, checkpoint, options.window)
    }

    const createScope = this.tables.scopeOf(stream.name, { window: options.window, cursor: options.cursor })
    const createRes = await this.sendStep(stream, label, 'create', exp.create, partition, createScope)
    const job: ExportResult = { body: createRes.json, headers: Object.fromEntries(createRes.headers) }
    const pollScope = this.tables.scopeOf(stream.name, { window: options.window, job })
    const initial = await this.evaluateResponse(stream, exp, label, partition, createRes, options.window)
    switch (initial.kind) {
      case 'done':
        return { spec: exp, result: initial.result, pollScope }
      case 'empty':
        return 'empty'
      case 'failed': {
        const clear = checkpoint.clearPending()
        if (clear) yield clear
        throw initial.error
      }
      case 'pending': {
        const pendingJob = await this.buildPendingJob(stream, exp, partition, createRes, job.headers, options)
        if (pendingJob) yield checkpoint.onPending(pendingJob)
        return yield* this.pollUntilFinished(stream, exp, label, partition, pollScope, checkpoint, {
          initialStatus: initial.status,
          createHeaders: createRes.headers,
          immediateFirstPoll: false,
        })
      }
    }
  }

  async refreshPoll(
    stream: StreamSpec,
    exp: ExportJobSpec,
    label: string,
    partition: Partition,
    pollScope: RequestScope,
  ): Promise<ExportOutcome | null> {
    const pollRes = await this.sendStep(stream, label, 'poll', exp.poll, partition, pollScope)
    const verdict = await this.evaluateResponse(stream, exp, label, partition, pollRes, pollScope.window)
    switch (verdict.kind) {
      case 'done':
        return { kind: 'done', result: verdict.result }
      case 'empty':
        return { kind: 'empty' }
      case 'failed':
        throw verdict.error
      case 'pending':
        return null
    }
  }

  private async *resumePending(
    stream: StreamSpec,
    exp: ExportJobSpec,
    partition: Partition,
    label: string,
    pending: PendingExportJob,
    checkpoint: ExportCheckpoint,
    window: RecordWindow | undefined,
  ): AsyncGenerator<CursorMessage, PreparedExport | 'empty'> {
    this.ctx.debug(`${label}: resuming export job ${pending.id}`)
    const job: ExportResult = { body: pending.createResponse, headers: pending.createHeaders ?? {} }
    const pollScope = this.tables.scopeOf(stream.name, { window: pending.window ?? window, job })
    return yield* this.pollUntilFinished(stream, exp, label, partition, pollScope, checkpoint, {
      initialStatus: undefined,
      createHeaders: new Headers(),
      immediateFirstPoll: true,
    })
  }

  private async buildPendingJob(
    stream: StreamSpec,
    exp: ExportJobSpec,
    partition: Partition,
    createRes: PageResponse,
    createHeaders: Record<string, string>,
    options: ExportPrepareOptions,
  ): Promise<PendingExportJob | undefined> {
    if (exp.jobId === undefined) return undefined
    const rawId = await this.readField(
      stream,
      exp.jobId,
      `streams.${stream.name}.export.jobId`,
      partition,
      createRes,
      options.window,
    )
    const id = normalizeJobId(rawId)
    if (id === undefined) return undefined
    const liveEnd = isLiveEnd(options.bounds, options.nowMs, stream.incremental?.step)
    return {
      id,
      createdAt: new Date(Date.now()).toISOString(),
      createResponse: createRes.json,
      createHeaders,
      partition,
      ...(options.window !== undefined ? { window: options.window } : {}),
      ...(liveEnd ? { liveEnd: true as const } : {}),
    }
  }

  private async *pollUntilFinished(
    stream: StreamSpec,
    exp: ExportJobSpec,
    label: string,
    partition: Partition,
    pollScope: RequestScope,
    checkpoint: ExportCheckpoint,
    start: PollStart,
  ): AsyncGenerator<CursorMessage, PreparedExport | 'empty'> {
    const intervalMs = durationMs(exp.interval) ?? 2_000
    const capMs = Math.max(intervalMs, durationMs(exp.maxInterval) ?? 30_000)
    const timeoutMs = durationMs(exp.timeout) ?? 30 * 60_000
    const deadline = Date.now() + timeoutMs
    let backoffMs = intervalMs
    let lastStatus = start.initialStatus
    let declaredMs = retryAfterMs(start.createHeaders)
    let immediate = start.immediateFirstPoll

    for (;;) {
      this.ctx.signal.throwIfAborted()
      if (!immediate) {
        await this.waitBeforePoll(label, timeoutMs, deadline, declaredMs ?? backoffMs, lastStatus)
        backoffMs = Math.min(capMs, backoffMs * 2)
      }
      immediate = false

      const pollRes = await this.sendStep(stream, label, 'poll', exp.poll, partition, pollScope)
      const verdict = await this.evaluateResponse(stream, exp, label, partition, pollRes, pollScope.window)
      switch (verdict.kind) {
        case 'done':
          return { spec: exp, result: verdict.result, pollScope }
        case 'empty':
          return 'empty'
        case 'failed': {
          const clear = checkpoint.clearPending()
          if (clear) yield clear
          throw verdict.error
        }
        case 'pending':
          lastStatus = verdict.status
          declaredMs = retryAfterMs(pollRes.headers)
      }
    }
  }

  private async waitBeforePoll(
    label: string,
    timeoutMs: number,
    deadline: number,
    plannedMs: number,
    lastStatus: unknown,
  ) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw timeoutError(label, timeoutMs, lastStatus, this.ctx.secrets)
    await waitFor(this.ctx, Math.min(plannedMs, remaining), 'export poll')
    this.ctx.signal.throwIfAborted()
    if (Date.now() >= deadline) throw timeoutError(label, timeoutMs, lastStatus, this.ctx.secrets)
  }

  private async sendStep(
    stream: StreamSpec,
    label: string,
    stepName: 'create' | 'poll',
    step: ExportRequestSpec,
    partition: Partition,
    scope: RequestScope,
  ): Promise<PageResponse> {
    this.ctx.signal.throwIfAborted()
    await this.transport.throttle(stream)
    const built = await this.tables.requests.buildStep(
      this.ctx,
      { at: `streams.${stream.name}.export.${stepName}`, request: step },
      partition,
      scope,
    )
    return this.transport.fetchPage(stream, label, built, { method: step.method })
  }

  private async evaluateResponse(
    stream: StreamSpec,
    exp: ExportJobSpec,
    label: string,
    partition: Partition,
    response: PageResponse,
    window: RecordWindow | undefined,
  ): Promise<StatusVerdict> {
    const status = await this.readField(
      stream,
      exp.status,
      `streams.${stream.name}.export.status`,
      partition,
      response,
      window,
    )
    if (matchesStatus(status, exp.done)) {
      return { kind: 'done', result: { body: response.json, headers: Object.fromEntries(response.headers) } }
    }
    if (matchesStatus(status, exp.empty)) return { kind: 'empty' }
    if (matchesStatus(status, exp.failed)) {
      return {
        kind: 'failed',
        error: await this.failedError(stream, exp, label, partition, response, status, window),
      }
    }
    return { kind: 'pending', status }
  }

  private async failedError(
    stream: StreamSpec,
    exp: ExportJobSpec,
    label: string,
    partition: Partition,
    response: PageResponse,
    status: unknown,
    window: RecordWindow | undefined,
  ): Promise<Error> {
    const shownStatus = safeExportText(status, this.ctx.secrets)
    const detail =
      exp.error === undefined
        ? undefined
        : await this.readField(
            stream,
            exp.error,
            `streams.${stream.name}.export.error`,
            partition,
            response,
            window,
          )
    if (detail === undefined || detail === null || detail === '') {
      return new Error(`${label}: export job failed (status ${shownStatus})`)
    }
    const reason = safeExportText(detail, this.ctx.secrets)
    return new Error(`${label}: export job failed (status ${shownStatus}): ${reason}`)
  }

  private async readField(
    stream: StreamSpec,
    spec: string,
    where: string,
    partition: Partition,
    response: PageResponse,
    window: RecordWindow | undefined,
  ): Promise<unknown> {
    if (!spec.includes('{{')) return readPath(response.json, spec)
    const input = {
      ...this.tables.templates.input(this.ctx, partition, this.tables.scopeOf(stream.name, { window })),
      response: response.json,
      headers: Object.fromEntries(response.headers),
    }
    return this.tables.templates.compute(spec, where, input)
  }
}
