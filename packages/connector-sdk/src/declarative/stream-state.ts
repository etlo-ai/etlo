import { pendingJobOnly, type PendingExportJob } from './export-job.ts'
import type { CursorState } from './partition-cursor.ts'
import type { Partition } from '../connector.ts'
import { partitionKey } from './partitions.ts'

export type PartitionState = CursorState & { pendingJob?: PendingExportJob }

export interface SavedCheckpointState {
  partitions: Record<string, PartitionState>
  parent?: unknown
  retry?: Partition[]
}

export interface ReadOutcome {
  read: Partition[]
  changedOnly: boolean
  parentAfter?: unknown
  parentSkipped: boolean
  skippedPartitions: Partition[]
}

export class CheckpointState {
  private readonly cursors: Record<string, PartitionState>
  private readonly parentBefore: unknown
  private readonly retryBefore: Partition[]
  private readonly overwrite: boolean

  constructor(saved: unknown, options: { overwrite?: true } = {}) {
    const value = saved as Partial<SavedCheckpointState> | null | undefined
    this.cursors = { ...value?.partitions }
    this.parentBefore = value?.parent
    this.retryBefore = value?.retry ?? []
    this.overwrite = options.overwrite === true
  }

  get parent() {
    return this.parentBefore
  }

  get retries(): Partition[] {
    return this.retryBefore
  }

  hasCursor() {
    return Object.values(this.cursors).some((state) => state.cursor !== undefined)
  }

  savedOf(partition: Partition): PartitionState {
    return this.cursors[partitionKey(partition)] ?? {}
  }

  commit(partition: Partition, saved: PartitionState): SavedCheckpointState {
    const key = partitionKey(partition)
    const next = this.overwrite ? pendingJobOnly(saved) : saved
    if (Object.keys(next).length === 0) delete this.cursors[key]
    else this.cursors[key] = next
    return this.stateOf({ ...this.cursors }, this.parentBefore, this.retryBefore)
  }

  final(outcome: ReadOutcome): SavedCheckpointState | undefined {
    if (outcome.changedOnly) {
      const parent = outcome.parentSkipped ? this.parentBefore : outcome.parentAfter
      return this.stateOf(this.cursors, parent, outcome.skippedPartitions)
    }
    const kept = outcome.parentSkipped ? this.cursors : this.cursorsOf(outcome.read)
    return Object.keys(kept).length > 0 ? this.stateOf(kept, undefined, []) : undefined
  }

  private cursorsOf(partitions: Partition[]) {
    const kept: Record<string, PartitionState> = {}
    for (const partition of partitions) {
      const key = partitionKey(partition)
      const cursor = this.cursors[key]
      if (cursor) kept[key] = cursor
    }
    return kept
  }

  private stateOf(
    partitions: Record<string, PartitionState>,
    parent: unknown,
    retry: Partition[],
  ): SavedCheckpointState {
    const state: SavedCheckpointState = { partitions }
    if (parent !== undefined) state.parent = parent
    if (retry.length > 0) state.retry = retry
    return state
  }
}
