import { errorMessage, type ConnectorContext, type ReplicationNames } from '@etlo/connector-sdk'
import { Database } from '../database.ts'
import { shownName, type TableName } from '../names.ts'
import { parseWalPosition } from './position.ts'
import type { PublicationFacts, ServerFacts } from './readiness.ts'
import type { FoundSlot } from './slot.ts'

const SETTINGS = `
  select current_user as user,
    current_setting('server_version_num')::int as version,
    current_setting('wal_level') as wal_level,
    pg_is_in_recovery() as in_recovery,
    has_function_privilege('txid_current()', 'execute') as may_take_transaction_id,
    r.rolsuper or r.rolreplication or (
      case when exists (select from pg_roles where rolname = 'rds_replication')
        then pg_has_role(current_user, 'rds_replication', 'member') else false end
    ) as may_replicate,
    (select count(*) from pg_replication_slots)::int as slots_taken,
    current_setting('max_replication_slots')::int as slots_most,
    exists (select from pg_replication_slots where slot_name = $1) as slot_exists,
    (select count(*) from pg_stat_replication)::int as senders_taken,
    current_setting('max_wal_senders')::int as senders_most,
    (select setting::bigint from pg_settings where name = 'max_slot_wal_keep_size') as keep_megabytes,
    (select setting::bigint * case unit when 'min' then 60 when 'h' then 3600 when 'd' then 86400 else 1 end
      from pg_settings where name = 'idle_replication_slot_timeout') as idle_timeout_seconds,
    r.rolsuper or (has_database_privilege(current_database(), 'create') and coalesce((
      select bool_and(pg_has_role(c.relowner, 'usage'))
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where (n.nspname, c.relname) in (select * from unnest($2::text[], $3::text[]))
    ), false)) as makes_publication
  from pg_roles r where r.rolname = current_user`

const PUBLICATION = `
  select p.pubviaroot as via_root,
    coalesce((select json_agg(json_build_object('schema', t.schemaname, 'table', t.tablename))
      from pg_publication_tables t where t.pubname = p.pubname), '[]') as tables
  from pg_publication p where p.pubname = $1`

const SLOT = `
  select s.confirmed_flush_lsn::text as confirmed, s.wal_status, to_jsonb(s) ->> 'invalidation_reason' as reason
  from pg_replication_slots s where s.slot_name = $1`

interface SlotRow {
  confirmed: string | null
  wal_status: string | null
  reason: string | null
}

export async function slotOf(db: Database, { slot }: ReplicationNames): Promise<FoundSlot> {
  const [found] = await db.rows<SlotRow>(SLOT, [slot])
  if (!found) return { status: 'missing' }
  if (found.wal_status === 'lost' || found.reason !== null || found.confirmed === null) {
    return { status: 'invalidated', reason: found.reason }
  }
  return { status: 'held', confirmed: parseWalPosition(found.confirmed) }
}

interface SettingsRow {
  user: string
  version: number
  wal_level: string
  in_recovery: boolean
  may_take_transaction_id: boolean
  may_replicate: boolean
  slots_taken: number
  slots_most: number
  slot_exists: boolean
  senders_taken: number
  senders_most: number
  keep_megabytes: string
  idle_timeout_seconds: string | null
  makes_publication: boolean
}

async function publicationOf(db: Database, { publication }: ReplicationNames): Promise<PublicationFacts> {
  const [found] = await db.rows<{ via_root: boolean; tables: TableName[] }>(PUBLICATION, [publication])
  return found ? { tables: found.tables.map(shownName), viaRoot: found.via_root } : 'missing'
}

async function refusedReplication(ctx: ConnectorContext) {
  try {
    const replication = await Database.open(ctx, 'replication')
    try {
      await replication.rows('IDENTIFY_SYSTEM')
      return null
    } finally {
      await replication.close()
    }
  } catch (error) {
    return errorMessage(error)
  }
}

export async function serverFacts(
  ctx: ConnectorContext,
  db: Database,
  names: ReplicationNames,
  tables: TableName[],
): Promise<ServerFacts> {
  const [settings] = await db.rows<SettingsRow>(SETTINGS, [
    names.slot,
    tables.map(({ schema }) => schema),
    tables.map(({ table }) => table),
  ])
  if (!settings) throw new Error("Postgres didn't say what the signed-in role may do")
  return {
    user: settings.user,
    version: settings.version,
    walLevel: settings.wal_level,
    mayReplicate: settings.may_replicate,
    replicationRefused: settings.may_replicate ? await refusedReplication(ctx) : null,
    inRecovery: settings.in_recovery,
    mayTakeTransactionId: settings.may_take_transaction_id,
    slots: {
      taken: settings.slots_taken,
      most: settings.slots_most,
      ours: settings.slot_exists ? 'exists' : 'missing',
    },
    senders: { taken: settings.senders_taken, most: settings.senders_most },
    slotKeepMegabytes: Number(settings.keep_megabytes),
    idleSlotTimeoutSeconds:
      settings.idle_timeout_seconds === null ? null : Number(settings.idle_timeout_seconds),
    makesPublication: settings.makes_publication,
    publication: await publicationOf(db, names),
  }
}
