export type SnapshotDays = number | 'off'

export const SNAPSHOT_DAYS_BY_DEFAULT = 7

export const isSnapshotDays = (value: unknown): value is SnapshotDays =>
  value === 'off' || (typeof value === 'number' && Number.isInteger(value) && value > 0)

export const snapshotDaysFrom = (value: unknown): SnapshotDays =>
  isSnapshotDays(value) ? value : SNAPSHOT_DAYS_BY_DEFAULT
