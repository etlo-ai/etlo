import { afterEach, describe, expect, test } from 'bun:test'
import type { ConnectionTest } from '@etlo/connector-sdk'
import {
  cleanup,
  duckdbOf,
  onCleanup,
  onceForAllTests,
  openTestEngine,
  owner,
  syncToEnd,
  until,
} from '../harness.ts'
import { testBastion } from '../ssh-bastion.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS, type ReaderSettings } from './server.ts'
import { confirmedAddress, replicatingIn } from './sources.ts'

const LIVE_MS = 60_000

const BASTION_PASSWORD = 'bastion-pass-6620'

afterEach(cleanup)

async function throughABastion(settings: ReaderSettings) {
  const bastion = await testBastion({ password: BASTION_PASSWORD })
  onCleanup(() => bastion.close())
  const bastionName = `127.0.0.1:${bastion.port}`
  const tunnel = {
    connect: 'ssh-tunnel',
    sshHost: '127.0.0.1',
    sshPort: bastion.port,
    sshUser: 'etlo',
    sshSignIn: 'password',
    sshPassword: BASTION_PASSWORD,
  }
  const engine = await openTestEngine({ networkAccess: 'private' })
  const input = (more: Record<string, unknown>) => ({
    connector: 'postgres',
    config: { ...settings, ...tunnel, ...more },
    confirmedHosts: [confirmedAddress(settings), bastionName],
  })
  return { engine, bastion, bastionName, input }
}

const stagesOf = (test: ConnectionTest) => test.passed.map(({ stage }) => stage)

describe.each(POSTGRES_VERSIONS)('Postgres %s through an SSH tunnel', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  test(
    "asks to accept the bastion's key, then passes every stage with TLS verified against the database's own name",
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe('create table tunnelled_orders (id int primary key, total int)')
      const { engine, bastion, bastionName, input } = await throughABastion(settings)

      const first = await engine.testSource(owner, input({ tables: ['tunnelled_orders'] }))
      expect(first.status).toBe('key-to-accept')
      expect(stagesOf(first)).toEqual(['bastion'])

      const acceptedHostKeys = { [bastionName]: bastion.fingerprint }
      const passed = await engine.testSource(owner, {
        ...input({ tables: ['tunnelled_orders'] }),
        acceptedHostKeys,
      })
      expect(passed.status).toBe('passed')
      expect(stagesOf(passed)).toEqual([
        'bastion',
        'host-key',
        'bastion-sign-in',
        'forward',
        'port',
        'tls',
        'sign-in',
        'database',
        'server',
        'reads',
      ])
      expect(passed.passed.find(({ stage }) => stage === 'tls')?.message).toStartWith(
        'Verified the certificate of localhost',
      )
      expect(bastion.forwarded).toContainEqual({ host: 'localhost', port: settings.port })
    },
    LIVE_MS,
  )

  test(
    'a sync reads the table through the bastion, with TLS verified or off',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe('create table tunnelled_items (id int primary key, name text)')
      await superuser.unsafe("insert into tunnelled_items values (1, 'bolt'), (2, 'nut')")
      for (const tls of ['verified', 'off'] as const) {
        const { engine, bastion, bastionName, input } = await throughABastion(settings)
        const acceptedHostKeys = { [bastionName]: bastion.fingerprint }
        const { result: source } = await engine.createSource(owner, {
          ...input({ tables: ['tunnelled_items'], tls }),
          name: 'Shop',
          acceptedHostKeys,
        })
        const run = await syncToEnd(engine, source.id)
        expect(run.status).toBe('succeeded')
        const rows = await duckdbOf(engine).rows(
          `select id, name from "${source.id}".tunnelled_items order by id`,
        )
        expect(rows).toEqual([
          { id: 1, name: 'bolt' },
          { id: 2, name: 'nut' },
        ])
      }
    },
    LIVE_MS,
  )

  test(
    'a replicated source makes its slot, applies the changes and drops its slot when deleted, all through the bastion, replicating on an SSH connection of its own',
    async () => {
      const { superuser, settings } = await replicatingIn(await database(), 'tunnelled_parcels')
      await superuser.unsafe("insert into tunnelled_parcels values (1, 'small'), (2, 'large')")
      const { engine, bastion, bastionName, input } = await throughABastion(settings)
      const acceptedHostKeys = { [bastionName]: bastion.fingerprint }
      const draft = { ...input({ tables: ['tunnelled_parcels'], changes: 'replication' }), acceptedHostKeys }
      const readiness = await engine.sourceReadiness(owner, draft)
      if (readiness.status !== 'loaded') throw new Error(`The readiness check failed: ${readiness.message}`)
      expect(readiness.lacks).toEqual([])
      const { result: source } = await engine.createSource(owner, {
        ...draft,
        name: 'Shop',
        approvedReplication: readiness.names,
      })
      expect(await syncToEnd(engine, source.id)).toMatchObject({ status: 'succeeded', records: 2 })

      await superuser.unsafe(`
        insert into tunnelled_parcels values (3, 'medium');
        update tunnelled_parcels set note = 'tiny' where id = 1;
        delete from tunnelled_parcels where id = 2;
      `)
      expect(await syncToEnd(engine, source.id)).toMatchObject({ status: 'succeeded', records: 3 })
      const rows = await duckdbOf(engine).rows(
        `select id, note from "${source.id}".tunnelled_parcels order by id`,
      )
      expect(rows).toEqual([
        { id: 1, note: 'tiny' },
        { id: 3, note: 'medium' },
      ])
      expect(bastion.mostConnectionsAtOnce()).toBeGreaterThanOrEqual(2)
      await until(
        () => bastion.connections(),
        (open) => open === 0,
      )
      const [slot] = (await superuser.unsafe('select active from pg_replication_slots where slot_name = $1', [
        readiness.names.slot,
      ])) as { active: boolean }[]
      expect(slot).toEqual({ active: false })

      expect((await engine.deleteSource(owner, source.id)).left).toEqual([])
      const slotsLeft = await superuser.unsafe('select 1 from pg_replication_slots where slot_name = $1', [
        readiness.names.slot,
      ])
      expect(slotsLeft).toHaveLength(0)
    },
    LIVE_MS,
  )
})
