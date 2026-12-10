import {
  errorMessage,
  type ConnectorContext,
  type LeftInSource,
  type ReplicationNames,
} from '@etlo/connector-sdk'
import { Database } from '../database.ts'
import { slotOf } from './facts.ts'
import { dropPublication, dropSlot } from './readiness.ts'

type PublicationDrop = 'once the slot is gone' | 'whether or not the slot is'

type PublicationOwner = 'missing' | 'this role' | { owner: string }

const PUBLICATION_OWNER = `
  select pg_get_userbyid(p.pubowner) as owner, p.pubowner = r.oid as ours
  from pg_publication p, pg_roles r where p.pubname = $1 and r.rolname = current_user`

async function publicationOwnerOf(
  db: Database,
  { publication }: ReplicationNames,
): Promise<PublicationOwner> {
  const [found] = await db.rows<{ owner: string; ours: boolean }>(PUBLICATION_OWNER, [publication])
  if (!found) return 'missing'
  return found.ours ? 'this role' : { owner: found.owner }
}

const slotLeft = ({ slot }: ReplicationNames, why: string) =>
  `The replication slot ${slot} is still in the database, since Etlo couldn't drop it (${why}). It holds back ` +
  `the server's write-ahead log until it is dropped or the server's limit drops it: run this as a role that may ` +
  'replicate.'

const publicationLeft = ({ publication }: ReplicationNames, why: string) =>
  `The publication ${publication} is still in the database, since Etlo couldn't drop it (${why}): run this as ` +
  'its owner.'

const publicationAfterSlot = ({ publication }: ReplicationNames) =>
  `The publication ${publication} is still in the database, since Etlo drops it only once the slot is gone: run ` +
  'this as its owner after the slot is dropped.'

const ownersPublication = ({ publication }: ReplicationNames, owner: string) =>
  `The publication ${publication} was made by ${owner}, who owns its tables, so Etlo leaves it: ask them to run ` +
  'this to drop it.'

async function droppedSlot(db: Database, names: ReplicationNames): Promise<LeftInSource[]> {
  try {
    if ((await slotOf(db, names)).status !== 'missing') await db.approved(dropSlot(names))
    return []
  } catch (error) {
    return [{ what: slotLeft(names, errorMessage(error)), statement: dropSlot(names), madeBy: 'etlo' }]
  }
}

async function droppedPublication(db: Database, names: ReplicationNames): Promise<LeftInSource[]> {
  const statement = dropPublication(names)
  try {
    const owner = await publicationOwnerOf(db, names)
    if (owner === 'missing') return []
    if (owner !== 'this role') {
      return [{ what: ownersPublication(names, owner.owner), statement, madeBy: 'owner' }]
    }
    await db.approved(statement)
    return []
  } catch (error) {
    return [{ what: publicationLeft(names, errorMessage(error)), statement, madeBy: 'etlo' }]
  }
}

export async function cleanedUp(
  ctx: ConnectorContext,
  names: ReplicationNames,
  publication: PublicationDrop,
): Promise<LeftInSource[]> {
  let db: Database
  try {
    db = await Database.open(ctx)
  } catch (error) {
    const why = `the database couldn't be reached: ${errorMessage(error)}`
    return [
      { what: slotLeft(names, why), statement: dropSlot(names), madeBy: 'etlo' },
      { what: publicationLeft(names, why), statement: dropPublication(names), madeBy: 'etlo' },
    ]
  }
  try {
    const slotStays = await droppedSlot(db, names)
    if (slotStays.length === 0 || publication === 'whether or not the slot is') {
      return [...slotStays, ...(await droppedPublication(db, names))]
    }
    return [
      ...slotStays,
      { what: publicationAfterSlot(names), statement: dropPublication(names), madeBy: 'etlo' },
    ]
  } finally {
    await db.close()
  }
}
