import type {
  ColumnType,
  LandedNames,
  SchemaEvolution,
  ShapeChange,
  SnapshotFrom,
  StreamLayout,
  StreamSchema,
} from '@etlo/connector-sdk'
import type { DeleteHandling, WriteMode } from '../shared/types.ts'
import type { ColumnBatch } from './column-batch.ts'
import type { WidenedColumn } from './trace.ts'

export const WRITE_MODES: readonly WriteMode[] = ['overwrite', 'merge', 'append', 'append_history']

export const DELETE_HANDLINGS: readonly DeleteHandling[] = ['remove', 'mark']

export type TypedRecord = Record<string, unknown>

export type ChildRows = Record<string, TypedRecord[]>

export type PartitionColumns = Record<string, string | number | boolean>

export type SnapshotReader = 'the runtime' | 'the connector'

export interface ScheduledSnapshots {
  everyDays: number | 'never'
  readBy: SnapshotReader
}

export interface OpenOptions {
  namespace: string
  mode: WriteMode
  deletes: DeleteHandling
  fullRead: boolean
  onShapeChange: ShapeChange
  scheduledSnapshots: ScheduledSnapshots
  cursorColumn?: string
  evolvesColumns?: boolean
}

export interface BatchLimits {
  maxBytes: number
  maxRecords: number
}

export interface Destination {
  batchHint?: BatchLimits
  state: StateStore
  openStream(layout: StreamLayout, options: OpenOptions): Promise<StreamWriter>
  commitSource(namespace: string, writers: StreamWriter[], checkpoint: SourceCheckpoint | null): Promise<void>
  close(): Promise<void>
}

export interface UnfinishedRead {
  state: unknown
}

export type ScheduledSnapshot = 'not due' | 'first read' | { note: string }

export interface StreamWriter {
  readonly rebuilt: boolean
  readonly readAgainBecause: string | null
  readonly unfinishedRead: UnfinishedRead | null
  readonly scheduledSnapshot: ScheduledSnapshot
  readonly tablesMode: WriteMode
  readonly touchedTables: readonly string[]
  readonly layout: StreamLayout
  readonly evolvedColumns: Readonly<Record<string, ColumnType>>
  storedColumns(table: string): [string, ColumnType][]
  evolveSchema(changes: SchemaEvolution): Promise<WidenedColumn[]>
  write(batch: TypedRecord[], children?: ChildRows[]): Promise<void>
  writeColumns(batches: readonly ColumnBatch[]): Promise<void>
  skip(partition?: PartitionColumns): void
  retain(partitions: PartitionColumns[]): void
  startSnapshot(from: SnapshotFrom): Promise<void>
  endSnapshot(): void
  commit(state?: unknown): Promise<void>
  complete(): Promise<string[]>
  abort(error: unknown): Promise<void>
}

export interface SourceCheckpoint {
  state: unknown
}

export interface StateStore {
  get(namespace: string, stream: string): Promise<unknown>
  sourceState(namespace: string): Promise<unknown>
  put(namespace: string, stream: string, state: unknown): Promise<void>
  clear(namespace: string, stream: string): Promise<void>
  resync(namespace: string, streams: readonly string[]): Promise<void>
  forget(namespace: string): Promise<void>
  landedNames(namespace: string): Promise<LandedNames[]>
  keepNames(namespace: string, streams: StreamSchema[]): Promise<void>
}

export const keptAfterSkip = (stream: string) =>
  `${stream}: the read skipped the whole stream (or partitions it couldn't list), so the table stays as the last ` +
  `complete sync left it and the rows read this time were discarded. The connector log says what was skipped and why.`

function skippedList(skipped: SkippedParts) {
  const parts = [
    ...(skipped.unlisted ? ["the whole stream or partitions it couldn't list"] : []),
    ...skipped.partitions.map((partition) =>
      Object.entries(partition)
        .map(([column, value]) => `${column} ${String(value)}`)
        .join(' and '),
    ),
  ]
  return parts.join(', ')
}

export function switchWaits(stream: string, from: WriteMode, to: WriteMode, skipped: SkippedParts) {
  return (
    `${stream}: the switch to ${to} mode waits, since the read skipped ${skippedList(skipped)}, whose rows a table ` +
    `rebuilt in ${to} mode couldn't keep. What it read landed in ${from} mode, as the table is built now. The ` +
    `switch happens once a read skips nothing: fix what made it skip (the connector log says why), or remove the ` +
    `value from the source's settings.`
  )
}

export interface SkippedParts {
  partitions: PartitionColumns[]
  unlisted: boolean
}

export const keptColumnType = (table: string, column: string, declared: ColumnType, stored: ColumnType) =>
  `${table}.${column}: the connector now declares ${declared}, but the table holds the column as ${stored} from ` +
  `an earlier sync, so a value that isn't ${stored} is stored as NULL and listed in _sync_errors. To store it as ` +
  `${declared}, sync the stream once in overwrite mode, which rebuilds its tables.`

export const evolvedColumnWidened = (table: string, column: string, from: ColumnType, to: ColumnType) =>
  `${table}.${column}: widened evolved column from ${from} to ${to}.`

export const evolvedColumnCapReached = (table: string, max: number, extraColumn: string) =>
  `${table}: reached the ${max}-column limit for evolved columns; additional fields are stored in ${extraColumn}.`

interface ChangedType {
  column: string
  from: string
  to: string
}

export type ShapeChanged =
  | { kind: 'types'; changed: ChangedType[] }
  | { kind: 'key'; from: readonly string[]; to: readonly string[] }

const listed = (key: readonly string[]) => `(${key.join(', ')})`

function whatChanged(change: ShapeChanged) {
  if (change.kind === 'key') {
    if (change.to.length === 0) return `the primary key ${listed(change.from)} was dropped`
    if (change.from.length === 0) return `the primary key ${listed(change.to)} was added`
    return `the primary key changed from ${listed(change.from)} to ${listed(change.to)}`
  }
  const [only, ...more] = change.changed
  if (only && more.length === 0) return `the column ${only.column} changed from ${only.from} to ${only.to}`
  const each = change.changed.map(({ column, from, to }) => `${column} (from ${from} to ${to})`)
  return `the columns ${each.join(', ')} changed type`
}

export function readAgain(stream: string, change: ShapeChanged) {
  const how =
    change.kind === 'key' && change.to.length === 0
      ? 'so from now on the stream is read whole on every sync and replaces its table'
      : 'so the stream is read again whole into a table of its new shape'
  return `${stream}: ${whatChanged(change)}, ${how}. The table keeps its rows until that read completes.`
}

export function keyChangeWaits(stream: string, change: ShapeChanged, skipped: SkippedParts) {
  return (
    `${stream}: ${whatChanged(change)}, so its tables are built on a new key, but the read skipped ` +
    `${skippedList(skipped)}, whose rows can't be carried onto it. The tables keep what the last complete sync ` +
    `left, and the rows read this time were discarded. The new key lands once a read skips nothing: fix what made ` +
    `it skip (the connector log says why), or remove the value from the source's settings.`
  )
}

const DAY_MS = 24 * 60 * 60 * 1000

const days = (count: number) => `${count} ${count === 1 ? 'day' : 'days'}`

export function snapshotDue(stream: string, everyDays: number, sinceMs: number | 'never') {
  const why =
    sinceMs === 'never'
      ? `it is read in full every ${days(everyDays)} and no full read of it has completed yet`
      : `its last full read completed ${days(Math.floor(sinceMs / DAY_MS))} ago and it is read in full every ${days(everyDays)}`
  return (
    `${stream}: read in full, as ${why}, so rows no longer in the source are marked deleted and rows the cursor ` +
    `missed are read again.`
  )
}

export const resyncDue = (stream: string) =>
  `${stream}: read in full from its start, as a resync was asked, so rows no longer in the source are marked ` +
  `deleted and records before its cursor are read again.`

export const resyncDueMarkingNothing = (stream: string) =>
  `${stream}: read in full from its start, as a resync was asked, so records before its cursor are read again.`

export const snapshotAgeDue = (everyDays: number, sinceMs: number) => sinceMs >= everyDays * DAY_MS

export const resumedWithoutSeenKeys = (stream: string) =>
  `${stream}: read again by snapshot from where an earlier sync stopped, but the keys that sync read weren't kept, ` +
  `so no row was marked deleted this time. Rows deleted in the source are marked once the table is next read ` +
  `whole from the start: take it out of the source's tables and add it back to read it so now.`

export function emptyReadKept(stream: string, rows: number, deletes: DeleteHandling = 'mark') {
  const action = deletes === 'remove' ? 'removed' : 'marked deleted'
  return (
    `${stream}: the full read returned no live records, so none of the table's ${rows.toLocaleString()} rows ` +
    `were ${action}. Check that the token can still see this data (its scopes) and the stream's filters. If the ` +
    `source really is empty now, the rows are ${action} once a read returns at least one live record.`
  )
}

export {
  ACTIVE_COLUMN,
  DELETED_COLUMN,
  ERRORS_COLUMN,
  SYNCED_AT_COLUMN,
  VALID_FROM_COLUMN,
  VALID_TO_COLUMN,
} from '../db/warehouse.ts'

export const scheduledSnapshotsOf = (
  { snapshotEveryDays }: StreamSchema,
  readBy: SnapshotReader,
): ScheduledSnapshots => ({ everyDays: snapshotEveryDays ?? 'never', readBy })
