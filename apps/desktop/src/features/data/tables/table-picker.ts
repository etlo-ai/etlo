import { fieldShown } from '@etlo/connector-sdk/shown-fields'
import { tableEntry, tableOfEntry } from '@etlo/connector-sdk/table-entries'
import {
  isSnapshotDays,
  SNAPSHOT_DAYS_BY_DEFAULT,
  snapshotDaysFrom,
  type SnapshotDays,
} from '@etlo/connector-sdk/snapshot-days'
import type { ConfigField } from '~/features/connectors/setup-progress'
import type { DatabaseTable, FormConnector, SourceTablesOutcome } from '~/lib/engine'
import { formatBytes, formatValue, plural } from '~/lib/format'

type Estimate = DatabaseTable['estimatedRows']

export type TablesLoad =
  | SourceTablesOutcome
  | { status: 'locked' }
  | { status: 'loading' }
  | { status: 'unconfirmed'; hosts: string[] }

export interface SchemaGroup {
  schema: string
  tables: DatabaseTable[]
  missing: string[]
}

const DEFAULT_SCHEMA = 'public'

export const tableName = ({ schema, name }: Pick<DatabaseTable, 'schema' | 'name'>) =>
  tableEntry({ schema, name })

const schemaOf = (entry: string) => tableOfEntry(entry, '').schema

const bySchema = (a: string, b: string) =>
  Number(b === DEFAULT_SCHEMA) - Number(a === DEFAULT_SCHEMA) || a.localeCompare(b)

export function shownTables(
  tables: DatabaseTable[],
  picked: readonly string[],
  search: string,
): SchemaGroup[] {
  const needle = search.trim().toLowerCase()
  const matches = (name: string) => name.toLowerCase().includes(needle)
  const listed = new Set(tables.map(tableName))
  const groups = new Map<string, SchemaGroup>()
  const groupOf = (schema: string) => {
    const known = groups.get(schema)
    if (known) return known
    const group: SchemaGroup = { schema, tables: [], missing: [] }
    groups.set(schema, group)
    return group
  }
  for (const table of tables) if (matches(tableName(table))) groupOf(table.schema).tables.push(table)
  for (const name of picked) {
    if (!listed.has(name) && matches(name)) groupOf(schemaOf(name)).missing.push(name)
  }
  return [...groups.values()].sort((a, b) => bySchema(a.schema, b.schema))
}

export function toggledTable(picked: readonly string[], table: DatabaseTable, checked: boolean) {
  const name = tableName(table)
  const others = picked.filter((other) => other !== name)
  return checked && table.readable ? [...others, name] : others
}

export function rowsLabel(rows: Estimate) {
  if (rows === 'unknown') return 'rows unknown'
  if (rows === 0) return 'no rows'
  return `≈${formatValue(rows, { compact: true })} ${rows === 1 ? 'row' : 'rows'}`
}

export function sizeLabel(bytes: Estimate) {
  if (bytes === 'unknown') return null
  if (bytes === 0) return 'empty'
  return formatBytes(bytes)
}

export function pickedLabel(picked: readonly string[], tables: DatabaseTable[]) {
  if (picked.length === 0) return 'Tick the tables to sync.'
  return `${picked.length} of ${plural(tables.length, 'table')} ${picked.length === 1 ? 'syncs' : 'sync'}.`
}

const holdsValue = (value: unknown) => value !== undefined && value !== null && String(value).trim() !== ''

export function connectionTyped(fields: ConfigField[], typed: Record<string, unknown>) {
  const shown = fieldShown(fields, (field) => String(typed[field.key] ?? field.choices?.[0]?.value ?? ''))
  return fields.every(
    (field) => !field.required || !shown(field) || field.type === 'tables' || holdsValue(typed[field.key]),
  )
}

export const savedTables = (value: unknown) => (Array.isArray(value) ? value.map(String) : [])

export function tablesChanged(saved: readonly string[], picked: readonly string[]) {
  const before = new Set(saved)
  return before.size !== new Set(picked).size || picked.some((name) => !before.has(name))
}

export type Cursors = Readonly<Record<string, string>>

export type CursorChoice =
  | { kind: 'candidates'; columns: string[] }
  | { kind: 'read whole'; reason: string }
  | { kind: 'followed' }

export type ChangesRead = 'by query' | 'by replication'

export function changesRead(
  connector: Pick<FormConnector, 'sourceRead'>,
  value: (key: string) => unknown,
): ChangesRead {
  const { sourceRead } = connector
  return sourceRead && value(sourceRead.key) === sourceRead.value ? 'by replication' : 'by query'
}

export function cursorChoice(table: DatabaseTable, changes: ChangesRead): CursorChoice {
  if (changes === 'by replication') {
    if (!table.hasPrimaryKey) {
      return {
        kind: 'read whole',
        reason: 'No primary key, which logical replication needs to match rows',
      }
    }
    if (table.replicaIdentity === 'lacks the primary key' && table.kind === 'partitioned table') {
      return {
        kind: 'read whole',
        reason:
          "Its replica identity, or a partition's, isn't its primary key. Run alter table … replica identity default on it and on each partition",
      }
    }
    if (table.replicaIdentity === 'lacks the primary key') {
      return {
        kind: 'read whole',
        reason: "Its replica identity isn't its primary key. Run alter table … replica identity default",
      }
    }
    return { kind: 'followed' }
  }
  if (!table.hasPrimaryKey) {
    return {
      kind: 'read whole',
      reason: 'No primary key for a cursor to merge on',
    }
  }
  if (table.cursorCandidates.length === 0) {
    return {
      kind: 'read whole',
      reason: 'No timestamp or integer column for a cursor',
    }
  }
  return { kind: 'candidates', columns: table.cursorCandidates }
}

export function tableReadLabel(choice: CursorChoice, cursor: string | null) {
  if (choice.kind === 'followed') return 'Logical replication'
  if (choice.kind === 'candidates' && cursor !== null) return `Incremental · ${cursor}`
  return 'Snapshot'
}

export function cursorPicked(cursors: Cursors, table: string, cursor: string | null): Cursors {
  const { [table]: _cleared, ...others } = cursors
  return cursor === null ? others : { ...others, [table]: cursor }
}

export const pickedCursors = (cursors: Cursors, picked: readonly string[]): Cursors =>
  Object.fromEntries(Object.entries(cursors).filter(([table]) => picked.includes(table)))

export function savedCursors(value: unknown): Cursors {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).map(([table, column]) => [table, String(column)]))
}

export function perTableChanged<T>(saved: Readonly<Record<string, T>>, now: Readonly<Record<string, T>>) {
  const tables = new Set([...Object.keys(saved), ...Object.keys(now)])
  return [...tables].some((table) => saved[table] !== now[table])
}

export type SnapshotDaysByTable = Readonly<Record<string, SnapshotDays>>

const OFFERED_SNAPSHOT_DAYS = [1, 7, 30, 90]

export const snapshotDaysOf = (byTable: SnapshotDaysByTable, table: string) =>
  snapshotDaysFrom(byTable[table])

export function tableSettingsShown(
  table: DatabaseTable,
  checked: boolean,
  changes: ChangesRead,
  cursors: Cursors,
) {
  const cursor = checked && table.readable
  const scheduled =
    changes === 'by query'
      ? cursors[tableName(table)] !== undefined
      : cursorChoice(table, changes).kind === 'followed' && table.kind === 'partitioned table'
  return { cursor, snapshotDays: cursor && scheduled }
}

export function snapshotDaysPicked(byTable: SnapshotDaysByTable, table: string, days: SnapshotDays) {
  const { [table]: _replaced, ...others } = byTable
  return days === SNAPSHOT_DAYS_BY_DEFAULT ? others : { ...others, [table]: days }
}

function snapshotDaysLabel(days: SnapshotDays) {
  if (days === 'off') return 'Never'
  return days === 1 ? 'Every day' : `Every ${days} days`
}

export function snapshotDayChoices(current: SnapshotDays) {
  const offered = typeof current === 'number' && !OFFERED_SNAPSHOT_DAYS.includes(current)
  const days = offered ? [...OFFERED_SNAPSHOT_DAYS, current].sort((a, b) => a - b) : OFFERED_SNAPSHOT_DAYS
  return [...days, 'off' as const].map((value) => ({ value, label: snapshotDaysLabel(value) }))
}

export const pickedSnapshotDays = (
  byTable: SnapshotDaysByTable,
  picked: readonly string[],
): SnapshotDaysByTable =>
  Object.fromEntries(Object.entries(byTable).filter(([table]) => picked.includes(table)))

export function snapshotDaysAfterCursor(byTable: SnapshotDaysByTable, table: string, cursor: string | null) {
  const { [table]: _cleared, ...others } = byTable
  return cursor === null ? others : byTable
}

export function savedSnapshotDays(value: unknown): SnapshotDaysByTable {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([, days]) => isSnapshotDays(days)))
}
