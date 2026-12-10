import type { CopyRow } from './copy-text.ts'
import { quotedLiteral, resumedAt, type KeyedRead, type SnapshotCheckpoint } from './snapshot.ts'
import type { CursorType, TableCursor } from './tables.ts'

export interface CursorCheckpoint {
  read: 'cursor'
  cursorField: string
  type: CursorType
  cursor: string | null
}

interface FirstSnapshotCheckpoint extends SnapshotCheckpoint {
  since: CursorCheckpoint
}

export type IncrementalStart =
  | { from: 'cursor'; checkpoint: CursorCheckpoint }
  | { from: 'first snapshot'; checkpoint: FirstSnapshotCheckpoint }
  | { from: 'nothing' }

export interface CursorSelection {
  columns: readonly string[]
  from: string
  cursor: string
  key: readonly string[]
}

const INTEGER_LOOKBACK = 1000

const SMALLEST_INT8 = "'-9223372036854775808'::int8"

const integerLookedBack = (cursor: string) =>
  `greatest(${cursor}::int8, ${SMALLEST_INT8} + ${INTEGER_LOOKBACK}) - ${INTEGER_LOOKBACK}`

const timeLookedBack = (type: string) => (cursor: string) => `${cursor}::${type} - interval '10 minutes'`

const LOOKED_BACK: Record<CursorType, (cursor: string) => string> = {
  int2: integerLookedBack,
  int4: integerLookedBack,
  int8: integerLookedBack,
  timestamp: timeLookedBack('timestamp'),
  timestamptz: timeLookedBack('timestamptz'),
}

function cursorAt(cursor: TableCursor, state: unknown): CursorCheckpoint | null {
  if (typeof state !== 'object' || state === null) return null
  const saved = state as Partial<Record<keyof CursorCheckpoint, unknown>>
  if (saved.read !== 'cursor' || saved.cursorField !== cursor.source || saved.type !== cursor.type) {
    return null
  }
  if (saved.cursor !== null && typeof saved.cursor !== 'string') return null
  return { read: 'cursor', cursorField: cursor.source, type: cursor.type, cursor: saved.cursor }
}

export function incrementalStart(cursor: TableCursor, read: KeyedRead, state: unknown): IncrementalStart {
  const resumed = cursorAt(cursor, state)
  if (resumed) return { from: 'cursor', checkpoint: resumed }
  const snapshot = resumedAt(read, state)
  const since = cursorAt(cursor, (state as { since?: unknown } | null)?.since)
  if (snapshot && since) return { from: 'first snapshot', checkpoint: { ...snapshot, since } }
  return { from: 'nothing' }
}

export const cursorBefore = (cursor: TableCursor, value: string | null): CursorCheckpoint => ({
  read: 'cursor',
  cursorField: cursor.source,
  type: cursor.type,
  cursor: value,
})

export function cursorStatement(selection: CursorSelection, { type, cursor }: CursorCheckpoint) {
  const past =
    cursor === null
      ? `${selection.cursor} is not null`
      : `${selection.cursor} >= ${LOOKED_BACK[type](quotedLiteral(cursor))}`
  const order = [selection.cursor, ...selection.key].join(', ')
  return `select ${selection.columns.join(', ')} from ${selection.from} where ${past} order by ${order}`
}

export function cursorAfter(
  cursor: TableCursor,
  read: CursorCheckpoint,
  last: CopyRow | undefined,
): CursorCheckpoint | null {
  const value = last?.[cursor.position]
  return value === null || value === undefined ? null : { ...read, cursor: value }
}
