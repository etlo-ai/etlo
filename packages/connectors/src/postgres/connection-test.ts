import {
  dialedInStages,
  errorMessage,
  stagedTest,
  type ConnectionStage,
  type ConnectorContext,
  type DialAddress,
  type TestStages,
} from '@etlo/connector-sdk'
import { poolerOf, readOnlyRoleScript, serverVerdict, signInFailure } from './connection-rules.ts'
import { tlsPassedMessage, type DriverTls } from '@etlo/connector-sdk/tls'
import { addressOf, Database, settingOf, TlsFailed, tlsOf } from './database.ts'
import { DEFAULT_SCHEMA, shownName, type TableName } from './names.ts'
import { tableNameOf } from './tables.ts'

const LISTED = `
  select n.nspname as schema, c.relname as table, has_table_privilege(c.oid, 'select') as readable
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'f')
    and (n.nspname, c.relname) in (select * from unnest($1::text[], $2::text[]))`

const READABLE_IN_DATABASE = `
  select count(*)::int as readable
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'v', 'm', 'f')
    and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_%'
    and has_table_privilege(c.oid, 'select')`

const STANDING = `
  select r.rolsuper as superuser, exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p')
      and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_%'
      and has_table_privilege(c.oid, 'insert, update, delete, truncate')
  ) as writes
  from pg_roles r where r.rolname = current_user`

interface Asked {
  user: string
  database: string
  tables: TableName[]
}

function askedTables(config: Record<string, unknown>): TableName[] {
  const listed = Array.isArray(config.tables) ? config.tables.map(String) : []
  return listed
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(tableNameOf)
}

export function testConnection(ctx: ConnectorContext) {
  return stagedTest(async (stages) => {
    const address = settled(stages, 'port', () => addressOf(ctx))
    const pooler = poolerOf(address.host, address.port)
    if (pooler) stages.note({ kind: 'note', message: pooler })
    const asked: Asked = {
      user: settled(stages, 'sign-in', () => settingOf(ctx, 'user', 'user')),
      database: settled(stages, 'database', () => settingOf(ctx, 'database', 'database')),
      tables: askedTables(ctx.config),
    }
    const tls = settled(stages, 'tls', () => tlsOf(ctx, address))
    const db = await signedIn(ctx, stages, { address, tls }, asked)
    try {
      await serverStage(db, stages)
      await readsStage(db, stages, asked)
      await standingNotes(db, stages, asked)
    } finally {
      await db.close()
    }
  })
}

function settled<T>(stages: TestStages, stage: ConnectionStage, read: () => T) {
  try {
    return read()
  } catch (error) {
    return stages.fail(stage, errorMessage(error))
  }
}

async function during<T>(stages: TestStages, stage: ConnectionStage, run: () => Promise<T>) {
  try {
    return await run()
  } catch (error) {
    return stages.fail(stage, errorMessage(error))
  }
}

interface Reached {
  address: DialAddress
  tls: DriverTls
}

async function signedIn(ctx: ConnectorContext, stages: TestStages, { address, tls }: Reached, asked: Asked) {
  const stream = await dialedInStages(stages, ctx, address)
  const db = await Database.signedIn(ctx, address, tls, stream).catch((error: unknown) => {
    if (error instanceof TlsFailed) return stages.fail('tls', error.message)
    stages.pass('tls', tlsPassedMessage(tls, address.host))
    const failure = signInFailure(error, { ...asked, ...address })
    if (failure.stage === 'database') stages.pass('sign-in', `Signed in as ${asked.user}`)
    return stages.fail(failure.stage, failure.message)
  })
  stages.pass('tls', tlsPassedMessage(tls, address.host))
  stages.pass('sign-in', `Signed in as ${asked.user}`)
  stages.pass('database', `Opened database ${asked.database}`)
  return db
}

async function serverStage(db: Database, stages: TestStages) {
  const [row] = await during(stages, 'server', () =>
    db.rows<{ version: string }>('select version() as version'),
  )
  const verdict = serverVerdict(row?.version ?? '')
  if (verdict.status === 'refused') stages.fail('server', verdict.message)
  stages.pass('server', verdict.message)
}

async function readsStage(db: Database, stages: TestStages, { user, database, tables }: Asked) {
  if (tables.length === 0) {
    const [row] = await during(stages, 'reads', () => db.rows<{ readable: number }>(READABLE_IN_DATABASE))
    const readable = row?.readable ?? 0
    if (readable === 0) {
      stages.note(readOnlyRoleNote(`User ${user} can read no table yet.`, database, tables))
      stages.fail(
        'reads',
        `User ${user} can read no table in ${database}: grant it SELECT on the tables to read`,
      )
    }
    stages.pass(
      'reads',
      `User ${user} can read ${readable} ${readable === 1 ? 'table' : 'tables'} in ${database}`,
    )
    return
  }
  const found = await during(stages, 'reads', () =>
    db.rows<TableName & { readable: boolean }>(LISTED, [
      tables.map(({ schema }) => schema),
      tables.map(({ table }) => table),
    ]),
  )
  const rowOf = (name: TableName) =>
    found.find((row) => row.schema === name.schema && row.table === name.table)
  const missing = tables.filter((name) => !rowOf(name))
  const unread = tables.filter((name) => rowOf(name)?.readable === false)
  if (missing.length + unread.length === tables.length) {
    stages.fail(
      'reads',
      `User ${user} can read none of the tables asked for (${tables.map(shownName).join(', ')}): ` +
        'grant it SELECT on them, or check their names in Tables',
    )
  }
  if (missing.length > 0) {
    stages.fail(
      'reads',
      `Postgres has no table or view ${missing.map(shownName).join(', ')} that ${user} can see: ` +
        'check its name in Tables',
    )
  }
  if (unread.length > 0) {
    stages.fail(
      'reads',
      `User ${user} may not read ${unread.map(shownName).join(', ')}: grant it SELECT, or take it out of Tables`,
    )
  }
  stages.pass(
    'reads',
    `User ${user} can read the ${tables.length === 1 ? 'table' : `${tables.length} tables`} asked for`,
  )
}

async function standingNotes(db: Database, stages: TestStages, { user, database, tables }: Asked) {
  const [standing] = await during(stages, 'reads', () =>
    db.rows<{ superuser: boolean; writes: boolean }>(STANDING),
  )
  const more =
    'more than reading needs. Etlo only reads, but a role that can only read is safer; this script makes one.'
  if (standing?.superuser) {
    stages.note(readOnlyRoleNote(`User ${user} is a superuser, ${more}`, database, tables))
  } else if (standing?.writes) {
    stages.note(readOnlyRoleNote(`User ${user} can change tables in ${database}, ${more}`, database, tables))
  }
}

function readOnlyRoleNote(message: string, database: string, tables: TableName[]) {
  const schemas = tables.length ? [...new Set(tables.map(({ schema }) => schema))] : [DEFAULT_SCHEMA]
  return { kind: 'script' as const, message, script: readOnlyRoleScript(database, schemas) }
}
