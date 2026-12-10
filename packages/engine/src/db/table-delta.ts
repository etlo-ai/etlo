export type PartitionTouch =
  | { kind: 'dates'; dateType: 'date' | 'timestamp'; dates: string[] }
  | { kind: 'all' }

export type TableDelta =
  | {
      kind: 'incremental'
      changedColumns: 'all' | string[]
      partitions: Record<string, PartitionTouch>
    }
  | { kind: 'full' }

export const FULL_DELTA: TableDelta = { kind: 'full' }

export const MAX_TRACKED_PARTITIONS = 64

export interface SavedColumnDigest {
  columns: string[]
  digest: string
}

export interface ModelBuildState {
  model: string
  definitionKey: string
  depRevisions: Record<string, number>
  columnDigests: Record<string, SavedColumnDigest>
}

export interface IncrementalPublishStats {
  oldRowCount: number
  oldDigest: string
  newRowCount: number
  newDigest: string
}

export type IncrementalPublishResult =
  | ({ kind: 'published' } & IncrementalPublishStats)
  | { kind: 'schema-mismatch' }

export type TableDeltaRecorder = (table: string, delta: TableDelta) => void

function mergeChangedColumns(left: 'all' | string[], right: 'all' | string[]): 'all' | string[] {
  if (left === 'all' || right === 'all') return 'all'
  return [...new Set([...left, ...right])].sort()
}

function mergePartitionTouch(
  left: PartitionTouch | undefined,
  right: PartitionTouch | undefined,
): PartitionTouch {
  if (!left || !right || left.kind === 'all' || right.kind === 'all') return { kind: 'all' }
  const dates = [...new Set([...left.dates, ...right.dates])].sort()
  if (dates.length > MAX_TRACKED_PARTITIONS) return { kind: 'all' }
  const dateType = left.dateType === 'timestamp' || right.dateType === 'timestamp' ? 'timestamp' : 'date'
  return { kind: 'dates', dateType, dates }
}

export function mergeTableDelta(left: TableDelta, right: TableDelta): TableDelta {
  if (left.kind === 'full' || right.kind === 'full') return FULL_DELTA
  const columns = new Set([...Object.keys(left.partitions), ...Object.keys(right.partitions)])
  const partitions: Record<string, PartitionTouch> = {}
  for (const column of columns) {
    partitions[column] = mergePartitionTouch(left.partitions[column], right.partitions[column])
  }
  return {
    kind: 'incremental',
    changedColumns: mergeChangedColumns(left.changedColumns, right.changedColumns),
    partitions,
  }
}
