import {
  BASTION_HOST,
  CONNECT_KEY,
  defineConnector,
  requirePassed,
  TLS_FIELDS,
  TUNNEL_FIELDS,
  type ConnectorContext,
  type LandedNames,
  type ReadRequest,
} from '@etlo/connector-sdk'
import type { Database } from './database.ts'
import { POSTGRES_ICON } from './icon.ts'

const driverInTheConnectorProcess = () => import('./database.ts')

const catalog = () => import('./tables.ts')

const reads = () => import('./reads.ts')

const replication = () => import('./replication/replicated-read.ts')

const CHANGES = { key: 'changes', replicated: 'replication' } as const

const replicated = (ctx: ConnectorContext) => ctx.config[CHANGES.key] === CHANGES.replicated

async function tested(ctx: ConnectorContext) {
  const { testConnection } = await import('./connection-test.ts')
  return testConnection(ctx)
}

async function opened(ctx: ConnectorContext) {
  const { Database } = await driverInTheConnectorProcess()
  return Database.open(ctx)
}

async function withDatabase<T>(ctx: ConnectorContext, use: (db: Database) => Promise<T>) {
  const db = await opened(ctx)
  try {
    return await use(db)
  } finally {
    await db.close()
  }
}

async function listed(ctx: ConnectorContext, db: Database, landed: LandedNames[]) {
  const { listedTables, readableTables } = await catalog()
  const changes = replicated(ctx) ? 'by logical replication' : 'by query'
  return readableTables(db, listedTables(ctx.config), String(ctx.config.user), landed, changes)
}

export default defineConnector({
  id: 'postgres',
  name: 'Postgres',
  version: '0.1.0',
  description: 'Reads tables from a Postgres database, each into a table of its own.',
  hosts: ['{{ config.host }}:{{ config.port }}', BASTION_HOST],
  connectionString: 'postgres',
  icon: POSTGRES_ICON,
  configFields: [
    { key: 'host', label: 'Host', type: 'string', required: true, placeholder: 'db.example.com' },
    { key: 'port', label: 'Port', type: 'number', required: true, placeholder: '5432' },
    { key: 'database', label: 'Database', type: 'string', required: true },
    { key: 'user', label: 'User', type: 'string', required: true },
    { key: 'password', label: 'Password', type: 'secret', required: true },
    ...TUNNEL_FIELDS,
    ...TLS_FIELDS,
    { key: 'tables', label: 'Tables', type: 'tables', required: true },
    { key: 'cursors', label: 'Cursor columns', type: 'cursors' },
    {
      key: CHANGES.key,
      label: 'How changes are read',
      type: 'choice',
      choices: [
        {
          value: 'query',
          label: 'By query',
          description: 'Whole tables, or only rows past a cursor column.',
        },
        {
          value: CHANGES.replicated,
          label: 'By logical replication',
          description: 'Every change, deletes included.',
        },
      ],
    },
    { key: 'snapshotDays', label: 'Read in full every', type: 'snapshot-days' },
  ],
  async check(ctx) {
    requirePassed(await tested(ctx))
    const { namesCursors } = await catalog()
    if (!namesCursors(ctx.config)) return
    const { streams } = await withDatabase(ctx, (db) => listed(ctx, db, []))
    const refused = streams.find(({ unavailable }) => unavailable !== undefined)
    if (refused?.unavailable) throw new Error(refused.unavailable)
  },
  test: tested,
  async tables(ctx) {
    const { pickableTables } = await catalog()
    return withDatabase(ctx, (db) => pickableTables(db))
  },
  async discover(ctx, { landed }) {
    const { streams, notes } = await withDatabase(ctx, (db) => listed(ctx, db, landed))
    for (const note of notes) ctx.log(note)
    return streams
  },
  async *read(ctx, request: ReadRequest) {
    const { tableRead } = await reads()
    const { landedOf, listedTables, readableTable } = await catalog()
    const db = await opened(ctx)
    try {
      const changes = replicated(ctx) ? 'by logical replication' : 'by query'
      const { table, unavailable } = await readableTable(
        db,
        listedTables(ctx.config),
        request.stream.name,
        String(ctx.config.user),
        landedOf([request.stream]),
        changes,
      )
      if (!table) {
        throw new Error(
          unavailable ?? `The Postgres source no longer lists a table for ${request.stream.name}`,
        )
      }
      yield* tableRead(ctx, db, table, request)
    } finally {
      await db.close()
    }
  },
  sourceRead: {
    chosenBy: { key: CHANGES.key, value: CHANGES.replicated },
    databaseBy: ['host', 'port', 'database', CONNECT_KEY, 'sshHost', 'sshPort'],
    async ready(ctx, { names }) {
      const { readinessOf } = await replication()
      return readinessOf(ctx, names)
    },
    async cleanUp(ctx, { names }) {
      const { cleanedUp } = await import('./replication/cleanup.ts')
      return cleanedUp(ctx, names, 'once the slot is gone')
    },
    async *read(ctx, request) {
      const { ReplicatedRead } = await replication()
      yield* new ReplicatedRead(ctx, request).read()
    },
  },
})
