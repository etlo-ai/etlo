import type { ReplicationNames } from '@etlo/connector-sdk'
import type { Engine } from '../../engine.ts'
import { owner, syncToEnd } from '../harness.ts'
import type { LiveDatabase, ReaderSettings } from './server.ts'

export const confirmedAddress = ({ host, port }: Pick<ReaderSettings, 'host' | 'port'>) => `${host}:${port}`

export async function addedPostgres(
  engine: Engine,
  settings: ReaderSettings,
  tables: string[],
  more: Record<string, unknown> = {},
) {
  const { result: source } = await engine.createSource(owner, {
    name: 'Shop',
    connector: 'postgres',
    config: { ...settings, tables, ...more },
    deletes: 'mark',
    confirmedHosts: [confirmedAddress(settings)],
  })
  return { id: source.id, first: await syncToEnd(engine, source.id) }
}

export const replicatedDraft = (settings: ReaderSettings, tables: string[]) => ({
  connector: 'postgres',
  config: { ...settings, tables, changes: 'replication' },
  confirmedHosts: [confirmedAddress(settings)],
})

export async function readinessOf(
  engine: Engine,
  settings: ReaderSettings,
  tables: string[],
  replicationNames?: ReplicationNames,
) {
  const draft = { ...replicatedDraft(settings, tables), ...(replicationNames ? { replicationNames } : {}) }
  const readiness = await engine.sourceReadiness(owner, draft)
  if (readiness.status !== 'loaded') throw new Error(`The readiness check failed: ${readiness.message}`)
  return readiness
}

export async function replicatedPostgres(engine: Engine, settings: ReaderSettings, tables: string[]) {
  const { names } = await readinessOf(engine, settings, tables)
  const { result: source } = await engine.createSource(owner, {
    name: 'Shop',
    ...replicatedDraft(settings, tables),
    deletes: 'mark',
    approvedReplication: names,
  })
  return { id: source.id, names, first: await syncToEnd(engine, source.id) }
}

export async function replicatingIn({ superuser, settings }: LiveDatabase, ...tables: string[]) {
  await superuser.unsafe(`alter role "${settings.user}" replication`)
  await superuser.unsafe(`grant create on database "${settings.database}" to "${settings.user}"`)
  for (const table of tables) {
    await superuser.unsafe(`
      create table ${table} (id int primary key, note text);
      alter table ${table} owner to "${settings.user}";
    `)
  }
  return { superuser, settings }
}
