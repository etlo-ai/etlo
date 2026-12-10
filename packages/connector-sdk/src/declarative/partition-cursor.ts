import { durationMs, epochMs, formatDuration } from '../duration.ts'
import { columnName } from '../normalize.ts'
import { INTEGER_TEXT } from '../numbers.ts'
import { textMs } from '../timestamps.ts'
import { redact } from '../connector.ts'
import type { Partition } from '../connector.ts'
import type { StreamSpec } from './spec.ts'

type Incremental = NonNullable<StreamSpec['incremental']>

export type CursorValue = string | number

export interface CursorState {
  cursor?: CursorValue
  startMs?: number
}

export interface AnchorWindow {
  startMs?: number
  endMs: number
  liveEnd: boolean
}

export interface ReadBounds {
  startMs?: number
  endMs?: number
}

export interface TimeWindow extends ReadBounds {
  endMs: number
}

export interface PageVerdict {
  keep: Record<string, unknown>[]
  checkpoint?: CursorState
  takesBack: boolean
  stop: boolean
}

export interface PartitionCursorOptions {
  label: string
  incremental: Incremental
  primaryKey: string[]
  partition: Partition
  saved: CursorState
  anchorWindow?: AnchorWindow
  nowMs: number
  startMs: () => number | undefined
  log: (message: string) => void
  secrets: Record<string, string>
}

interface StartPlan {
  since: CursorValue | undefined
  fromStartMs: number | undefined
  rememberedStartMs: number | undefined
  movedEarlierMs: number | undefined
}

interface UnsettledCursor {
  cursor: CursorValue
  ms: number
}

interface ReadProgress {
  bounds: ReadBounds
  ascending: boolean
  descending: boolean
  oldestMs?: number
  reachedOlder: boolean
  max?: CursorValue
  maxMs?: number
  unsettled: UnsettledCursor[]
  safe?: CursorValue
  checkpoint: 'none given' | 'given' | 'to take back'
}

const cursorMs = (cursor: CursorValue) =>
  typeof cursor === 'number' ? epochMs(cursor) : (textMs(cursor) ?? NaN)

function lagFromMs(cursor: CursorValue, ms: number, newest: CursorValue, newestMs: number) {
  const lag = newestMs - ms
  if (Number.isFinite(lag)) return lag
  return compareCursors(cursor, newest) < 0 ? Infinity : 0
}

function compareCursors(a: CursorValue, b: CursorValue) {
  const aMs = cursorMs(a)
  const bMs = cursorMs(b)
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) return aMs - bMs
  if (a === b) return 0
  if (typeof a === 'string' && typeof b === 'string' && INTEGER_TEXT.test(a) && INTEGER_TEXT.test(b)) {
    const difference = BigInt(a.trim()) - BigInt(b.trim())
    if (difference === 0n) return 0
    return difference > 0n ? 1 : -1
  }
  return a > b ? 1 : -1
}

export function timeWindows(startMs: number | undefined, endMs: number, stepMs?: number): TimeWindow[] {
  if (startMs === undefined) return [{ endMs }]
  if (stepMs === undefined || startMs >= endMs) return [{ startMs, endMs }]
  const windows: TimeWindow[] = []
  for (let from = startMs; from < endMs; from += stepMs) {
    windows.push({ startMs: from, endMs: Math.min(from + stepMs, endMs) })
  }
  return windows
}

interface Misorder {
  order: 'asc' | 'desc'
  label: string
  cursorField: string
  key: string
  cursor: CursorValue
  skewMs: number
}

const MISORDER_WORDING = {
  desc: {
    name: 'descending',
    against: 'newer than the oldest record before it',
    cost: 'reads every page instead of stopping at the cursor',
    regain: 'Stopping early again',
    keep: 'keep stopping early',
    pastAdvised: 'every sync reads every page anyway',
  },
  asc: {
    name: 'ascending',
    against: 'older than the newest record before it',
    cost: 'checkpoints only at the end of the read',
    regain: 'Checkpointing as it reads again',
    keep: 'keep checkpointing as it reads',
    pastAdvised: 'every sync re-reads more than a day of records',
  },
}

const MAX_ADVISED_SKEW_MS = 86_400_000

function misorderNote(misorder: Misorder) {
  const { label, cursorField, skewMs } = misorder
  const wording = MISORDER_WORDING[misorder.order]
  const record = `${misorder.key} (${cursorField} ${misorder.cursor})`
  const order = `${label}: records aren't in ${wording.name} ${cursorField} order`
  if (!Number.isFinite(skewMs)) return `${order}: ${record} is out of order, so it ${wording.cost}.`
  const found = `${order}: ${record} is ${formatDuration(skewMs)} ${wording.against}, so it ${wording.cost}.`
  const lookback = Math.ceil(skewMs / 3_600_000) * 3600
  if (skewMs > MAX_ADVISED_SKEW_MS) {
    return (
      `${found} ${wording.regain} would take incremental.lookbackSeconds above ${lookback}, at which point ` +
      `${wording.pastAdvised}, so leave order and lookbackSeconds as they are.`
    )
  }
  return (
    `${found} If the API's order is only ever off by about that much, set incremental.lookbackSeconds ` +
    `above it (e.g. ${lookback}) to ${wording.keep}.`
  )
}

function cursorInsideWindow(since: CursorValue, window: AnchorWindow): boolean {
  if (window.liveEnd && window.startMs === undefined) return true
  const savedMs = cursorMs(since)
  if (!Number.isFinite(savedMs)) return false
  if (window.startMs !== undefined && savedMs < window.startMs) return false
  return window.liveEnd || savedMs < window.endMs
}

export class PartitionCursor {
  windows = 0
  private readonly incremental: Incremental
  private readonly normalizedCursorField: string
  private readonly lookbackMs: number
  private readonly plan: StartPlan
  private readonly keepFromMs: number | undefined
  private readonly savedFloor: CursorValue | undefined
  private proposed: CursorValue | undefined
  private startToSaveMs: number | undefined
  private progress: ReadProgress
  private lastRead = false
  private cursorAtReadStart: CursorValue | undefined
  private onBound = new Set<string>()
  private onNextBound = new Set<string>()

  constructor(private readonly options: PartitionCursorOptions) {
    this.incremental = options.incremental
    this.normalizedCursorField = columnName(options.incremental.cursorField)
    this.lookbackMs = options.incremental.lookbackSeconds * 1000
    this.plan = this.startPlan()
    this.startToSaveMs = this.plan.rememberedStartMs
    this.keepFromMs = this.clientFilter()
    this.savedFloor = this.readableSaved()
    this.progress = this.freshProgress({})
  }

  get since() {
    return this.plan.since
  }

  *reads(): Generator<ReadBounds> {
    const windowed = this.incremental.step !== undefined || this.incremental.endParam !== undefined
    const planned = windowed ? this.windowsToRead() : [this.unboundedRead()]
    for (const [index, bounds] of planned.entries()) {
      if (windowed) this.windows++
      this.lastRead = index === planned.length - 1
      this.cursorAtReadStart = this.proposed ?? this.options.saved.cursor
      this.onBound = this.onNextBound
      this.onNextBound = new Set()
      this.progress = this.freshProgress(bounds)
      yield bounds
    }
  }

  page(records: Record<string, unknown>[]): PageVerdict {
    const ruled = this.applyMissingCursorRule(records)
    const keep: Record<string, unknown>[] = []
    const endMs = this.progress.bounds.endMs
    for (const record of ruled) {
      const value = this.cursorOf(record)
      const valueMs = value === null ? NaN : cursorMs(value)
      if (!this.inRangeWith(record, value, valueMs)) continue
      if (value !== null) this.trackWith(record, value, valueMs)
      if (endMs !== undefined && !this.offBoundWith(record, value, valueMs, endMs)) continue
      keep.push(record)
    }
    const stop = this.progress.descending && this.progress.reachedOlder
    const takesBack = this.progress.checkpoint === 'to take back'
    const checkpoint = takesBack ? this.takeBackCheckpoint() : this.midReadCheckpoint()
    return { keep, checkpoint, takesBack, stop }
  }

  endRead(): CursorState | undefined {
    const max = this.progress.max
    const advanced = max !== undefined && this.advances(max)
    if (advanced) this.proposed = max
    if (this.lastRead && this.plan.movedEarlierMs !== undefined) {
      this.startToSaveMs = this.plan.movedEarlierMs
      return this.stateAt(this.proposed ?? this.options.saved.cursor)
    }
    return advanced ? this.stateAt(max) : undefined
  }

  private startPlan(): StartPlan {
    const saved = this.options.saved
    if (saved.cursor === undefined) {
      const startMs = this.options.startMs()
      return { since: undefined, fromStartMs: startMs, rememberedStartMs: startMs, movedEarlierMs: undefined }
    }
    const startMs = this.startBesideCursor()
    const rememberedStartMs = saved.startMs ?? startMs
    const movedEarlier = saved.startMs !== undefined && startMs !== undefined && startMs < saved.startMs
    if (!movedEarlier) {
      return { since: saved.cursor, fromStartMs: undefined, rememberedStartMs, movedEarlierMs: undefined }
    }
    return { since: undefined, fromStartMs: startMs, rememberedStartMs, movedEarlierMs: startMs }
  }

  private startBesideCursor() {
    try {
      return this.options.startMs()
    } catch {
      return undefined
    }
  }

  private stateAt(cursor: CursorValue | undefined): CursorState {
    const state: CursorState = {}
    if (cursor !== undefined) state.cursor = cursor
    if (this.startToSaveMs !== undefined) state.startMs = this.startToSaveMs
    return state
  }

  private clientFilter() {
    const { incremental } = this.options
    const saved = this.plan.since
    const clientSide = incremental.param === undefined || incremental.order === 'desc'
    if (!clientSide || saved === undefined) return undefined
    const keepFromMs = this.lookbackStart(saved)
    if (Number.isFinite(keepFromMs)) return keepFromMs
    this.options.log(
      `${this.options.label}: couldn't read the saved cursor ${JSON.stringify(saved)}, so it reads everything`,
    )
    return undefined
  }

  private readableSaved() {
    const saved = this.options.saved.cursor
    if (saved === undefined || !Number.isFinite(cursorMs(saved))) return undefined
    return saved
  }

  private freshProgress(bounds: ReadBounds) {
    const order = this.incremental.order
    return {
      bounds,
      ascending: order === 'asc',
      descending: order === 'desc',
      reachedOlder: false,
      unsettled: [],
      checkpoint: 'none given' as const,
    }
  }

  private lookbackStart(saved: CursorValue) {
    return cursorMs(saved) - this.lookbackMs
  }

  private readStartMs() {
    const since = this.plan.since
    return since === undefined ? this.plan.fromStartMs : this.lookbackStart(since)
  }

  private anchoredWindow(): AnchorWindow | undefined {
    const anchor = this.options.anchorWindow
    if (!anchor || this.plan.movedEarlierMs !== undefined) return undefined
    const since = this.plan.since
    if (since === undefined) {
      const readStart = this.readStartMs()
      if (readStart === undefined) return anchor
      return anchor.startMs !== undefined && anchor.startMs >= readStart ? anchor : undefined
    }
    return cursorInsideWindow(since, anchor) ? anchor : undefined
  }

  private unboundedRead(): ReadBounds {
    const anchor = this.anchoredWindow()
    if (anchor) return anchor.startMs === undefined ? {} : { startMs: anchor.startMs }
    const startMs = this.readStartMs()
    return startMs === undefined ? {} : { startMs }
  }

  private windowsToRead() {
    const stepMs = durationMs(this.incremental.step)
    const anchor = this.anchoredWindow()
    if (!anchor) return timeWindows(this.readStartMs(), this.options.nowMs, stepMs)
    const readStart = this.readStartMs()
    const before =
      readStart !== undefined && anchor.startMs !== undefined && anchor.startMs > readStart
        ? timeWindows(readStart, anchor.startMs, stepMs)
        : []
    const anchored: TimeWindow = {
      ...(anchor.startMs !== undefined ? { startMs: anchor.startMs } : {}),
      endMs: anchor.endMs,
    }
    if (anchor.liveEnd || anchor.endMs >= this.options.nowMs) return [...before, anchored]
    return [...before, anchored, ...timeWindows(anchor.endMs, this.options.nowMs, stepMs)]
  }

  private applyMissingCursorRule(records: Record<string, unknown>[]) {
    const rule = this.incremental.missingCursor
    if (rule === 'keep') return records
    if (rule === 'skip') return records.filter((record) => this.cursorOf(record) !== null)
    const missing = records.find((record) => this.cursorOf(record) === null)
    if (missing !== undefined) throw new Error(this.missingCursorMessage(missing))
    return records
  }

  private missingCursorMessage(record: Record<string, unknown>) {
    const cursorField = this.incremental.cursorField
    const message =
      `${this.options.label}: ${this.recordKey(record)} has no ${cursorField}, and incremental.missingCursor is ` +
      '"fail". If some records never have one, set missingCursor to "keep" or "skip"; otherwise check that ' +
      'cursorField names the right column.'
    return redact(message, this.options.secrets)
  }

  private inRangeWith(record: Record<string, unknown>, value: CursorValue | null, valueMs: number) {
    if (value === null) return true
    if (this.progress.descending) this.watchDescending(record, value, valueMs)
    if (this.keepFromMs === undefined || valueMs >= this.keepFromMs) return true
    this.progress.reachedOlder = true
    return false
  }

  private watchDescending(record: Record<string, unknown>, value: CursorValue, valueMs: number) {
    const progress = this.progress
    const oldestMs = progress.oldestMs
    if (oldestMs !== undefined && valueMs > oldestMs + this.lookbackMs) {
      progress.descending = false
      const key = this.recordKey(record)
      const cursorField = this.incremental.cursorField
      this.options.log(
        misorderNote({
          order: 'desc',
          label: this.options.label,
          cursorField,
          key,
          cursor: value,
          skewMs: valueMs - oldestMs,
        }),
      )
    }
    if (oldestMs === undefined || valueMs < oldestMs) progress.oldestMs = valueMs
  }

  private trackWith(record: Record<string, unknown>, value: CursorValue, valueMs: number) {
    const progress = this.progress
    if (progress.ascending) this.watchAscending(record, value, valueMs)
    if (progress.max === undefined || compareCursors(value, progress.max) > 0) {
      progress.max = value
      progress.maxMs = valueMs
    }
  }

  private watchAscending(record: Record<string, unknown>, value: CursorValue, valueMs: number) {
    const progress = this.progress
    const skewMs =
      progress.max === undefined ? 0 : lagFromMs(value, valueMs, progress.max, progress.maxMs ?? NaN)
    if (skewMs <= this.lookbackMs) {
      progress.unsettled.push({ cursor: value, ms: valueMs })
      return
    }
    progress.ascending = false
    progress.unsettled = []
    if (progress.checkpoint === 'given') progress.checkpoint = 'to take back'
    const cursorField = this.incremental.cursorField
    const key = this.recordKey(record)
    this.options.log(
      misorderNote({ order: 'asc', label: this.options.label, cursorField, key, cursor: value, skewMs }),
    )
  }

  private offBoundWith(
    record: Record<string, unknown>,
    value: CursorValue | null,
    valueMs: number,
    endMs: number,
  ) {
    const onEnd = value !== null && valueMs >= endMs
    if (this.onBound.size === 0 && !onEnd) return true
    const key = this.edgeKey(record)
    if (this.onBound.has(key)) return false
    if (onEnd) this.onNextBound.add(key)
    return true
  }

  private midReadCheckpoint() {
    if (!this.progress.ascending) return undefined
    this.settle()
    const safe = this.progress.safe
    if (safe === undefined || !this.advances(safe)) return undefined
    this.proposed = safe
    this.progress.checkpoint = 'given'
    return this.stateAt(safe)
  }

  private takeBackCheckpoint() {
    this.progress.checkpoint = 'none given'
    this.proposed = this.cursorAtReadStart
    return this.stateAt(this.cursorAtReadStart)
  }

  private settle() {
    const progress = this.progress
    const max = progress.max
    if (max === undefined || progress.unsettled.length === 0) return
    const maxMs = progress.maxMs ?? NaN
    const unsettled: UnsettledCursor[] = []
    for (const entry of progress.unsettled) {
      if (lagFromMs(entry.cursor, entry.ms, max, maxMs) <= this.lookbackMs) {
        unsettled.push(entry)
      } else if (progress.safe === undefined || compareCursors(entry.cursor, progress.safe) > 0) {
        progress.safe = entry.cursor
      }
    }
    progress.unsettled = unsettled
  }

  private advances(cursor: CursorValue) {
    if (this.proposed !== undefined) return compareCursors(cursor, this.proposed) > 0
    return this.savedFloor === undefined || compareCursors(cursor, this.savedFloor) >= 0
  }

  private cursorOf(record: Record<string, unknown>) {
    const value = record[this.incremental.cursorField] ?? record[this.normalizedCursorField] ?? null
    return value as CursorValue | null
  }

  private recordKey(record: Record<string, unknown>) {
    const { primaryKey, partition } = this.options
    const own = primaryKey.filter((column) => !(column in partition))
    const columns = own.length > 0 ? own : primaryKey
    return `#${columns.map((column) => String(record[column])).join('/')}`
  }

  private edgeKey(record: Record<string, unknown>) {
    const cursor = record[this.incremental.cursorField]
    return JSON.stringify([...this.options.primaryKey.map((key) => record[key]), cursor])
  }
}
