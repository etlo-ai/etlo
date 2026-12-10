import type { ReadinessLack, ReplicationNames, StatementToApprove } from '@etlo/connector-sdk'
import { shownName, type TableName } from '../names.ts'

export type PublicationFacts = 'missing' | { tables: string[]; viaRoot: boolean }

export interface ServerFacts {
  user: string
  version: number
  walLevel: string
  mayReplicate: boolean
  replicationRefused: string | null
  inRecovery: boolean
  mayTakeTransactionId: boolean
  slots: { taken: number; most: number; ours: 'exists' | 'missing' }
  senders: { taken: number; most: number }
  slotKeepMegabytes: number
  idleSlotTimeoutSeconds: number | null
  makesPublication: boolean
  publication: PublicationFacts
}

const NO_LIMIT = -1

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

const tableList = (tables: TableName[]) =>
  tables.map(({ schema, table }) => `${quoted(schema)}.${quoted(table)}`).join(', ')

export const createPublication = ({ publication }: ReplicationNames, tables: TableName[]) =>
  `create publication ${quoted(publication)} for table ${tableList(tables)} with (publish_via_partition_root = true)`

export const setPublicationTables = ({ publication }: ReplicationNames, tables: TableName[]) =>
  `alter publication ${quoted(publication)} set table ${tableList(tables)}`

const publishedViaRoot = ({ publication }: ReplicationNames) =>
  `alter publication ${quoted(publication)} set (publish_via_partition_root = true)`

export const dropPublication = ({ publication }: ReplicationNames) =>
  `drop publication ${quoted(publication)}`

export const createSlot = ({ slot }: ReplicationNames) =>
  `CREATE_REPLICATION_SLOT ${quoted(slot)} LOGICAL pgoutput NOEXPORT_SNAPSHOT`

export const dropSlot = ({ slot }: ReplicationNames) => `select pg_drop_replication_slot('${slot}')`

export function statementsFor(
  names: ReplicationNames,
  tables: TableName[],
  { makesPublication }: Pick<ServerFacts, 'makesPublication'>,
): StatementToApprove[] {
  if (tables.length === 0) return []
  const publicationBy = makesPublication ? 'etlo' : 'owner'
  return [
    {
      does: 'Makes the publication: the tables whose changes Etlo reads',
      statement: createPublication(names, tables),
      runBy: publicationBy,
    },
    {
      does: 'Updates the publication when the source reads other tables',
      statement: setPublicationTables(names, tables),
      runBy: publicationBy,
    },
    {
      does: 'Drops the publication when the source is deleted or stops replicating',
      statement: dropPublication(names),
      runBy: publicationBy,
    },
    {
      does: 'Makes the replication slot: how far Etlo has read',
      statement: createSlot(names),
      runBy: 'etlo',
    },
    {
      does: 'Drops the replication slot when the source is deleted or stops replicating',
      statement: dropSlot(names),
      runBy: 'etlo',
    },
  ]
}

const IDLE_TIMEOUT_SINCE = 180000

export type SlotMaking = 'first' | 'again' | 'held'

export const slotsCapped = ({ slotKeepMegabytes, idleSlotTimeoutSeconds }: ServerFacts) =>
  slotKeepMegabytes !== NO_LIMIT || (idleSlotTimeoutSeconds ?? 0) > 0

const limitSettings = ({ version }: ServerFacts) =>
  version >= IDLE_TIMEOUT_SINCE
    ? 'max_slot_wal_keep_size or idle_replication_slot_timeout'
    : 'max_slot_wal_keep_size'

const limitNow = (facts: ServerFacts) =>
  facts.version >= IDLE_TIMEOUT_SINCE
    ? `max_slot_wal_keep_size is -1 and idle_replication_slot_timeout is ${facts.idleSlotTimeoutSeconds ?? 0}`
    : 'max_slot_wal_keep_size is -1'

function limitLack(facts: ServerFacts, slot: SlotMaking) {
  if (slotsCapped(facts)) return []
  if (slot === 'held') {
    return [
      `The server no longer sets a limit on how much of its write-ahead log a replication slot may hold back ` +
        `(${limitNow(facts)}), so Etlo keeps no slot there: one left unread while this computer is off could fill ` +
        `the server's disk. Set ${limitSettings(facts)} again (for example max_slot_wal_keep_size = 10GB), then ` +
        'sync: the next sync makes a new slot and reads the followed tables again by snapshot.',
    ]
  }
  if (slot === 'again') {
    return [
      `The server no longer sets a limit on how much of its write-ahead log a replication slot may hold back ` +
        `(${limitNow(facts)}), so Etlo makes no new slot for the one it lost: a slot left unread while this ` +
        `computer is off could fill the server's disk. Set ${limitSettings(facts)} again (for example ` +
        `max_slot_wal_keep_size = 10GB), then sync.`,
    ]
  }
  return [
    `The server sets no limit on how much of its write-ahead log a replication slot may hold back, so a slot ` +
      `left unread while this computer is off could fill the server's disk. Set ${limitSettings(facts)} (for example ` +
      `max_slot_wal_keep_size = 10GB), then test again: Etlo makes no slot until one is set.`,
  ]
}

function publicationLacks(facts: ServerFacts, names: ReplicationNames, tables: TableName[]): ReadinessLack[] {
  if (facts.makesPublication || tables.length === 0) return []
  const { publication } = facts
  const asked =
    `${facts.user} can't put these tables in a publication, which takes owning them and the CREATE privilege on ` +
    'the database'
  if (publication === 'missing') {
    return [
      {
        kind: 'owner-runs',
        message: `${asked}: ask an owner to run this statement, then test again`,
        statement: createPublication(names, tables),
      },
    ]
  }
  const wanted = new Set(tables.map(shownName))
  const missing = [...wanted].filter((name) => !publication.tables.includes(name))
  const unfollowed = publication.tables.filter((name) => !wanted.has(name))
  if (missing.length > 0 || unfollowed.length > 0) {
    const holds = [
      ...(missing.length > 0 ? [`doesn't hold ${missing.join(', ')}`] : []),
      ...(unfollowed.length > 0 ? [`holds ${unfollowed.join(', ')}, which Etlo doesn't follow`] : []),
    ]
    return [
      {
        kind: 'owner-runs',
        message: `The publication ${names.publication} ${holds.join(' and ')}. ${asked}: ask an owner to run this statement, then test again`,
        statement: setPublicationTables(names, tables),
      },
    ]
  }
  if (!publication.viaRoot) {
    return [
      {
        kind: 'owner-runs',
        message: `The publication ${names.publication} doesn't publish a partitioned table's changes under its own name. ${asked}: ask an owner to run this statement, then test again`,
        statement: publishedViaRoot(names),
      },
    ]
  }
  return []
}

export function lacksOf(
  facts: ServerFacts,
  names: ReplicationNames,
  tables: TableName[],
  slot: SlotMaking,
): ReadinessLack[] {
  const server = (message: string): ReadinessLack => ({ kind: 'server', message })
  const lacks: ReadinessLack[] = []
  if (facts.inRecovery) {
    lacks.push(
      server(
        'The server is a standby (it is in recovery), and a sync by logical replication notes where the ' +
          "write-ahead log stands with a transaction id, which a standby can't give: point the source at the " +
          'primary, or turn logical replication off to read the tables by query',
      ),
    )
  }
  if (facts.walLevel !== 'logical') {
    lacks.push(
      server(
        `The server's wal_level is ${facts.walLevel}, and logical replication needs logical: set wal_level = logical ` +
          '(on RDS, rds.logical_replication = 1 in the parameter group) and restart the server, then test again',
      ),
    )
  }
  if (!facts.mayReplicate) {
    lacks.push(
      server(
        `${facts.user} may not replicate: give it the REPLICATION attribute (alter role ${facts.user} replication; ` +
          `on RDS, grant rds_replication to ${facts.user}), then test again`,
      ),
    )
  }
  if (facts.replicationRefused !== null) {
    lacks.push(
      server(
        `The server didn't take a replication connection (${facts.replicationRefused}). A connection pooler can't ` +
          "carry one: use the database's direct address, not a pooler's, then test again",
      ),
    )
  }
  if (!facts.mayTakeTransactionId) {
    lacks.push(
      server(
        `${facts.user} may not run txid_current(), with which a sync notes where the write-ahead log stands: ` +
          `grant execute on function txid_current() to ${facts.user}, then test again`,
      ),
    )
  }
  const { slots, senders } = facts
  if (slots.ours === 'missing' && slots.taken >= slots.most) {
    lacks.push(
      server(
        `Every replication slot the server allows is taken (${slots.taken} of max_replication_slots ${slots.most}): ` +
          'drop one that is no longer read, or raise max_replication_slots and restart the server',
      ),
    )
  }
  if (senders.taken >= senders.most) {
    lacks.push(
      server(
        `Every replication connection the server allows is open (${senders.taken} of max_wal_senders ${senders.most}): ` +
          'raise max_wal_senders and restart the server, or end one',
      ),
    )
  }
  lacks.push(...limitLack(facts, slot).map(server))
  lacks.push(...publicationLacks(facts, names, tables))
  return lacks
}
