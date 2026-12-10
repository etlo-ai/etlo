import {
  ResponseSkipped,
  StreamSkipped,
  type ConnectorContext,
  type FieldOption,
  type Partition,
  type ReadMessage,
  type ResponseShape,
  type SchemaEvolution,
  type StreamExpectations,
} from '../connector.ts'
import type { CursorMessage, ExportCheckpoint } from './export-job.ts'
import { isPartitionValue } from './page-records.ts'
import type { CursorValue, PartitionCursor, ReadBounds } from './partition-cursor.ts'
import { describePartition, partitionKey, partitionLabel } from './partitions.ts'
import type { LookupChoice } from './record-mapper.ts'
import type { RecordWindow } from './request-builder.ts'
import type { SchemaDrift } from './schema-drift.ts'
import type { StreamSpec } from './spec.ts'
import type { PartitionState, CheckpointState } from './stream-state.ts'

interface IncrementalRead {
  since: CursorValue | undefined
  cursor: PartitionCursor
  bounds: ReadBounds
  window: RecordWindow
  nowMs: number
}

export interface PageReadOptions {
  read?: IncrementalRead
  exportCheckpoint?: ExportCheckpoint
  tombstoneParams?: Record<string, string>
  collect?: (records: unknown[]) => void
  lookups: LookupChoice
  stopAfterPages?: number
  stats?: ReadStats
  drift?: SchemaDrift
  shape?: ResponseShape
}

export type PartitionReadOptions = Omit<PageReadOptions, 'read' | 'exportCheckpoint'> & {
  saved: PartitionState
}

export interface ReadStats {
  windows: number
  restarts: number
  lookupBatches: number
  tombstones: number
}

export interface RecordsMessage {
  type: 'records'
  records: Record<string, unknown>[]
}

export type SchemaMessage = { type: 'schema' } & SchemaEvolution

export type PageMessage = RecordsMessage | SchemaMessage | CursorMessage

export type PageSource = AsyncGenerator<unknown[], void, undefined>

export interface ParentCoverage {
  complete: boolean
  skipped: boolean
  parentState?: unknown
}

export interface LoadedOptions extends ParentCoverage {
  options: FieldOption[]
}

export interface ResolvedPartitions extends Omit<ParentCoverage, 'complete'> {
  partitions: Partition[]
}

export type ParentView = (records: unknown[], partition: Partition) => void

export interface RowCapture {
  add: (records: unknown[], partition: Partition) => void
  done: (skipped: boolean) => void
}

export interface StreamRead {
  stream: StreamSpec
  state: CheckpointState
  stats: ReadStats
  drift: SchemaDrift | undefined
  capture: RowCapture | null
  parentView: ParentView | undefined
  pages: number
  records: number
  expected: StreamExpectations | undefined
  full: boolean
  skipped: boolean
  skippedPartitions: Partition[]
  overwrite?: true
}

export class PageLimitError extends Error {}

export class SkipAfterPagesError extends Error {
  constructor(
    label: string,
    pages: number,
    readonly skip: ResponseSkipped,
  ) {
    super(
      `${label}: ${skip.message}, after ${pages} page(s) were read. Skipping now would keep only part of it, ` +
        'so the sync fails instead; try again later.',
      { cause: skip },
    )
  }
}

export function skipAfterPages(error: unknown, label: string, pagesRead: number) {
  return pagesRead > 0 && error instanceof ResponseSkipped
    ? new SkipAfterPagesError(label, pagesRead, error)
    : error
}

export function logSkip(ctx: ConnectorContext, label: string, error: unknown) {
  if (!(error instanceof ResponseSkipped)) return false
  ctx.log(`${label}: skipped: ${error.message}`)
  return true
}

export function skipLabel(stream: StreamSpec, partition: Partition, error: unknown) {
  return error instanceof StreamSkipped ? `streams.${stream.name}` : partitionLabel(stream, partition)
}

export function labelOr(label: unknown, fallback: string) {
  return isPartitionValue(label) ? String(label) : fallback
}

const counted = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`

export function statsLine(label: string, stats: ReadStats) {
  const parts: string[] = []
  if (stats.windows > 0) parts.push(counted(stats.windows, 'window', 'windows'))
  if (stats.restarts > 0) parts.push(counted(stats.restarts, 'keyset restart', 'keyset restarts'))
  if (stats.lookupBatches > 0) parts.push(counted(stats.lookupBatches, 'lookup batch', 'lookup batches'))
  if (stats.tombstones > 0) parts.push(counted(stats.tombstones, 'tombstone', 'tombstones'))
  return parts.length > 0 ? `${label}: read ${parts.join(', ')}` : null
}

export function withRetries(partitions: Partition[], retries: Partition[]): Partition[] {
  const keys = new Set(partitions.map(partitionKey))
  const added = retries.filter((partition) => !keys.has(partitionKey(partition)))
  return added.length > 0 ? [...partitions, ...added] : partitions
}

export function recordsCollector(read: StreamRead, partition: Partition) {
  const { capture, parentView } = read
  if (!capture && !parentView) return undefined
  return (records: unknown[]) => {
    capture?.add(records, partition)
    parentView?.(records, partition)
  }
}

export function skippedPart(partition: Partition): ReadMessage {
  if (Object.keys(partition).length === 0) return { type: 'skipped' }
  return { type: 'skipped', partition }
}

export function inPartition(error: unknown, stream: StreamSpec, partition: Partition) {
  const named = Object.keys(partition).length > 0
  if (named && error instanceof Error && !error.message.startsWith('streams.')) {
    try {
      error.message = `streams.${stream.name} (${describePartition(partition)}): ${error.message}`
    } catch {
      // Bun: a DOMException, as an aborted read throws, has a read-only message.
    }
  }
  return error
}
