import { parentFailedMessage } from '@etlo/connector-sdk'
import { leftOutStreams, type StreamRecord } from '../db/meta/index.ts'
import type { FailureKind, SourceDef, StreamStats } from '../shared/types.ts'
import { landedTableOf } from '../shared/warehouse-names.ts'

type StreamHealth = 'new' | 'fresh' | 'behind' | 'needs_you' | 'off'

const isFailing = (health: StreamHealth) => health === 'behind' || health === 'needs_you'

export interface SourceStream {
  stream: string
  health: StreamHealth
  error?: string
  failure?: FailureKind
  fixable: boolean
}

export interface FixOptions {
  editable: boolean
}

export function sourceStreams(
  source: SourceDef,
  records: StreamRecord[],
  lastRun: StreamStats[],
  options: FixOptions,
): SourceStream[] {
  const off = Object.entries(source.streams ?? {})
    .filter(([, config]) => config.enabled === false)
    .map(([name]) => name)
  const healths = new StreamHealths(records, lastRun, new Set(off), options)
  const reached = lastRun.length > 0 ? lastRun.map((stats) => stats.stream) : records.map((r) => r.stream)
  const names = new Set([...reached, ...leftOutStreams(records), ...off])
  return [...names].map((name) => healths.of(name))
}

class StreamHealths {
  private readonly records: Map<string, StreamRecord>
  private readonly skipErrors: Map<string, string>
  private readonly known = new Map<string, SourceStream>()

  constructor(
    records: StreamRecord[],
    lastRun: StreamStats[],
    private readonly off: ReadonlySet<string>,
    private readonly options: FixOptions,
  ) {
    this.records = new Map(records.map((record) => [record.stream, record]))
    this.skipErrors = new Map(
      lastRun.flatMap(({ stream, status, error }) =>
        status === 'skipped' && error ? [[stream, error]] : [],
      ),
    )
  }

  of(stream: string): SourceStream {
    const known = this.known.get(stream)
    if (known) return known
    this.known.set(stream, { stream, health: 'behind', fixable: false })
    const health = this.healthOf(stream)
    const worked = { ...health, fixable: this.fixable(health) }
    this.known.set(stream, worked)
    return worked
  }

  private fixable({ stream, health, error, failure }: Omit<SourceStream, 'fixable'>) {
    if (!isFailing(health) || error === undefined || failure === 'sign_in') return false
    if (this.records.get(stream)?.skippedUnder) return false
    return failure === 'repair' || this.options.editable
  }

  private healthOf(stream: string): Omit<SourceStream, 'fixable'> {
    if (this.off.has(stream)) return { stream, health: 'off' }
    const record = this.records.get(stream)
    if (!record) return { stream, health: 'new' }
    const why = {
      ...(record.lastError === null ? {} : { error: record.lastError }),
      ...(record.lastFailure === null ? {} : { failure: record.lastFailure }),
    }
    if (record.heldOut) return { stream, health: 'needs_you', ...why }
    if (record.skippedUnder !== null) {
      const parent = this.of(record.skippedUnder)
      const error = this.skipErrors.get(stream) ?? this.skipErrorUnder(stream, parent)
      const health = parent.health === 'needs_you' ? 'needs_you' : 'behind'
      return { stream, health, ...(error ? { error } : {}) }
    }
    if (record.failuresInRow > 0) return { stream, health: 'behind', ...why }
    return { stream, health: 'fresh' }
  }

  private skipErrorUnder(stream: string, parent: SourceStream) {
    return parent.error === undefined ? undefined : parentFailedMessage(stream, parent.stream, parent.error)
  }
}

export function tableStream(sourceId: string, streams: string[], table: string) {
  const name = table.startsWith(`${sourceId}.`) ? table.slice(sourceId.length + 1) : table
  const base = landedTableOf(name)
  const owners = streams.filter((stream) => base === stream || base.startsWith(`${stream}_`))
  return owners.sort((a, b) => b.length - a.length)[0] ?? null
}
