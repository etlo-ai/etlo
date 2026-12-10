import type { PartitionLeaves } from './partitions.ts'
import { parseWalPosition, type WalPosition } from './position.ts'

export type TableProgress =
  | { status: 'following' }
  | { status: 'snapshot'; checkpoint: unknown; partitions: PartitionLeaves | null }

export interface FollowedState {
  slot: string
  position: string
  tables: Record<string, TableProgress>
  lostSlot: string | null
  partitions: Record<string, PartitionLeaves>
}

function normalizedProgress(progress: TableProgress): TableProgress {
  if (progress.status !== 'snapshot') return progress
  return { status: 'snapshot', checkpoint: progress.checkpoint, partitions: progress.partitions ?? null }
}

export function savedState(saved: unknown, slot: string): FollowedState | null {
  if (typeof saved !== 'object' || saved === null) return null
  const state = saved as Partial<FollowedState>
  if (state.slot !== slot || typeof state.position !== 'string') return null
  if (typeof state.tables !== 'object' || state.tables === null) return null
  const lostSlot = typeof state.lostSlot === 'string' ? state.lostSlot : null
  const partitions =
    typeof state.partitions === 'object' && state.partitions !== null ? { ...state.partitions } : {}
  const tables = Object.fromEntries(
    Object.entries(state.tables).map(([name, progress]) => [name, normalizedProgress(progress)]),
  )
  return { slot, position: state.position, tables, lostSlot, partitions }
}

export const positionOf = (state: unknown) =>
  parseWalPosition(String((state as Partial<FollowedState> | null)?.position ?? '0/0'))

export const snapshotProgress = (checkpoint: unknown, partitions: PartitionLeaves | null): TableProgress => ({
  status: 'snapshot',
  checkpoint,
  partitions,
})

export function snapshotPartitionsFor(
  progress: Extract<TableProgress, { status: 'snapshot' }> | undefined,
  leaves: ReadonlyMap<string, PartitionLeaves>,
  name: string,
): PartitionLeaves | null {
  if (progress && progress.checkpoint !== null) return progress.partitions
  return leaves.get(name) ?? null
}

export function withSnapshotLeaves(
  partitions: Record<string, PartitionLeaves>,
  name: string,
  leaves: PartitionLeaves | null,
): Record<string, PartitionLeaves> {
  return leaves === null ? partitions : { ...partitions, [name]: leaves }
}

export class Acknowledged {
  private position: WalPosition
  private waiting: { at: WalPosition; resolve: () => void } | null = null

  constructor(from: WalPosition) {
    this.position = from
  }

  get at() {
    return this.position
  }

  heard(position: WalPosition) {
    if (position > this.position) this.position = position
    if (this.waiting && this.position >= this.waiting.at) {
      this.waiting.resolve()
      this.waiting = null
    }
  }

  async reached(position: WalPosition, signal: AbortSignal) {
    if (this.position >= position) return
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.waiting = { at: position, resolve }
    const aborted = () => reject(signal.reason)
    signal.addEventListener('abort', aborted, { once: true })
    try {
      await promise
    } finally {
      signal.removeEventListener('abort', aborted)
    }
  }
}
