import type { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, owner, syncToEnd } from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS, type ReaderSettings } from './server.ts'
import { readinessOf, replicatedDraft, replicatedPostgres, replicatingIn } from './sources.ts'

const LIVE_MS = 120_000

const QUIET_SYNC_MS = 8_000

const SNAPSHOT_ROWS = 20_000

afterEach(cleanup)

interface Slot {
  confirmed: string
  active: boolean
}

async function slotOf(superuser: SQL, slot: string): Promise<Slot | null> {
  const [found] = (await superuser.unsafe(
    `select confirmed_flush_lsn::text as confirmed, active from pg_replication_slots where slot_name = $1`,
    [slot],
  )) as Slot[]
  return found ?? null
}

async function slotsOf(superuser: SQL, database: string) {
  const rows = (await superuser.unsafe(`select slot_name from pg_replication_slots where database = $1`, [
    database,
  ])) as { slot_name: string }[]
  return rows.map((row) => row.slot_name)
}

async function insertPosition(superuser: SQL) {
  const [row] = (await superuser.unsafe(`select pg_current_wal_insert_lsn()::text as position`)) as {
    position: string
  }[]
  return lsn(row!.position)
}

function lsn(text: string) {
  const [high = '0', low = '0'] = text.split('/')
  return (BigInt(`0x${high}`) << 32n) | BigInt(`0x${low}`)
}

function whenRecordsArrive(engine: Engine, then: () => void) {
  const stop = engine.subscribe(owner, (event) => {
    if (event.type !== 'sync' || !/all tables: [1-9][\d,]* records/.test(event.message ?? '')) return
    stop()
    then()
  })
}

const landed = (engine: Engine, id: string, table: string) =>
  duckdbOf(engine).rows<{ id: number; note: string | null; _deleted: boolean }>(
    `select id, note, _deleted from "${id}".${table} order by id`,
  )

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  async function replicating(...tables: string[]) {
    return replicatingIn(await database(), ...tables)
  }

  const engineFor = (limits?: NonNullable<Parameters<typeof openTestEngine>[0]>['limits']) =>
    openTestEngine({ networkAccess: 'private', subprocess: true, ...(limits && { limits }) })

  async function added(engine: Engine, settings: ReaderSettings, tables: string[]) {
    return replicatedPostgres(engine, settings, tables)
  }

  test(
    'the first sync makes the slot and reads the tables; a later one applies the inserts, updates and deletes committed since, for all tables together',
    async () => {
      const { superuser, settings } = await replicating('shipments', 'parcels')
      await superuser.unsafe(`
        insert into shipments values (1, 'packed'), (2, 'packed'), (3, 'packed');
        insert into parcels values (10, 'small');
      `)
      const engine = await engineFor()
      const { id, first, names } = await added(engine, settings, ['shipments', 'parcels'])
      expect(first).toMatchObject({ status: 'succeeded', records: 4 })
      expect(await slotOf(superuser, names.slot)).toMatchObject({ active: false })

      await superuser.unsafe(`
        begin;
        insert into shipments values (4, 'packed');
        update shipments set note = 'shipped' where id = 1;
        delete from shipments where id = 2;
        insert into parcels values (11, 'large');
        commit;
      `)
      const later = await syncToEnd(engine, id)
      expect(later).toMatchObject({ status: 'succeeded', records: 4 })
      expect(await landed(engine, id, 'shipments')).toEqual([
        { id: 1, note: 'shipped', _deleted: false },
        { id: 2, note: 'packed', _deleted: true },
        { id: 3, note: 'packed', _deleted: false },
        { id: 4, note: 'packed', _deleted: false },
      ])
      expect((await landed(engine, id, 'parcels')).map((row) => row.id)).toEqual([10, 11])
      expect(await slotOf(superuser, names.slot)).toMatchObject({ active: false })
      const status = (await engine.sourceStatuses(owner)).find((source) => source.id === id)
      expect(status?.streamHealth.map(({ stream, health }) => [stream, health])).toEqual([
        ['shipments', 'fresh'],
        ['parcels', 'fresh'],
      ])
      const history = await engine.syncHistory(owner, id, 5)
      expect(history.map((run) => [run.status, run.records])).toEqual([
        ['succeeded', 4],
        ['succeeded', 4],
      ])
    },
    LIVE_MS,
  )
  test(
    'a role that may not replicate is told so, in its own message, and no slot is made',
    async () => {
      const own = await databaseOfItsOwn(version)
      const { superuser, settings } = own
      await superuser.unsafe(
        `create table plain (id int primary key); alter table plain owner to "${settings.user}"`,
      )
      await superuser.unsafe(`grant create on database "${settings.database}" to "${settings.user}"`)
      const engine = await engineFor()
      const readiness = await readinessOf(engine, settings, ['plain'])
      expect(readiness.lacks.map((lack) => lack.message)).toEqual([
        expect.stringContaining(`alter role ${settings.user} replication`),
      ])
      const tested = await engine.testSource(owner, {
        ...replicatedDraft(settings, ['plain']),
        replicationNames: readiness.names,
      })
      expect(tested).toMatchObject({
        status: 'failed',
        failed: { stage: 'replication', message: expect.stringContaining('may not replicate') },
      })
      const creating = engine.createSource(owner, {
        name: 'Plain',
        ...replicatedDraft(settings, ['plain']),
        approvedReplication: readiness.names,
      })
      await expect(creating).rejects.toThrow(`alter role ${settings.user} replication`)
      expect(await slotsOf(superuser, settings.database)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    'a role that may not run txid_current(), with which a sync notes its position, is told so before any slot is made',
    async () => {
      const { superuser, settings } = await replicatingIn(await databaseOfItsOwn(version), 'meters')
      await superuser.unsafe('revoke execute on function txid_current() from public')
      const engine = await engineFor()
      const readiness = await readinessOf(engine, settings, ['meters'])
      expect(readiness.lacks.map((lack) => lack.message)).toEqual([
        expect.stringContaining(`grant execute on function txid_current() to ${settings.user}`),
      ])
      const creating = engine.createSource(owner, {
        name: 'Meters',
        ...replicatedDraft(settings, ['meters']),
        approvedReplication: readiness.names,
      })
      await expect(creating).rejects.toThrow('txid_current()')
      expect(await slotsOf(superuser, settings.database)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    "a role that can't make the publication is shown the statement for an owner, and the test passes once an owner ran it",
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(
        `create table invoices (id int primary key, note text); insert into invoices values (1, 'due')`,
      )
      const engine = await engineFor()
      const first = await readinessOf(engine, settings, ['invoices'])
      const [lack] = first.lacks
      expect(lack).toEqual({
        kind: 'owner-runs',
        message: expect.stringContaining('ask an owner'),
        statement: `create publication "${first.names.publication}" for table "public"."invoices" with (publish_via_partition_root = true)`,
      })
      const approvedNow = {
        name: 'Invoices',
        ...replicatedDraft(settings, ['invoices']),
        approvedReplication: first.names,
      }
      await expect(engine.createSource(owner, approvedNow)).rejects.toThrow('ask an owner')

      const tested = await engine.testSource(owner, {
        ...replicatedDraft(settings, ['invoices']),
        replicationNames: first.names,
      })
      expect(tested).toMatchObject({ status: 'failed', failed: { stage: 'replication' } })
      expect(tested.notes).toContainEqual({
        kind: 'script',
        message: lack!.message,
        script: first.statements[0]!.statement,
      })

      await superuser.unsafe(first.statements[0]!.statement)
      expect((await readinessOf(engine, settings, ['invoices'], first.names)).lacks).toEqual([])
      const { result } = await engine.createSource(owner, approvedNow)
      expect(await syncToEnd(engine, result.id)).toMatchObject({ status: 'succeeded', records: 1 })
      await superuser.unsafe(`update invoices set note = 'paid'`)
      expect(await syncToEnd(engine, result.id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(await duckdbOf(engine).rows(`select id, note from "${result.id}".invoices order by id`)).toEqual(
        [{ id: 1, note: 'paid' }],
      )
    },
    LIVE_MS,
  )

  test(
    'a sync with nothing new ends quickly and still moves the slot forward, past what other tables wrote',
    async () => {
      const { superuser, settings } = await replicating('quiet')
      await superuser.unsafe(`create table noisy (id int)`)
      const engine = await engineFor()
      const { id, names } = await added(engine, settings, ['quiet'])
      await superuser.unsafe(`insert into noisy select generate_series(1, 1000)`)
      const written = await insertPosition(superuser)

      const startedMs = performance.now()
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 0 })
      expect(performance.now() - startedMs).toBeLessThan(QUIET_SYNC_MS)
      expect(lsn((await slotOf(superuser, names.slot))!.confirmed)).toBeGreaterThanOrEqual(written)
    },
    LIVE_MS,
  )

  test(
    'a row changed while the first sync reads its table ends in its latest state',
    async () => {
      const { superuser, settings } = await replicating('readings')
      await superuser.unsafe(
        `insert into readings select i, 'first' from generate_series(1, ${SNAPSHOT_ROWS}) i; analyze readings`,
      )
      const engine = await engineFor({ progressEveryMs: 0 })
      const changed = Promise.withResolvers<void>()
      whenRecordsArrive(engine, () => {
        superuser
          .unsafe(
            `update readings set note = 'changed' where id in (1, ${SNAPSHOT_ROWS}); delete from readings where id = 2`,
          )
          .then(() => changed.resolve(), changed.reject)
      })
      const { id, first } = await added(engine, settings, ['readings'])
      await changed.promise
      expect(first.status).toBe('succeeded')
      const rows = new Map((await landed(engine, id, 'readings')).map((row) => [row.id, row]))
      expect([1, 2, SNAPSHOT_ROWS].map((key) => [rows.get(key)?.note, rows.get(key)?._deleted])).toEqual([
        ['changed', false],
        ['first', true],
        ['changed', false],
      ])
    },
    LIVE_MS,
  )
})
