import type { ReplicationApproval, ReplicationNames, SourceRead } from '@etlo/connector-sdk'
import type { SecretStore } from '../workspace/secrets.ts'

export type DatabaseIdentity = Record<string, string | null>

export interface ReplicationTarget {
  sourceRead?: Pick<SourceRead, 'databaseBy'> | null
}

const NOT_APPROVED: ReplicationApproval = { status: 'not-approved' }

export const replicationApproved = (names: ReplicationNames | undefined): ReplicationApproval =>
  names ? { status: 'approved', names } : NOT_APPROVED

const REPLICATION_KEY = '_replication'

interface StoredReplication {
  names: ReplicationNames
  database: DatabaseIdentity | null
}

export function databaseIdentity(
  connector: ReplicationTarget,
  config: Record<string, unknown>,
): DatabaseIdentity | null {
  const keys = connector.sourceRead?.databaseBy ?? []
  if (keys.length === 0) return null
  return Object.fromEntries(keys.map((key) => [key, config[key] === undefined ? null : String(config[key])]))
}

function sameDatabase(saved: DatabaseIdentity | null, current: DatabaseIdentity | null) {
  if (saved === null || current === null) return saved === current
  const keys = Object.keys(current)
  return Object.keys(saved).length === keys.length && keys.every((key) => saved[key] === current[key])
}

function parseStoredReplication(raw: string): StoredReplication {
  const parsed = JSON.parse(raw) as StoredReplication | ReplicationNames
  if ('names' in parsed) return parsed
  return { names: parsed, database: null }
}

export async function readReplicationApproval(
  store: SecretStore,
  scope: string,
  database: DatabaseIdentity | null,
): Promise<ReplicationApproval> {
  const saved = await store.get(scope, REPLICATION_KEY)
  if (saved === null) return NOT_APPROVED
  const stored = parseStoredReplication(saved)
  if (!sameDatabase(stored.database, database)) return NOT_APPROVED
  return { status: 'approved', names: stored.names }
}

export async function readStoredReplicationNames(
  store: SecretStore,
  scope: string,
): Promise<ReplicationNames | null> {
  const saved = await store.get(scope, REPLICATION_KEY)
  if (saved === null) return null
  return parseStoredReplication(saved).names
}

export async function writeReplicationApproval(
  store: SecretStore,
  scope: string,
  replication: ReplicationApproval,
  database: DatabaseIdentity | null,
) {
  if (replication.status === 'approved') {
    const stored: StoredReplication = { names: replication.names, database }
    await store.set(scope, REPLICATION_KEY, JSON.stringify(stored))
  } else {
    await store.delete(scope, REPLICATION_KEY).catch(() => {})
  }
}

export function deleteReplicationApproval(store: SecretStore, scope: string) {
  return store.delete(scope, REPLICATION_KEY).catch(() => {})
}
