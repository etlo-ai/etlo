import type { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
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
import { databaseOfItsOwn, POSTGRES_VERSIONS, slotHeldElsewhere } from './server.ts'
import { readinessOf, replicatedDraft, replicatedPostgres, replicatingIn } from './sources.ts'

const LIVE_MS = 120_000

afterEach(cleanup)

async function slotsOf(superuser: SQL, database: string) {
  const rows = (await superuser.unsafe(`select slot_name from pg_replication_slots where database = $1`, [
    database,
  ])) as { slot_name: string }[]
  return rows.map((row) => row.slot_name)
}

async function publicationsOf(superuser: SQL) {
  const rows = (await superuser.unsafe(`select pubname from pg_publication`)) as { pubname: string }[]
  return rows.map((row) => row.pubname)
}

const landed = (engine: Engine, id: string, table: string) =>
  duckdbOf(engine).rows<{ id: number; note: string | null; _deleted: boolean }>(
    `select id, note, _deleted from "${id}".${table} order by id`,
  )

describe.if(POSTGRES_VERSIONS.includes('19'))(
  'a server whose limit on what a slot may hold back is one megabyte',
  () => {
    const database = onceForAllTests(() => databaseOfItsOwn('19', 'one megabyte'))

    async function walStatusOf(superuser: SQL, slot: string) {
      const [found] = (await superuser.unsafe(
        `select wal_status as status from pg_replication_slots where slot_name = $1`,
        [slot],
      )) as { status: string }[]
      return found?.status ?? null
    }

    test(
      'invalidates a slot that holds back more, and the next sync makes a new one and reads every table again',
      async () => {
        const { superuser, settings } = await replicatingIn(await database(), 'tickets')
        await superuser.unsafe(
          `insert into tickets values (1, 'open'), (2, 'open'); create table filler (id int)`,
        )
        const engine = await openTestEngine({ networkAccess: 'private' })
        const { id, names } = await replicatedPostgres(engine, settings, ['tickets'])
        await superuser.unsafe(`delete from tickets where id = 2; update tickets set note = 'closed'`)
        await until(
          async () => {
            await superuser.unsafe(`insert into filler select generate_series(1, 50000)`)
            await superuser.unsafe(`select pg_switch_wal()`)
            await superuser.unsafe(`checkpoint`)
            return walStatusOf(superuser, names.slot)
          },
          (status) => status === 'lost',
          60_000,
        )

        const repaired = await syncToEnd(engine, id)

        expect(repaired).toMatchObject({
          status: 'succeeded',
          warnings: [
            expect.stringMatching(
              new RegExp(
                `^The server invalidated the replication slot ${names.slot}.*max_slot_wal_keep_size`,
              ),
            ),
          ],
        })
        expect(await landed(engine, id, 'tickets')).toEqual([
          { id: 1, note: 'closed', _deleted: false },
          { id: 2, note: 'open', _deleted: true },
        ])
        expect(await walStatusOf(superuser, names.slot)).not.toBe('lost')
      },
      LIVE_MS,
    )
  },
)

describe.if(POSTGRES_VERSIONS.includes('19'))(
  'a server that sets no limit on what a slot may hold back',
  () => {
    const database = onceForAllTests(async () => {
      const own = await databaseOfItsOwn('19', 'uncapped')
      await slotLimitSet(own.superuser, 'none')
      return own
    })

    async function slotLimitSet(superuser: SQL, limit: '1GB' | 'none') {
      await superuser.unsafe(
        limit === 'none'
          ? 'alter system reset max_slot_wal_keep_size'
          : `alter system set max_slot_wal_keep_size = '${limit}'`,
      )
      await superuser.unsafe('select pg_reload_conf()')
      const wanted = limit === 'none' ? '-1' : '1024'
      await until(
        async () => {
          const [row] = (await superuser.unsafe(
            `select setting from pg_settings where name = 'max_slot_wal_keep_size'`,
          )) as { setting: string }[]
          return row?.setting
        },
        (setting) => setting === wanted,
      )
    }

    async function slotLimitedUntilCleanup(superuser: SQL) {
      await slotLimitSet(superuser, '1GB')
      onCleanup(() => slotLimitSet(superuser, 'none'))
    }

    test(
      'a server that stops setting a limit between two syncs loses the slot: the sync drops it and says which setting to set again, and once it is set the next sync reads the tables again by snapshot',
      async () => {
        const { superuser, settings } = await replicatingIn(
          await databaseOfItsOwn('19', 'uncapped'),
          'beacons',
        )
        await superuser.unsafe(`insert into beacons values (1, 'lit'), (2, 'lit')`)
        await slotLimitedUntilCleanup(superuser)
        const engine = await openTestEngine({ networkAccess: 'private' })
        const { id, names, first } = await replicatedPostgres(engine, settings, ['beacons'])
        expect(first).toMatchObject({ status: 'succeeded', records: 2 })
        await superuser.unsafe(`delete from beacons where id = 2; update beacons set note = 'out'`)

        await slotLimitSet(superuser, 'none')
        const dropped = await syncToEnd(engine, id)

        expect(dropped).toMatchObject({
          status: 'failed',
          error: expect.stringMatching(
            new RegExp(
              `dropped the replication slot ${names.slot}.*disk.*max_slot_wal_keep_size is -1.*` +
                'Set max_slot_wal_keep_size or idle_replication_slot_timeout again.*reads the followed tables again by snapshot',
              's',
            ),
          ),
        })
        expect(await slotsOf(superuser, settings.database)).toEqual([])
        expect(await publicationsOf(superuser)).toContain(names.publication)
        const stillUncapped = await syncToEnd(engine, id)
        expect(stillUncapped).toMatchObject({
          status: 'failed',
          error: expect.stringMatching(/sets no limit.*makes no slot until one is set/),
        })

        await slotLimitSet(superuser, '1GB')
        const repaired = await syncToEnd(engine, id)

        expect(repaired).toMatchObject({ status: 'succeeded', warnings: [] })
        expect(await landed(engine, id, 'beacons')).toEqual([
          { id: 1, note: 'out', _deleted: false },
          { id: 2, note: 'lit', _deleted: true },
        ])
        expect(await slotsOf(superuser, settings.database)).toEqual([names.slot])
      },
      LIVE_MS,
    )

    test(
      'a held slot that the server can no longer let go of is named in the failure with the statement that drops it',
      async () => {
        const own = await databaseOfItsOwn('19', 'uncapped')
        const { superuser, settings } = await replicatingIn(own, 'buoys')
        await superuser.unsafe(`insert into buoys values (1, 'afloat')`)
        await slotLimitedUntilCleanup(superuser)
        const engine = await openTestEngine({ networkAccess: 'private' })
        const { id, names } = await replicatedPostgres(engine, settings, ['buoys'])
        await slotHeldElsewhere(own, names)

        await slotLimitSet(superuser, 'none')
        const refused = await syncToEnd(engine, id)

        expect(refused).toMatchObject({
          status: 'failed',
          error: expect.stringMatching(
            new RegExp(
              `couldn't drop the replication slot ${names.slot}.*select pg_drop_replication_slot\\('${names.slot}'\\)`,
              's',
            ),
          ),
        })
        expect(await slotsOf(superuser, settings.database)).toEqual([names.slot])
      },
      LIVE_MS,
    )

    test(
      'gets no slot, and is told which settings would set a limit',
      async () => {
        const { superuser, settings } = await database()
        await superuser.unsafe(`alter role "${settings.user}" replication`)
        await superuser.unsafe(`grant create on database "${settings.database}" to "${settings.user}"`)
        await superuser.unsafe(
          `create table capped (id int primary key); alter table capped owner to "${settings.user}"`,
        )
        const engine = await openTestEngine({ networkAccess: 'private' })
        const readiness = await readinessOf(engine, settings, ['capped'])
        expect(readiness.lacks.map((lack) => lack.message)).toEqual([
          expect.stringMatching(/max_slot_wal_keep_size or idle_replication_slot_timeout.*makes no slot/),
        ])
        const creating = engine.createSource(owner, {
          name: 'Uncapped',
          ...replicatedDraft(settings, ['capped']),
          approvedReplication: readiness.names,
        })
        await expect(creating).rejects.toThrow('max_slot_wal_keep_size')
        expect(await slotsOf(superuser, settings.database)).toEqual([])
      },
      LIVE_MS,
    )

    test(
      'a held slot that moved past the stored position is dropped, and the sync says so and which setting would set a limit',
      async () => {
        const { superuser, settings } = await replicatingIn(await database(), 'drifted')
        await superuser.unsafe(`insert into drifted values (1, 'a')`)
        await slotLimitedUntilCleanup(superuser)
        const engine = await openTestEngine({ networkAccess: 'private' })
        const { id, names, first } = await replicatedPostgres(engine, settings, ['drifted'])
        expect(first).toMatchObject({ status: 'succeeded' })

        await superuser.unsafe(`insert into drifted values (2, 'b')`)
        await superuser.unsafe(`select pg_switch_wal()`)
        await superuser.unsafe(`select pg_replication_slot_advance($1, pg_current_wal_flush_lsn())`, [
          names.slot,
        ])
        await slotLimitSet(superuser, 'none')
        const refused = await syncToEnd(engine, id)

        expect(refused).toMatchObject({
          status: 'failed',
          error: expect.stringMatching(
            new RegExp(
              `dropped the replication slot ${names.slot}, which it had lost.*max_slot_wal_keep_size.*makes no new slot`,
              's',
            ),
          ),
        })
        expect(await slotsOf(superuser, settings.database)).toEqual([])
      },
      LIVE_MS,
    )
  },
)
