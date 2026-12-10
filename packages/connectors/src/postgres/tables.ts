import {
  landedOf,
  parsePreservingNumbers,
  rawJson,
  snapshotDaysFrom,
  type ColumnType,
  type DatabaseTable,
  type Estimate,
  type LandedName,
  type LandedNames,
  type ReplicaIdentity,
  type SnapshotDays,
  type StreamSchema,
  type TableKind,
} from '@etlo/connector-sdk'
import { warehouseColumnOf, type PostgresType, type ReadAs } from './column-types.ts'
import type { CopyRow } from './copy-text.ts'
import type { Database } from './database.ts'
import { tableEntry, tableOfEntry } from '@etlo/connector-sdk/table-entries'
import { columnNames, DEFAULT_SCHEMA, shownName, tableNames, type TableName } from './names.ts'
import { quotedLiteral } from './snapshot.ts'

interface CatalogColumn extends PostgresType {
  column: string
  type_id: number
  declared_type: string
}

interface CatalogTable extends TableName {
  relkind: string
  readable: boolean
  columns: CatalogColumn[]
  primary_key: string[]
  replica_identity: ReplicaIdentity
}

interface ReadColumn {
  source: string
  name: string
  type: ColumnType
  read: ReadAs
  pgTypeName: string
  typeId: number
  declaredType: string
}

export type CursorType = (typeof CURSOR_TYPES)[number]

export interface TableCursor {
  source: string
  type: CursorType
  position: number
}

export interface ListedTable extends TableName {
  cursor: string | null
  snapshotDays: SnapshotDays
}

export interface Table extends TableName {
  stream: StreamSchema
  columns: ReadColumn[]
  cursor: TableCursor | null
  replicaIdentity: ReplicaIdentity
  partitioned: boolean
}

export interface ReadableTables {
  streams: StreamSchema[]
  tables: Table[]
  notes: string[]
}

const REPLICA_IDENTITY = `
  case when coalesce((
    select bool_and(case r.relreplident
      when 'f' then true
      when 'd' then exists (select from pg_index i where i.indrelid = r.oid and i.indisprimary)
      when 'i' then exists (select from pg_index i where i.indrelid = r.oid and i.indisprimary and i.indisreplident)
      else false end)
    from pg_class r
    where r.oid = c.oid or r.oid in (select relid from pg_partition_tree(c.oid) where isleaf)
  ), false) then 'carries the primary key' else 'lacks the primary key' end`

const CATALOG = `
  select n.nspname as schema, c.relname as table, c.relkind, has_table_privilege(c.oid, 'select') as readable,
    ${REPLICA_IDENTITY} as replica_identity,
    coalesce((
      select json_agg(json_build_object(
        'column', a.attname, 'name', base.typname, 'category', base.typcategory, 'typmod', base.typmod,
        'type_id', a.atttypid, 'declared_type', format_type(a.atttypid, a.atttypmod)
      ) order by a.attnum)
      from pg_attribute a
      cross join lateral (
        with recursive chain(typname, typtype, typcategory, typbasetype, typtypmod, typmod) as (
          select t.typname, t.typtype, t.typcategory::text, t.typbasetype, t.typtypmod, a.atttypmod
          from pg_type t where t.oid = a.atttypid
          union all
          select b.typname, b.typtype, b.typcategory::text, b.typbasetype, b.typtypmod, d.typtypmod
          from chain d join pg_type b on b.oid = d.typbasetype
          where d.typtype = 'd'
        )
        select typname, typcategory, typmod from chain where typtype <> 'd'
      ) base
      where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    ), '[]') as columns,
    coalesce((
      select json_agg(a.attname order by k.position)
      from pg_index i
      cross join unnest(i.indkey::int2[]) with ordinality as k(attnum, position)
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
      where i.indrelid = c.oid and i.indisprimary and k.position <= i.indnkeyatts
    ), '[]') as primary_key
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'f')
    and (n.nspname, c.relname) in (select * from unnest($1::text[], $2::text[]))`

const CURSOR_TYPES = ['int2', 'int4', 'int8', 'timestamp', 'timestamptz'] as const

const TABLE_KINDS: Record<string, TableKind> = {
  r: 'table',
  f: 'table',
  p: 'partitioned table',
  v: 'view',
  m: 'view',
}

const NO_ESTIMATE = -1

const PICKABLE = `
  select n.nspname as schema, c.relname as name, c.relkind as kind,
    has_schema_privilege(n.oid, 'usage') and has_table_privilege(c.oid, 'select') as readable,
    exists (select from pg_index i where i.indrelid = c.oid and i.indisprimary) as has_primary_key,
    ${REPLICA_IDENTITY} as replica_identity,
    coalesce((
      select json_agg(a.attname order by a.attnum)
      from pg_attribute a join pg_type t on t.oid = a.atttypid
      where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and t.typname = any($1::text[])
    ), '[]') as cursor_candidates,
    case
      when c.relkind = 'v' then ${NO_ESTIMATE}
      when c.relkind = 'p' then coalesce((
        select sum(greatest(leaf.reltuples, 0)) from pg_partition_tree(c.oid) tree
        join pg_class leaf on leaf.oid = tree.relid where tree.isleaf having bool_or(leaf.reltuples >= 0)
      ), ${NO_ESTIMATE})
      else c.reltuples
    end::float8 as estimated_rows,
    case
      when c.relkind = 'v' then ${NO_ESTIMATE}
      when c.relkind = 'p' then (select coalesce(sum(pg_total_relation_size(tree.relid)), 0) from pg_partition_tree(c.oid) tree)
      else pg_total_relation_size(c.oid)
    end::float8 as size_bytes
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'f') and not c.relispartition
    and n.nspname not in ('pg_catalog', 'information_schema')
    and n.nspname not like 'pg\\_toast%' and n.nspname not like 'pg\\_temp\\_%'
  order by n.nspname, c.relname`

interface PickableRow {
  schema: string
  name: string
  kind: string
  readable: boolean
  has_primary_key: boolean
  replica_identity: ReplicaIdentity
  cursor_candidates: string[]
  estimated_rows: number
  size_bytes: number
}

const estimateOf = (value: number): Estimate => (value < 0 ? 'unknown' : value)

export async function pickableTables(database: Database): Promise<DatabaseTable[]> {
  const rows = await database.rows<PickableRow>(PICKABLE, [CURSOR_TYPES])
  return rows.map((row) => ({
    schema: row.schema,
    name: row.name,
    kind: TABLE_KINDS[row.kind] ?? 'table',
    estimatedRows: estimateOf(row.estimated_rows),
    sizeBytes: estimateOf(row.size_bytes),
    readable: row.readable,
    hasPrimaryKey: row.has_primary_key,
    replicaIdentity: row.replica_identity,
    cursorCandidates: row.cursor_candidates,
  }))
}

export function tableNameOf(entry: string): TableName {
  const { schema, name } = tableOfEntry(entry, DEFAULT_SCHEMA)
  return { schema, table: name }
}

const entryOf = ({ schema, table }: TableName) => tableEntry({ schema, name: table })

function cursorColumns(config: Record<string, unknown>) {
  const named = typeof config.cursors === 'object' && config.cursors !== null ? config.cursors : {}
  return new Map(
    Object.entries(named)
      .filter(([, column]) => typeof column === 'string' && column.trim() !== '')
      .map(([table, column]) => [entryOf(tableNameOf(table.trim())), String(column).trim()]),
  )
}

function snapshotDaysByTable(config: Record<string, unknown>) {
  const named =
    typeof config.snapshotDays === 'object' && config.snapshotDays !== null ? config.snapshotDays : {}
  return new Map(Object.entries(named).map(([table, days]) => [entryOf(tableNameOf(table.trim())), days]))
}

export const namesCursors = (config: Record<string, unknown>) => cursorColumns(config).size > 0

export function listedTables(config: Record<string, unknown>): ListedTable[] {
  const listed = Array.isArray(config.tables) ? config.tables.map(String) : []
  const tables = listed.map((entry) => entry.trim()).filter(Boolean)
  if (!tables.length) throw new Error('Name at least one table for the Postgres source to read, in Tables')
  const named = new Map(tables.map((entry) => tableNameOf(entry)).map((name) => [entryOf(name), name]))
  const cursors = cursorColumns(config)
  const unlisted = [...cursors.keys()].filter((name) => !named.has(name))
  if (unlisted.length) {
    throw new Error(
      `Cursor columns name a cursor for ${unlisted.join(', ')}, which Tables doesn't list: tick the table, or clear its cursor`,
    )
  }
  const snapshotDays = snapshotDaysByTable(config)
  return [...named].map(([shown, name]) => ({
    ...name,
    cursor: cursors.get(shown) ?? null,
    snapshotDays: snapshotDaysFrom(snapshotDays.get(shown)),
  }))
}

const isCursorType = (name: string): name is CursorType => (CURSOR_TYPES as readonly string[]).includes(name)

type CursorOf = { cursor: TableCursor | null } | { refused: string }

function cursorOf(found: CatalogTable, column: string | null): CursorOf {
  if (column === null) return { cursor: null }
  const table = shownName(found)
  const candidates = found.columns.filter(({ name }) => isCursorType(name)).map(({ column }) => column)
  const pickOne = candidates.length
    ? `pick one of ${candidates.join(', ')}`
    : 'it has no timestamp or integer column to pick, so clear its cursor'
  if (!found.primary_key.length) {
    return {
      refused: `${table} has no primary key, so it can't be read by a cursor: a row read again has to replace itself by its key. Clear its cursor column, or add a primary key to the table`,
    }
  }
  const position = found.columns.findIndex((candidate) => candidate.column === column)
  const type = found.columns[position]?.name
  if (type === undefined) return { refused: `${table} has no column ${column} for its cursor: ${pickOne}` }
  if (!isCursorType(type)) {
    return {
      refused: `${column} of ${table} is a ${type} column, and a cursor is a timestamp or integer column: ${pickOne}`,
    }
  }
  return { cursor: { source: column, type, position } }
}

interface TableNaming {
  name: string
  landedColumns: LandedName[]
}

export type ChangesRead = 'by query' | 'by logical replication'

export interface TableRead {
  kind: TableKind
  keyed: boolean
  replicaIdentity: ReplicaIdentity
  cursor: boolean
}

export const isFollowable = ({ keyed, replicaIdentity }: Pick<TableRead, 'keyed' | 'replicaIdentity'>) =>
  keyed && replicaIdentity === 'carries the primary key'

export function readInFullEvery(table: TableRead, days: SnapshotDays, changes: ChangesRead): SnapshotDays {
  const scheduled =
    changes === 'by query' ? table.cursor : isFollowable(table) && table.kind === 'partitioned table'
  return scheduled ? days : 'off'
}

function syncModeOf(table: TableRead, changes: ChangesRead, cursorField: string | null) {
  if (cursorField !== null) return { syncMode: 'incremental' as const, cursorField }
  const incremental = changes === 'by logical replication' && table.keyed
  return { syncMode: incremental ? ('incremental' as const) : ('snapshot' as const) }
}

function tableOf(
  found: CatalogTable,
  { name, landedColumns }: TableNaming,
  cursor: TableCursor | null,
  snapshotDays: SnapshotDays,
  changes: ChangesRead,
) {
  const { names, notes } = columnNames(
    shownName(found),
    found.columns.map(({ column }) => column),
    landedColumns,
  )
  const columns = found.columns.map((column, i) => ({
    source: column.column,
    name: names[i] ?? column.column,
    pgTypeName: column.name,
    typeId: column.type_id,
    declaredType: column.declared_type,
    ...warehouseColumnOf(column),
  }))
  const nameOf = new Map(columns.map(({ source, name }) => [source, name]))
  const kind = TABLE_KINDS[found.relkind] ?? 'table'
  const read: TableRead = {
    kind,
    keyed: found.primary_key.length > 0,
    replicaIdentity: found.replica_identity,
    cursor: cursor !== null,
  }
  const everyDays = readInFullEvery(read, snapshotDays, changes)
  const stream: StreamSchema = {
    name,
    primaryKey: found.primary_key.map((column) => nameOf.get(column) ?? column),
    columns: Object.fromEntries(columns.map(({ name, type }) => [name, type])),
    ...syncModeOf(read, changes, cursor ? (nameOf.get(cursor.source) ?? null) : null),
    ...(everyDays === 'off' ? {} : { snapshotEveryDays: everyDays }),
    onShapeChange: 'read-again',
    sourceNames: {
      stream: shownName(found),
      columnSources: Object.fromEntries(columns.map(({ name, source }) => [name, source])),
    },
  }
  const { schema, table, replica_identity: replicaIdentity, relkind } = found
  return {
    table: { schema, table, stream, columns, cursor, replicaIdentity, partitioned: relkind === 'p' },
    notes,
  }
}

function resolveListedTable(
  name: ListedTable,
  streamName: string,
  table: CatalogTable | undefined,
  user: string,
  landedColumns: LandedName[],
  changes: ChangesRead,
): { stream: StreamSchema; table: Table | null; notes: string[] } {
  const reason = unreadable(name, table, user)
  if (reason !== null || !table) {
    return {
      stream: unavailableStream(streamName, name, reason ?? ''),
      table: null,
      notes: [],
    }
  }
  const cursor = cursorOf(table, name.cursor)
  if ('refused' in cursor) {
    return { stream: unavailableStream(streamName, name, cursor.refused), table: null, notes: [] }
  }
  const { table: readable, notes } = tableOf(
    table,
    { name: streamName, landedColumns },
    cursor.cursor,
    name.snapshotDays,
    changes,
  )
  return { stream: readable.stream, table: readable, notes }
}

export async function readableTables(
  database: Database,
  listed: ListedTable[],
  user: string,
  landed: LandedNames[],
  changes: ChangesRead,
): Promise<ReadableTables> {
  const found = await database.rows<CatalogTable>(CATALOG, [
    listed.map(({ schema }) => schema),
    listed.map(({ table }) => table),
  ])
  const foundByKey = new Map(found.map((entry) => [`${entry.schema}\0${entry.table}`, entry]))
  const landedBySource = new Map(landed.map((entry) => [entry.source, entry.columns]))
  const named = tableNames(listed, landed)
  const read = listed.map((name, i) =>
    resolveListedTable(
      name,
      named.names[i] ?? shownName(name),
      foundByKey.get(`${name.schema}\0${name.table}`),
      user,
      landedBySource.get(shownName(name)) ?? [],
      changes,
    ),
  )
  return {
    streams: read.map(({ stream }) => stream),
    tables: read.flatMap(({ table }) => (table ? [table] : [])),
    notes: [...named.notes, ...read.flatMap(({ notes }) => notes)],
  }
}

export async function readableTable(
  database: Database,
  listed: ListedTable[],
  streamName: string,
  user: string,
  landed: LandedNames[],
  changes: ChangesRead,
): Promise<{ table: Table | null; unavailable?: string }> {
  const named = tableNames(listed, landed)
  const index = named.names.indexOf(streamName)
  const target = index === -1 ? undefined : listed[index]
  if (!target) return { table: null }
  const [found] = await database.rows<CatalogTable>(CATALOG, [[target.schema], [target.table]])
  const landedColumns = landed.find(({ source }) => source === shownName(target))?.columns ?? []
  const resolved = resolveListedTable(target, streamName, found, user, landedColumns, changes)
  return { table: resolved.table, unavailable: resolved.stream.unavailable }
}

function unreadable(name: TableName, table: CatalogTable | undefined, user: string) {
  if (!table) {
    return (
      `Postgres has no table or view ${shownName(name)} that ${user} can see: it was dropped or renamed, or the ` +
      'name in Tables is wrong (schema.table, or the table alone for the public schema)'
    )
  }
  if (!table.readable) {
    return `${user} may not read ${shownName(name)}: grant it SELECT on the table, or take it out of Tables`
  }
  return null
}

const unavailableStream = (name: string, source: TableName, reason: string): StreamSchema => ({
  name,
  primaryKey: [],
  columns: {},
  syncMode: 'snapshot',
  unavailable: reason,
  sourceNames: { stream: shownName(source), columnSources: {} },
})

export { landedOf }

const SELECTED: Record<ReadAs, (column: string) => string> = {
  'as-text': (column) => column,
  'as-numeric': (column) => `${column}::numeric`,
  'to-json': (column) => `to_json(${column})`,
}

export function selectionOf(db: Database, { schema, table, columns }: Table) {
  return {
    columns: columns.map(({ source, read }) => SELECTED[read](db.escapeIdentifier(source))),
    from: `${db.escapeIdentifier(schema)}.${db.escapeIdentifier(table)}`,
  }
}

const PARSED = 'parsed'

const jsonValueOf = ({ read, type }: ReadColumn, value: string | null) =>
  value !== null && read === 'as-text' && type === 'JSON' ? parsePreservingNumbers(value) : value

export function parsedRowsSelect(db: Database, table: Table, rows: CopyRow[]) {
  const tuples = rows.map((row) =>
    Object.fromEntries(
      table.columns.map((column, i) => [column.source, jsonValueOf(column, row[i] ?? null)]),
    ),
  )
  const columns = table.columns.map(({ source, read }) =>
    SELECTED[read](`${PARSED}.${db.escapeIdentifier(source)}`),
  )
  const { from } = selectionOf(db, table)
  return (
    `select ${columns.join(', ')} from json_array_elements(${quotedLiteral(JSON.stringify(tuples))}::json) ` +
    `with ordinality as tuple(value, position) cross join lateral json_populate_record(null::${from}, tuple.value) ` +
    `as ${PARSED} order by tuple.position`
  )
}

export const keyColumnsOf = ({ columns, stream }: Table) =>
  columns.filter(({ name }) => stream.primaryKey.includes(name))

export function parsedKeysSelect(table: Table, rows: CopyRow[]) {
  const keys = keyColumnsOf(table)
  const keyIndices = keys.map((key) => table.columns.indexOf(key))
  const tuples = rows.map((row) => keyIndices.map((idx) => row[idx] ?? null))
  const columns = keys.map(({ read, declaredType }, i) =>
    SELECTED[read](`(${PARSED}.value ->> ${i})::${declaredType}`),
  )
  return (
    `select ${columns.join(', ')} from json_array_elements(${quotedLiteral(JSON.stringify(tuples))}::json) ` +
    `with ordinality as ${PARSED}(value, position) order by ${PARSED}.position`
  )
}

export function recordOf(row: CopyRow, { columns }: Pick<Table, 'columns'>) {
  const record: Record<string, unknown> = {}
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i]
    if (!col) continue
    const value = row[i] ?? null
    record[col.name] = value !== null && col.type === 'JSON' ? rawJson(value) : value
  }
  return record
}
