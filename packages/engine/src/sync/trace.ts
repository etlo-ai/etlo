import {
  redact,
  type ColumnType,
  type CallContext,
  type JsonType,
  type TraceEvent,
} from '@etlo/connector-sdk'
import type { StreamStats } from '../shared/types.ts'
import type { StreamProgress } from './stream-sync.ts'

export interface TimeSpent {
  requests: number
  requestMs: number
  retries: number
  waits: number
  waitMs: number
}

interface PartitionTrace extends TimeSpent {
  partition: string
}

interface DriftedColumn {
  column: string
  type: ColumnType
  sent: JsonType
}

export interface WidenedColumn {
  column: string
  from: ColumnType
  to: ColumnType
}

export interface StreamTrace extends StreamStats, TimeSpent {
  partitions: PartitionTrace[]
  otherPartitions?: TimeSpent
  unknownFields: string[]
  driftedColumns: DriftedColumn[]
  widenedColumns: WidenedColumn[]
}

interface EntryPlace {
  atMs: number
  stream: string | null
  partition: string | null
}

export type TraceEntry = EntryPlace &
  (
    | {
        type: 'request'
        method: string
        url: string
        status: number | null
        ms: number
        error?: string
      }
    | {
        type: 'page'
        url: string
        status: number | null
        ms: number
        error?: string
      }
    | { type: 'robots'; url: string }
    | { type: 'retry'; attempt: number; reason: string }
    | { type: 'wait'; reason: string; ms: number }
    | { type: 'position'; from?: string; to?: string }
    | { type: 'unknown_field'; field: string }
    | { type: 'type_drift'; column: string; columnType: ColumnType; sent: JsonType }
    | { type: 'column_widened'; column: string; from: ColumnType; to: ColumnType }
  )

export interface ThroughputSample extends StreamProgress {
  atMs: number
  stream: string
}

export interface SyncTrace {
  startedAt: string
  seconds: number
  streams: StreamTrace[]
  entries: TraceEntry[]
  omitted: number
  throughput: ThroughputSample[]
}

const HEAD_ENTRIES = 200
const TAIL_ENTRIES = 800
const MAX_PARTITIONS = 100
const MAX_SCHEMA_CHANGES = 100
const MAX_SAMPLES = 240
const FIRST_SAMPLE_GAP_MS = 1000
const MAX_TEXT = 300

const spentNothing = (): TimeSpent => ({ requests: 0, requestMs: 0, retries: 0, waits: 0, waitMs: 0 })

const spent = (time: TimeSpent) => time.requestMs + time.waitMs

type PositionEvent = Extract<TraceEvent, { type: 'position' }>
type SchemaEvent = Extract<TraceEvent, { type: 'unknown_field' | 'type_drift' | 'column_widened' }>
type RequestEvent = Extract<TraceEvent, { type: 'request' | 'page' }>

type UnplacedEntry = TraceEntry extends infer Entry
  ? Entry extends unknown
    ? Omit<Entry, keyof EntryPlace>
    : never
  : never

function traceUrl(url: string) {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return url.replace(/[?#].*$/, '')
  }
}

function positionLabel(event: PositionEvent, stream: string | null) {
  const values = Object.entries(event.partition)
    .map(([name, value]) => `${name}=${value}`)
    .join(', ')
  if (event.stream === stream) return values === '' ? null : values
  const parent = `parent ${event.stream}`
  return values === '' ? parent : `${parent}: ${values}`
}

class HeadAndTail<T> {
  private readonly first: T[] = []
  private readonly last: T[] = []
  private next = 0
  dropped = 0

  constructor(
    private readonly head: number,
    private readonly tail: number,
  ) {}

  add(item: T) {
    if (this.first.length < this.head) {
      this.first.push(item)
      return
    }
    if (this.last.length < this.tail) {
      this.last.push(item)
      return
    }
    this.last[this.next] = item
    this.next = (this.next + 1) % this.tail
    this.dropped++
  }

  items() {
    return [...this.first, ...this.last.slice(this.next), ...this.last.slice(0, this.next)]
  }
}

interface CurrentStream {
  trace: StreamTrace
  partitions: Map<string, PartitionTrace>
  partition: { label: string; time: TimeSpent } | null
  latest: { sample: ThroughputSample; kept: boolean } | null
}

export class TraceRecorder {
  private readonly startedAt = new Date()
  private readonly startedMs = performance.now()
  private readonly entries = new HeadAndTail<TraceEntry>(HEAD_ENTRIES, TAIL_ENTRIES)
  private readonly streams: StreamTrace[] = []
  private current: CurrentStream | null = null
  private samples: ThroughputSample[] = []
  private sampleGapMs = FIRST_SAMPLE_GAP_MS
  private lastSampleMs = -Infinity
  private secrets: Record<string, string> = {}

  attach(ctx: CallContext): CallContext {
    this.secrets = ctx.secrets
    return { ...ctx, trace: (event) => this.record(event) }
  }

  streamStarted(stream: string) {
    const trace: StreamTrace = {
      stream,
      status: 'stopped',
      records: 0,
      pages: 0,
      seconds: 0,
      ...spentNothing(),
      partitions: [],
      unknownFields: [],
      driftedColumns: [],
      widenedColumns: [],
    }
    this.streams.push(trace)
    this.current = { trace, partitions: new Map(), partition: null, latest: null }
  }

  progress(progress: StreamProgress) {
    const current = this.current
    if (!current) return
    const atMs = this.elapsedMs()
    const sample = { atMs, stream: current.trace.stream, ...progress }
    const due = current.latest === null || atMs - this.lastSampleMs >= this.sampleGapMs
    current.latest = { sample, kept: due }
    if (due) this.keepSample(sample)
  }

  streamEnded(stats: StreamStats) {
    const current = this.current
    if (!current) return
    Object.assign(current.trace, stats)
    if (current.latest && !current.latest.kept) this.keepSample(current.latest.sample)
    this.current = null
  }

  finish(): SyncTrace {
    const streams = this.streams.map((stream) => ({
      ...stream,
      partitions: [...stream.partitions].sort((a, b) => spent(b) - spent(a)),
    }))
    return {
      startedAt: this.startedAt.toISOString(),
      seconds: Math.round(this.elapsedMs() / 100) / 10,
      streams,
      entries: this.entries.items(),
      omitted: this.entries.dropped,
      throughput: this.samples,
    }
  }

  private request(event: RequestEvent) {
    const { status, ms } = event
    this.charge((time) => {
      time.requests++
      time.requestMs += ms
    })
    const url = this.mask(traceUrl(event.url))
    const error = event.error === undefined ? {} : { error: this.mask(event.error) }
    if (event.type === 'page') return this.add({ type: 'page', url, status, ms, ...error })
    this.add({ type: 'request', method: event.method, url, status, ms, ...error })
  }

  private record(event: TraceEvent) {
    if (event.type === 'request' || event.type === 'page') return this.request(event)
    if (event.type === 'position') return this.moveTo(event)
    if (event.type === 'robots') return this.add({ type: 'robots', url: this.mask(traceUrl(event.url)) })
    if (event.type === 'unknown_field' || event.type === 'type_drift' || event.type === 'column_widened') {
      return this.schemaChanged(event)
    }
    if (event.type === 'retry') {
      this.charge((time) => time.retries++)
      return this.add({ type: 'retry', attempt: event.attempt, reason: this.mask(event.reason) })
    }
    if (event.type !== 'wait') return
    const ms = Math.round(event.ms)
    this.charge((time) => {
      time.waits++
      time.waitMs += ms
    })
    this.add({ type: 'wait', reason: this.mask(event.reason), ms })
  }

  private moveTo(event: PositionEvent) {
    const current = this.current
    const raw = positionLabel(event, current?.trace.stream ?? null)
    const label = raw === null ? null : this.mask(raw)
    if (current) current.partition = label === null ? null : this.partitionTime(current, label)
    const bounds = { ...(event.from ? { from: event.from } : {}), ...(event.to ? { to: event.to } : {}) }
    this.add({ type: 'position', ...bounds })
  }

  private schemaChanged(event: SchemaEvent) {
    const current = this.current?.trace
    const trace = current?.stream === event.stream ? current : undefined
    if (event.type === 'unknown_field') {
      const field = this.mask(event.field)
      const listed = trace?.unknownFields
      if (listed && !listed.includes(field) && listed.length < MAX_SCHEMA_CHANGES) listed.push(field)
      return this.add({ type: 'unknown_field', field })
    }
    if (event.type === 'column_widened') {
      const column = this.mask(event.column)
      const widened = { column, from: event.from, to: event.to }
      const listed = trace?.widenedColumns
      if (listed && listed.length < MAX_SCHEMA_CHANGES) listed.push(widened)
      return this.add({ type: 'column_widened', column, from: event.from, to: event.to })
    }
    const column = this.mask(event.column)
    const drifted = { column, type: event.columnType, sent: event.sent }
    const listed = trace?.driftedColumns
    const known = listed?.some((entry) => entry.column === column)
    if (listed && !known && listed.length < MAX_SCHEMA_CHANGES) listed.push(drifted)
    this.add({ type: 'type_drift', column, columnType: event.columnType, sent: event.sent })
  }

  private partitionTime(current: CurrentStream, label: string) {
    const known = current.partitions.get(label)
    if (known) return { label, time: known }
    if (current.partitions.size >= MAX_PARTITIONS) {
      current.trace.otherPartitions ??= spentNothing()
      return { label, time: current.trace.otherPartitions }
    }
    const partition: PartitionTrace = { partition: label, ...spentNothing() }
    current.partitions.set(label, partition)
    current.trace.partitions.push(partition)
    return { label, time: partition }
  }

  private charge(change: (time: TimeSpent) => void) {
    const current = this.current
    if (!current) return
    change(current.trace)
    if (current.partition) change(current.partition.time)
  }

  private add(entry: UnplacedEntry) {
    const place: EntryPlace = {
      atMs: this.elapsedMs(),
      stream: this.current?.trace.stream ?? null,
      partition: this.current?.partition?.label ?? null,
    }
    this.entries.add({ ...place, ...entry })
  }

  private keepSample(sample: ThroughputSample) {
    this.samples.push(sample)
    this.lastSampleMs = sample.atMs
    if (this.samples.length <= MAX_SAMPLES) return
    this.samples = this.samples.filter((_, i) => i % 2 === 1)
    this.sampleGapMs *= 2
  }

  private mask(text: string) {
    return redact(text, this.secrets).slice(0, MAX_TEXT)
  }

  private elapsedMs() {
    return Math.round(performance.now() - this.startedMs)
  }
}
