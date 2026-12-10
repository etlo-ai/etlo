import type { ConfigField } from '@etlo/connector-sdk'
import { tableEntry } from '@etlo/connector-sdk/table-entries'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import type { SourceDef } from '../shared/types.ts'

export interface TableChanges {
  on: string[]
  off: string[]
}

export interface TableCursorChange {
  table: string
  cursor: string | null
}

export async function tablesSettingOf(engine: Engine, principal: Principal, connectorId: string) {
  const connector = await engine.connectorDetail(principal, connectorId)
  return connector.configFields.find(({ type }) => type === 'tables')
}

export async function cursorsSettingOf(engine: Engine, principal: Principal, connectorId: string) {
  const connector = await engine.connectorDetail(principal, connectorId)
  return connector.configFields.find(({ type }) => type === 'cursors')
}

function namedCursors(source: SourceDef, field: ConfigField | undefined): Record<string, string> {
  const named = field ? source.config[field.key] : undefined
  if (typeof named !== 'object' || named === null || Array.isArray(named)) return {}
  return Object.fromEntries(Object.entries(named).map(([table, column]) => [table, String(column)]))
}

function namedTables(source: SourceDef, field: ConfigField) {
  const named = source.config[field.key]
  return Array.isArray(named) ? named.map(String) : []
}

export async function sourceTablesForAgent(
  engine: Engine,
  principal: Principal,
  source: SourceDef,
  signal: AbortSignal,
) {
  const field = await tablesSettingOf(engine, principal, source.connector)
  if (!field) {
    throw new Error(`${source.name} reads streams, not a database's tables: get_project lists its streams.`)
  }
  const cursors = namedCursors(source, await cursorsSettingOf(engine, principal, source.connector))
  const draft = { connector: source.connector, source: source.id, config: {} }
  const listed = await engine.sourceTables(principal, draft, signal)
  if (listed.status !== 'loaded') {
    throw new Error(`The tables of ${source.name} didn't load: ${listed.message}`)
  }
  const read = new Set(namedTables(source, field))
  return listed.tables.map(({ schema, name, ...about }) => {
    const table = tableEntry({ schema, name })
    return { table, read: read.has(table), cursor: cursors[table] ?? null, ...about }
  })
}

export function cursorsAfter(
  source: SourceDef,
  fields: { tables: ConfigField; cursors: ConfigField },
  { table, cursor }: TableCursorChange,
) {
  if (!namedTables(source, fields.tables).includes(table)) {
    throw new Error(`${source.name} doesn't read ${table}: turn it on with set_source_streams first.`)
  }
  const { [table]: _cleared, ...others } = namedCursors(source, fields.cursors)
  return cursor === null ? others : { ...others, [table]: cursor }
}

export function tablesAfter(source: SourceDef, field: ConfigField, { on, off }: TableChanges) {
  const tables = new Set(namedTables(source, field))
  for (const table of on) tables.add(table)
  for (const table of off) tables.delete(table)
  if (tables.size === 0) {
    throw new Error(`Keep at least one table of ${source.name}; a source reads one or more tables.`)
  }
  return [...tables]
}
