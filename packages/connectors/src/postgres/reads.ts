import type { ConnectorContext, ReadMessage, ReadRequest, StreamSchema } from '@etlo/connector-sdk'
import { binarySelectionOf } from './binary-selection.ts'
import type { BinaryColumnSpec, BinaryWireKind } from './copy-binary.ts'
import type { CopyRow } from './copy-text.ts'
import type { Database } from './database.ts'
import {
  cursorAfter,
  cursorBefore,
  cursorStatement,
  incrementalStart,
  type CursorCheckpoint,
} from './incremental.ts'
import type { TableName } from './names.ts'
import {
  checkpointAfter,
  chunkOf,
  chunksInAll,
  keyOfRow,
  resumedAt,
  rowsByKey,
  type KeyedRead,
  type SnapshotCheckpoint,
} from './snapshot.ts'
import {
  keyColumnsOf,
  parsedKeysSelect,
  parsedRowsSelect,
  recordOf,
  selectionOf,
  type Table,
  type TableCursor,
} from './tables.ts'

const BATCH_ROWS = 5_000

const ESTIMATED_ROWS = `
  select c.reltuples::float8 as rows
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = $1 and c.relname = $2`

async function estimatedRows(db: Database, { schema, table }: TableName) {
  const [found] = await db.rows<{ rows: number }>(ESTIMATED_ROWS, [schema, table])
  return found && found.rows >= 0 ? found.rows : null
}

const KEY_TEXT_FORMATTED: ReadonlySet<BinaryWireKind> = new Set([
  'int2',
  'int4',
  'int8',
  'bool',
  'date',
  'timestamp',
  'timestamptz',
  'uuid',
  'utf8',
])

interface BinaryKeyedRead {
  readonly read: KeyedRead
  readonly specs: readonly BinaryColumnSpec[]
}

function binaryKeyedRead(db: Database, table: Table): BinaryKeyedRead {
  const { columns, specs, from } = binarySelectionOf((name) => db.escapeIdentifier(name), table)
  const selected = [...columns]
  const outSpecs = [...specs]
  const key = table.stream.primaryKey.map((name) => {
    const position = table.columns.findIndex((column) => column.name === name)
    const column = table.columns[position]
    const spec = specs[position]
    if (!column || !spec) {
      throw new Error(`Primary key column ${name} is missing from table ${table.stream.name}`)
    }
    if (column.read === 'as-text' && KEY_TEXT_FORMATTED.has(spec.wireKind)) {
      return { name: column.source, position }
    }
    selected.push(`${db.escapeIdentifier(column.source)}::text`)
    outSpecs.push({
      name: column.name,
      type: 'VARCHAR',
      wireKind: 'utf8',
      includeInBatch: false,
    })
    return { name: column.source, position: selected.length - 1 }
  })
  return { read: { columns: selected, from, key }, specs: outSpecs }
}

function keyedRead(db: Database, table: Table): KeyedRead {
  const { columns, from } = selectionOf(db, table)
  const selected = [...columns]
  const key = table.stream.primaryKey.map((name) => {
    const position = table.columns.findIndex((column) => column.name === name)
    const column = table.columns[position]
    if (!column) throw new Error(`Primary key column ${name} is missing from table ${table.stream.name}`)
    const { source, read } = column
    if (read === 'as-text') return { name: source, position }
    selected.push(db.escapeIdentifier(source))
    return { name: source, position: selected.length - 1 }
  })
  return { columns: selected, from, key }
}

async function* keyedSnapshot(
  ctx: ConnectorContext,
  db: Database,
  table: Table,
  stream: StreamSchema,
  { read, specs }: BinaryKeyedRead,
  resumed: SnapshotCheckpoint | null,
  saved: (checkpoint: SnapshotCheckpoint) => SnapshotCheckpoint,
): AsyncGenerator<ReadMessage> {
  const estimated = await estimatedRows(db, table)
  let checkpoint = resumed
  for (;;) {
    const chunk = chunkOf(read, checkpoint)
    if (estimated !== null) {
      const total = chunksInAll(estimated, chunk.number)
      ctx.trace?.({ type: 'partition', stream: stream.name, number: chunk.number, total, kind: 'part' })
    }
    let rows = 0
    let last: CopyRow | null = null
    for await (const { batch, lastRow } of db.copyBinaryBatches(chunk.statement, specs, BATCH_ROWS, true)) {
      rows += batch.rowCount
      last = lastRow ?? last
      yield { type: 'columns', batch }
    }
    const next = checkpointAfter(read, chunk, { rows, last })
    if (next === 'finished') return
    yield { type: 'checkpoint', state: saved(next) }
    checkpoint = next
  }
}

async function cursorNow(db: Database, table: Table, cursor: TableCursor) {
  const { from } = selectionOf(db, table)
  const [found] = await db.rows<{ cursor: string | null }>(
    `select max(${db.escapeIdentifier(cursor.source)})::text as cursor from ${from}`,
  )
  return cursorBefore(cursor, found?.cursor ?? null)
}

async function* rowsPastCursor(
  db: Database,
  cursor: TableCursor,
  { read, specs }: BinaryKeyedRead,
  since: CursorCheckpoint,
): AsyncGenerator<ReadMessage> {
  const selection = {
    columns: read.columns,
    from: read.from,
    cursor: db.escapeIdentifier(cursor.source),
    key: read.key.map(({ name }) => `${read.from}.${db.escapeIdentifier(name)}`),
  }
  for await (const { batch, lastRow } of db.copyBinaryBatches(
    cursorStatement(selection, since),
    specs,
    BATCH_ROWS,
    true,
  )) {
    yield { type: 'columns', batch }
    const after = cursorAfter(cursor, since, lastRow ?? undefined)
    if (after) yield { type: 'checkpoint', state: after }
  }
}

async function* incrementalRead(
  ctx: ConnectorContext,
  db: Database,
  table: Table,
  cursor: TableCursor,
  { stream, state }: ReadRequest,
): AsyncGenerator<ReadMessage> {
  const keyed = binaryKeyedRead(db, table)
  const start = incrementalStart(cursor, keyed.read, state)
  if (start.from === 'cursor') {
    yield* rowsPastCursor(db, cursor, keyed, start.checkpoint)
    return
  }
  const since = start.from === 'first snapshot' ? start.checkpoint.since : await cursorNow(db, table, cursor)
  const resumed = start.from === 'first snapshot' ? start.checkpoint : null
  yield* keyedSnapshot(ctx, db, table, stream, keyed, resumed, (checkpoint) => ({ ...checkpoint, since }))
  yield { type: 'checkpoint', state: since }
}

export async function* tableRead(
  ctx: ConnectorContext,
  db: Database,
  table: Table,
  request: ReadRequest,
): AsyncGenerator<ReadMessage> {
  if (request.stream.primaryKey.length === 0) {
    const { columns, specs, from } = binarySelectionOf((name) => db.escapeIdentifier(name), table)
    const select = `select ${columns.join(', ')} from ${from}`
    for await (const { batch } of db.copyBinaryBatches(select, specs, BATCH_ROWS, false)) {
      yield { type: 'columns', batch }
    }
    return
  }
  if (table.cursor) {
    yield* incrementalRead(ctx, db, table, table.cursor, request)
    return
  }
  const keyed = binaryKeyedRead(db, table)
  yield* keyedSnapshot(
    ctx,
    db,
    table,
    request.stream,
    keyed,
    resumedAt(keyed.read, request.state),
    (checkpoint) => checkpoint,
  )
}

export const keyText = (key: readonly (string | null)[]) => key.join('\0')

export async function rowsFetchedByKey(db: Database, table: Table, keys: string[][]) {
  const read = keyedRead(db, table)
  const found = new Map<string, Record<string, unknown>>()
  for await (const batch of db.copyRows(rowsByKey(read, keys), BATCH_ROWS)) {
    for (const row of batch) found.set(keyText(keyOfRow(read, row)), recordOf(row, table))
  }
  return found
}

export async function keysParsed(db: Database, table: Table, rows: CopyRow[]) {
  const columns = keyColumnsOf(table)
  const parsed: Record<string, unknown>[] = []
  for await (const batch of db.copyRows(parsedKeysSelect(table, rows), BATCH_ROWS)) {
    for (const row of batch) parsed.push(recordOf(row, { columns }))
  }
  return parsed
}

export async function rowsParsed(db: Database, table: Table, rows: CopyRow[]) {
  const parsed: Record<string, unknown>[] = []
  for await (const batch of db.copyRows(parsedRowsSelect(db, table, rows), BATCH_ROWS)) {
    for (const row of batch) parsed.push(recordOf(row, table))
  }
  return parsed
}
