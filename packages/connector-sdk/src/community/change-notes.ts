import type { ColumnType } from '../connector.ts'
import type { ConnectorSpec } from '../declarative/spec.ts'

export interface DynamicTableSnapshot {
  columns: Record<string, ColumnType>
  dynamicColumns?: true
  template?: true
}

export type TableSnapshotEntry = Record<string, ColumnType> | DynamicTableSnapshot

export interface TableSnapshot {
  version: string
  tables: Record<string, TableSnapshotEntry>
}

export type ChangeNote = ConnectorSpec['changeNotes'][number]

export function majorVersion(version: string) {
  const match = /^(\d+)\.\d+\.\d+/.exec(version)
  return match ? Number(match[1]) : null
}

export const noteMajor = (note: ChangeNote) => Number.parseInt(note.version, 10)

export function changeNotesSince(spec: ConnectorSpec, version: string): ChangeNote[] {
  const was = majorVersion(version)
  const now = majorVersion(spec.version)
  if (was === null || now === null) return []
  const shown = spec.changeNotes.filter((note) => noteMajor(note) > was && noteMajor(note) <= now)
  return shown.toSorted((a, b) => noteMajor(a) - noteMajor(b))
}
