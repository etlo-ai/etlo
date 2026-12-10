import { type ColumnType, defineConnector, type ReadMessage, type StreamSchema } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import type { WriteMode } from '../shared/types.ts'
import {
  duckdbOf,
  hangUntilStopped,
  inProcess,
  onceForAllTests,
  openTestEngine,
  owner,
  testStreamSync,
  workspaceOf,
} from '../testing/harness.ts'
import { resetWarehouseAndMeta } from '../testing/sync-reset.ts'
import { DuckDBDestination, type StatementBounds } from './duckdb-destination.ts'

export const feed = {
  stream: undefined as unknown as StreamSchema,
  messages: [] as ReadMessage[],
  fail: false,
  hang: false,
  state: undefined as unknown,
  hanging: Promise.withResolvers<void>(),
}

export const connector = defineConnector({
  id: 'test',
  name: 'Test',
  version: '0.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  async discover() {
    return [feed.stream]
  },
  async *read(ctx, { state }) {
    feed.state = state
    for (const message of feed.messages) yield message
    if (feed.fail) throw new Error('connection reset')
    if (feed.hang) {
      feed.hanging.resolve()
      await hangUntilStopped(ctx)
    }
  },
})

type Optional = 'title' | 'labels'

export function issues(
  syncMode: StreamSchema['syncMode'],
  primaryKey = ['repository', 'number'],
  without: Optional[] = [],
): StreamSchema {
  const properties: NonNullable<StreamSchema['jsonSchema']>['properties'] = {
    repository: { type: 'string' },
    number: { type: 'integer' },
    title: { type: ['null', 'string'] },
    user: { type: 'object', properties: { login: { type: 'string' } } },
    labels: {
      type: 'array',
      singular: 'label',
      items: { type: 'object', properties: { name: { type: 'string' } } },
    },
  }
  const columns: StreamSchema['columns'] = {
    repository: 'VARCHAR',
    number: 'BIGINT',
    title: 'VARCHAR',
    user: 'JSON',
    labels: 'JSON',
  }
  for (const field of without) {
    delete properties[field]
    delete columns[field]
  }
  return { name: 'issue', primaryKey, columns, jsonSchema: { type: 'object', properties }, syncMode }
}

export interface Issue {
  repository: string
  number: number
  title?: string
  labels?: string[]
}

export const records = (list: Issue[]): ReadMessage => ({
  type: 'records',
  records: list.map((issue) => ({
    ...issue,
    user: { login: 'ada' },
    labels: issue.labels?.map((name) => ({ name })),
  })),
})

const sharedEngine = onceForAllTests(() => openTestEngine({ ...inProcess([connector]), blank: true }))

export async function openWith(
  stream: StreamSchema,
  mode?: WriteMode,
  options: { allowInconsistentState?: boolean } = {},
) {
  feed.stream = stream
  feed.messages = []
  feed.fail = false
  feed.hang = false
  feed.hanging = Promise.withResolvers<void>()
  const engine = options.allowInconsistentState
    ? await openTestEngine({ ...inProcess([connector]), blank: true, allowInconsistentState: true })
    : await sharedEngine()
  if (!options.allowInconsistentState) await resetWarehouseAndMeta(engine, ['test'])
  await workspaceOf(engine).saveSource({
    id: 'test',
    name: 'Test',
    connector: 'test',
    config: {},
    ...(mode ? { streams: { [stream.name]: { mode } } } : {}),
  })
  return engine
}

export async function sync(engine: Engine, ...messages: ReadMessage[]) {
  feed.messages = messages
  return engine.sync(owner, 'test')
}

export async function syncBounded(
  engine: Engine,
  mode: WriteMode,
  bounds: Partial<StatementBounds>,
  ...messages: ReadMessage[]
) {
  feed.messages = messages
  const destination = new DuckDBDestination(duckdbOf(engine), bounds)
  await testStreamSync(engine, { stream: feed.stream, mode }, { connector, destination }).sync()
}

export async function issueRows(engine: Engine) {
  const rows = await duckdbOf(engine).rows<{
    repository: string
    number: number
    title: string
    _deleted: boolean
  }>(`select repository, number::int as number, title, _deleted from test.issue order by repository, number`)
  return rows.map((row) => `${row.repository}#${row.number} ${row.title}${row._deleted ? ' (deleted)' : ''}`)
}

export async function labelRows(engine: Engine) {
  const rows = await duckdbOf(engine).rows<{ repository: string; number: number; name: string }>(
    `select issue_repository as repository, issue_number::int as number, name from test.issue_label
     order by repository, number, name`,
  )
  return rows.map((row) => `${row.repository}#${row.number} ${row.name}`)
}

export async function setMode(engine: Engine, mode: WriteMode, stream = 'issue') {
  await workspaceOf(engine).saveSource({
    id: 'test',
    name: 'Test',
    connector: 'test',
    config: {},
    streams: { [stream]: { mode } },
  })
}

export async function columnsOf(engine: Engine, table: string) {
  const rows = await duckdbOf(engine).rows<{ name: string }>(
    `select column_name as name from duckdb_columns()
     where schema_name = 'test' and table_name = '${table}' order by column_index`,
  )
  return rows.map((row) => row.name)
}

export function titled(type: ColumnType, syncMode: StreamSchema['syncMode'] = 'incremental') {
  const stream = issues(syncMode)
  return { ...stream, columns: { ...stream.columns, title: type } }
}

export const titles = (...list: unknown[]): ReadMessage => ({
  type: 'records',
  records: list.map((title, i) => ({
    repository: 'acme/api',
    number: i + 1,
    title,
    user: { login: 'ada' },
  })),
})

export const stored = (engine: Engine) =>
  duckdbOf(engine).rows<{ number: number; title: unknown; errors: string | null }>(
    `select number::int as number, title, _sync_errors as errors from test.issue order by number, _synced_at`,
  )

export const misfits = (errors: string | null) => (errors === null ? null : JSON.parse(errors))

export async function titleType(engine: Engine) {
  const [column] = await duckdbOf(engine).rows<{ type: string }>(
    `select data_type as type from duckdb_columns()
     where schema_name = 'test' and table_name = 'issue' and column_name = 'title'`,
  )
  return column?.type
}

export const drifted = [
  ['TIMESTAMP', '2026-01-01T23:30:00-05:00', '2026-01-02 04:30:00', null],
  ['BIGINT', '0x10', null, 'BIGINT: not a number'],
  ['BIGINT', '1_000', null, 'BIGINT: not a number'],
  ['DOUBLE', 'inf', null, 'DOUBLE: not a number'],
] as const

export async function nine(engine: Engine) {
  const [row] = await duckdbOf(engine).rows<{ title: string | null; errors: string | null }>(
    `select title::varchar as title, _sync_errors as errors from test.issue where number = 9`,
  )
  return { title: row?.title ?? null, misfits: misfits(row?.errors ?? null) }
}

export function ledger(
  columns: Partial<Record<'id' | 'amount' | 'payload' | 'due', ColumnType>> = {},
  primaryKey = ['id'],
): StreamSchema {
  return {
    name: 'ledger',
    primaryKey,
    columns: { id: 'UUID', amount: 'DECIMAL(38,9)', payload: 'BLOB', due: 'TIME', ...columns },
    syncMode: 'incremental',
  }
}

export const entries = (...list: Record<string, unknown>[]): ReadMessage => ({
  type: 'records',
  records: list,
})

export async function ledgerTypes(engine: Engine) {
  const rows = await duckdbOf(engine).rows<{ name: string; type: string }>(
    `select column_name as name, data_type as type from duckdb_columns()
     where schema_name = 'test' and table_name = 'ledger' and not starts_with(column_name, '_')
     order by column_index`,
  )
  return Object.fromEntries(rows.map((row) => [row.name, row.type]))
}

export const ledgerRows = (engine: Engine) =>
  duckdbOf(engine).rows<{
    id: string | null
    amount: string | null
    payload: string | null
    due: string | null
    errors: string | null
  }>(
    `select id::varchar as id, amount::varchar as amount, hex(payload) as payload, due::varchar as due,
       _sync_errors as errors
     from test.ledger l order by l.amount nulls last, l._synced_at`,
  )
