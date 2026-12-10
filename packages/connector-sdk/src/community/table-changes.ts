import { z } from 'zod'
import type { ConnectorSpec, SpecFacts } from '../declarative/interpreter.ts'
import type { ColumnType } from '../connector.ts'
import { schemaDriftOf, templateAsStream } from '../declarative/spec.ts'
import {
  changeNotesSince,
  majorVersion,
  noteMajor,
  type DynamicTableSnapshot,
  type TableSnapshot,
  type TableSnapshotEntry,
} from './change-notes.ts'

export { changeNotesSince, type TableSnapshot, type TableSnapshotEntry }

function isDynamicTableSnapshot(entry: TableSnapshotEntry): entry is DynamicTableSnapshot {
  return (
    ('dynamicColumns' in entry && entry.dynamicColumns === true) ||
    ('template' in entry && entry.template === true)
  )
}

const COLUMN_TYPES = [
  'VARCHAR',
  'DOUBLE',
  'BIGINT',
  'BOOLEAN',
  'TIMESTAMP',
  'DATE',
  'JSON',
] as const satisfies ColumnType[]

const columnsSchema = z.record(z.string(), z.enum(COLUMN_TYPES))

const dynamicTableSnapshotSchema = z
  .strictObject({
    columns: columnsSchema,
    dynamicColumns: z.literal(true).optional(),
    template: z.literal(true).optional(),
  })
  .refine((entry) => entry.dynamicColumns === true || entry.template === true, {
    message: 'expected dynamicColumns: true or template: true',
  })

const tableSnapshotEntrySchema: z.ZodType<TableSnapshotEntry> = z.union([
  columnsSchema,
  dynamicTableSnapshotSchema,
])

export const tableSnapshotSchema = z.object({
  version: z.string().min(1),
  tables: z.record(z.string(), tableSnapshotEntrySchema),
})

export function parseTableSnapshot(input: unknown): { snapshot: TableSnapshot } | { errors: string[] } {
  const parsed = tableSnapshotSchema.safeParse(input)
  if (parsed.success) return { snapshot: parsed.data }
  return {
    errors: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'snapshot'}: ${issue.message}`),
  }
}

export interface TableChangeProblem {
  kind: 'removed' | 'retyped'
  table: string
  column: string | null
  message: string
}

export function tableSnapshot(spec: ConnectorSpec, facts: SpecFacts): TableSnapshot {
  const tables: TableSnapshot['tables'] = {}
  addStreamSnapshots(tables, spec, facts)
  addTemplateSnapshots(tables, spec, facts)
  return { version: spec.version, tables }
}

function addStreamSnapshots(tables: TableSnapshot['tables'], spec: ConnectorSpec, facts: SpecFacts) {
  const byName = new Map(spec.streams.map((stream) => [stream.name, stream]))
  for (const { stream, layout } of facts.streams) {
    const written = byName.get(stream.name)
    const dynamic =
      written !== undefined && (written.schemaFrom !== undefined || schemaDriftOf(written) === 'evolve')
    tables[layout.table.name] = dynamic
      ? { columns: { ...layout.table.columns }, dynamicColumns: true }
      : { ...layout.table.columns }
    for (const child of layout.children) tables[child.name] = { ...child.columns }
  }
}

function addTemplateSnapshots(tables: TableSnapshot['tables'], spec: ConnectorSpec, facts: SpecFacts) {
  const byId = new Map(spec.streamTemplates.map((template) => [template.id, template]))
  for (const { stream, layout } of facts.templates) {
    const template = byId.get(stream.name)
    if (!template) continue
    const asStream = templateAsStream(template, template.id)
    const dynamic = template.schemaFrom !== undefined || schemaDriftOf(asStream) === 'evolve'
    tables[layout.table.name] = {
      columns: { ...layout.table.columns },
      template: true,
      ...(dynamic ? { dynamicColumns: true } : {}),
    }
    for (const child of layout.children) {
      tables[child.name] = { columns: { ...child.columns }, template: true }
    }
  }
}

export function tableChangeProblemsWithCurrent(
  snapshot: TableSnapshot,
  spec: ConnectorSpec,
  current: TableSnapshot,
): TableChangeProblem[] {
  if (changesNoted(snapshot, spec)) return []
  return breakingChanges(snapshot, current)
}

function changesNoted(snapshot: TableSnapshot, spec: ConnectorSpec) {
  const was = majorVersion(snapshot.version)
  const now = majorVersion(spec.version)
  if (was === null || now === null || now <= was) return false
  return spec.changeNotes.some((note) => noteMajor(note) === now)
}

function entryShape(entry: TableSnapshotEntry) {
  if (isDynamicTableSnapshot(entry)) {
    return {
      columns: entry.columns,
      dynamicColumns: entry.dynamicColumns === true,
      template: entry.template === true,
    }
  }
  return { columns: entry, dynamicColumns: false, template: false }
}

function breakingChanges(snapshot: TableSnapshot, current: TableSnapshot) {
  const problems: TableChangeProblem[] = []
  const fix = `raise the major version above ${snapshot.version} and add a change note for it`
  for (const [table, prevEntry] of Object.entries(snapshot.tables)) {
    const prev = entryShape(prevEntry)
    const nextEntry = current.tables[table]
    if (!nextEntry || entryShape(nextEntry).template !== prev.template) {
      const subject = prev.template ? `Stream template ${table}` : `Table ${table}`
      const message = `${subject} is gone or renamed; keep it, or ${fix}.`
      problems.push({ kind: 'removed', table, column: null, message })
      continue
    }
    const next = entryShape(nextEntry)
    const owner = prev.template ? `stream template ${table}` : `table ${table}`
    for (const [column, type] of Object.entries(prev.columns)) {
      const landed = next.columns[column]
      if (landed === undefined) {
        const message = `Column ${column} of ${owner} is gone or renamed; keep it, or ${fix}.`
        problems.push({ kind: 'removed', table, column, message })
      } else if (landed !== type) {
        const message = `Column ${column} of ${owner} is now ${landed}, was ${type}; keep its type, or ${fix}.`
        problems.push({ kind: 'retyped', table, column, message })
      }
    }
  }
  return problems
}

export function sameSnapshot(a: TableSnapshot, b: TableSnapshot) {
  if (a.version !== b.version) return false
  const tables = Object.entries(a.tables)
  if (tables.length !== Object.keys(b.tables).length) return false
  return tables.every(([table, entry]) => sameEntry(entry, b.tables[table]))
}

function sameEntry(a: TableSnapshotEntry, b: TableSnapshotEntry | undefined) {
  if (!b) return false
  const left = entryShape(a)
  const right = entryShape(b)
  return (
    left.template === right.template &&
    left.dynamicColumns === right.dynamicColumns &&
    sameColumns(left.columns, right.columns)
  )
}

function sameColumns(a: Record<string, ColumnType>, b: Record<string, ColumnType>) {
  const columns = Object.entries(a)
  return columns.length === Object.keys(b).length && columns.every(([column, type]) => b[column] === type)
}
