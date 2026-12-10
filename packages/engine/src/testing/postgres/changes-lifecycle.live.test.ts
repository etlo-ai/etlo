import type { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, owner, syncToEnd } from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS, slotHeldElsewhere } from './server.ts'
import { readinessOf, replicatedPostgres, replicatingIn } from './sources.ts'

const LIVE_MS = 120_000

afterEach(cleanup)

async function publishedTables(superuser: SQL, publication: string) {
  const rows = (await superuser.unsafe(
    `select schemaname || '.' || tablename as name from pg_publication_tables where pubname = $1 order by 1`,
    [publication],
  )) as { name: string }[]
  return rows.map(({ name }) => name)
}

async function slotsOf(superuser: SQL, database: string) {
  const rows = (await superuser.unsafe(`select slot_name from pg_replication_slots where database = $1`, [
    database,
  ])) as { slot_name: string }[]
  return rows.map((row) => row.slot_name)
}

async function warningsOf(engine: Engine, id: string) {
  const status = (await engine.sourceStatuses(owner)).find((source) => source.id === id)
  return status?.lastRun?.warnings ?? []
}

const landed = (engine: Engine, id: string, table: string) =>
  duckdbOf(engine).rows<{ id: number; note: string | null; _deleted: boolean }>(
    `select id, note, _deleted from "${id}".${table} order by id`,
  )

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  const replicating = async (...tables: string[]) => replicatingIn(await database(), ...tables)

  const engineFor = () => openTestEngine({ networkAccess: 'private', subprocess: true })

  test(
    'a table without a primary key is read by snapshot on each sync and is kept out of the publication',
    async () => {
      const { superuser, settings } = await replicating('sessions')
      await superuser.unsafe(`
        create table visits (page text, seconds int);
        alter table visits owner to "${settings.user}";
        insert into visits values ('home', 3), ('cart', 9);
        insert into sessions values (1, 'open');
      `)
      const engine = await engineFor()
      const { id, names, first } = await replicatedPostgres(engine, settings, ['sessions', 'visits'])
      expect(first).toMatchObject({ status: 'succeeded', records: 3 })
      expect(await publishedTables(superuser, names.publication)).toEqual(['public.sessions'])

      await superuser.unsafe(`
        delete from visits where page = 'home';
        insert into visits values ('checkout', 4);
        update sessions set note = 'closed';
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 3 })
      expect(await duckdbOf(engine).rows(`select page, seconds from "${id}".visits order by page`)).toEqual([
        { page: 'cart', seconds: 9 },
        { page: 'checkout', seconds: 4 },
      ])
      expect(await landed(engine, id, 'sessions')).toEqual([{ id: 1, note: 'closed', _deleted: false }])
    },
    LIVE_MS,
  )

  test(
    "a table whose replica identity isn't its primary key is read by snapshot on each sync and kept out of the publication, so the application's updates and deletes on it still work",
    async () => {
      const { superuser, settings } = await replicating('tickets', 'ledgers', 'stamps')
      await superuser.unsafe(`
        alter table ledgers replica identity nothing;
        alter table stamps add column code int not null unique;
        alter table stamps replica identity using index stamps_code_key;
        insert into ledgers values (1, 'open'), (2, 'open');
        insert into stamps values (1, 'red', 10), (2, 'blue', 20);
        insert into tickets values (1, 'open');
      `)
      const engine = await engineFor()
      const { id, names, first } = await replicatedPostgres(engine, settings, [
        'tickets',
        'ledgers',
        'stamps',
      ])
      expect(first).toMatchObject({ status: 'succeeded', records: 5 })
      expect(await publishedTables(superuser, names.publication)).toEqual(['public.tickets'])

      await superuser.unsafe(`
        update ledgers set note = 'closed' where id = 1;
        delete from ledgers where id = 2;
        update stamps set id = 3 where id = 1;
        delete from stamps where id = 2;
        update tickets set note = 'closed';
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await landed(engine, id, 'ledgers')).toEqual([
        { id: 1, note: 'closed', _deleted: false },
        { id: 2, note: 'open', _deleted: true },
      ])
      expect(await landed(engine, id, 'stamps')).toEqual([
        { id: 1, note: 'red', _deleted: true },
        { id: 2, note: 'blue', _deleted: true },
        { id: 3, note: 'red', _deleted: false },
      ])
      expect(await landed(engine, id, 'tickets')).toEqual([{ id: 1, note: 'closed', _deleted: false }])
    },
    LIVE_MS,
  )

  test(
    "when the only followed table's replica identity becomes nothing, the sync takes it out of the publication and drops the slot, so the application's updates work and no log is held back, and it is followed again once its identity is back",
    async () => {
      const { superuser, settings } = await replicating('beacons')
      await superuser.unsafe(`insert into beacons values (1, 'on'), (2, 'on')`)
      const engine = await engineFor()
      const { id, names } = await replicatedPostgres(engine, settings, ['beacons'])
      await superuser.unsafe(`alter table beacons replica identity nothing`)

      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })

      expect(await publishedTables(superuser, names.publication)).toEqual([])
      expect(await slotsOf(superuser, settings.database)).not.toContain(names.slot)
      await superuser.unsafe(`update beacons set note = 'off' where id = 1; delete from beacons where id = 2`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await landed(engine, id, 'beacons')).toEqual([
        { id: 1, note: 'off', _deleted: false },
        { id: 2, note: 'on', _deleted: true },
      ])
      expect(await warningsOf(engine, id)).toEqual([])

      await superuser.unsafe(
        `alter table beacons replica identity default; insert into beacons values (3, 'on')`,
      )
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await publishedTables(superuser, names.publication)).toEqual(['public.beacons'])
      expect(await slotsOf(superuser, settings.database)).toContain(names.slot)
      await superuser.unsafe(`delete from beacons where id = 3`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect((await landed(engine, id, 'beacons')).map((row) => [row.id, row._deleted])).toEqual([
        [1, false],
        [2, true],
        [3, true],
      ])
      expect(await warningsOf(engine, id)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    "when the only followed table's replica identity becomes nothing while another connection holds the slot, the sync drops the publication all the same, so the application's updates work, warns that the slot is left, and the table is followed again from a new slot once its identity is back",
    async () => {
      const { superuser, settings } = await replicating('lanterns')
      await superuser.unsafe(`insert into lanterns values (1, 'on'), (2, 'on')`)
      const engine = await engineFor()
      const { id, names } = await replicatedPostgres(engine, settings, ['lanterns'])
      const held = await slotHeldElsewhere(await database(), names)
      await superuser.unsafe(`alter table lanterns replica identity nothing`)

      const busy = await syncToEnd(engine, id)

      expect(busy).toMatchObject({
        status: 'succeeded',
        warnings: [
          expect.stringMatching(
            new RegExp(
              `replication slot ${names.slot} is still in the database.*pg_drop_replication_slot`,
              's',
            ),
          ),
        ],
      })
      expect(await publishedTables(superuser, names.publication)).toEqual([])
      expect(await slotsOf(superuser, settings.database)).toContain(names.slot)
      await superuser.unsafe(
        `update lanterns set note = 'off' where id = 1; delete from lanterns where id = 2`,
      )

      await held.letGo()
      await superuser.unsafe(
        `alter table lanterns replica identity default; insert into lanterns values (3, 'on')`,
      )
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', warnings: [] })
      expect(await landed(engine, id, 'lanterns')).toEqual([
        { id: 1, note: 'off', _deleted: false },
        { id: 2, note: 'on', _deleted: true },
        { id: 3, note: 'on', _deleted: false },
      ])
      expect(await publishedTables(superuser, names.publication)).toEqual(['public.lanterns'])
      await superuser.unsafe(`delete from lanterns where id = 3`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect((await landed(engine, id, 'lanterns')).find((row) => row.id === 3)?._deleted).toBe(true)
    },
    LIVE_MS,
  )

  test(
    "a table added to a replicated source joins the publication, is read by snapshot and then followed, and the tables already followed don't start over",
    async () => {
      const { superuser, settings } = await replicating('teams', 'players')
      await superuser.unsafe(`insert into teams values (1, 'red'), (2, 'blue')`)
      const engine = await engineFor()
      const { id, names } = await replicatedPostgres(engine, settings, ['teams'])
      await superuser.unsafe(`insert into players values (1, 'ana'), (2, 'bo')`)

      await engine.editSource(owner, id, { config: { tables: ['public.teams', 'public.players'] } })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 2 })
      const [run] = await engine.syncHistory(owner, id, 1)
      expect(run?.streams?.map(({ stream, records }) => [stream, records])).toEqual([
        ['teams', 0],
        ['players', 2],
      ])
      expect(await publishedTables(superuser, names.publication)).toEqual(['public.players', 'public.teams'])
      await superuser.unsafe(`update players set note = 'captain' where id = 1`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(await landed(engine, id, 'players')).toEqual([
        { id: 1, note: 'captain', _deleted: false },
        { id: 2, note: 'bo', _deleted: false },
      ])
    },
    LIVE_MS,
  )

  test(
    "a table added that the role doesn't own shows the owner's statement, and is followed once an owner ran it",
    async () => {
      const { superuser, settings } = await replicating('venues')
      await superuser.unsafe(
        `create table seats (id int primary key, note text); insert into seats values (1, 'a1')`,
      )
      const engine = await engineFor()
      const { id, names } = await replicatedPostgres(engine, settings, ['venues'])
      const tables = ['public.venues', 'public.seats']
      const readiness = await readinessOf(engine, settings, tables, names)
      expect(readiness.lacks).toEqual([
        {
          kind: 'owner-runs',
          message: expect.stringContaining(`doesn't hold public.seats`),
          statement: `alter publication "${names.publication}" set table "public"."venues", "public"."seats"`,
        },
      ])
      const statement = (readiness.lacks[0] as { statement: string }).statement
      await expect(engine.editSource(owner, id, { config: { tables } })).rejects.toThrow(statement)

      await superuser.unsafe(statement)
      await engine.editSource(owner, id, { config: { tables } })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      await superuser.unsafe(`insert into seats values (2, 'a2')`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect((await landed(engine, id, 'seats')).map((row) => row.id)).toEqual([1, 2])
    },
    LIVE_MS,
  )

  test(
    'a table taken out of a replicated source leaves the publication and keeps its warehouse table',
    async () => {
      const { superuser, settings } = await replicating('crates', 'pallets')
      await superuser.unsafe(`insert into crates values (1, 'full'); insert into pallets values (1, 'empty')`)
      const engine = await engineFor()
      const { id, names } = await replicatedPostgres(engine, settings, ['crates', 'pallets'])
      expect(await publishedTables(superuser, names.publication)).toEqual(['public.crates', 'public.pallets'])

      await engine.editSource(owner, id, { config: { tables: ['public.crates'] } })
      await superuser.unsafe(`insert into pallets values (2, 'new')`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 0 })
      expect(await publishedTables(superuser, names.publication)).toEqual(['public.crates'])
      expect(await landed(engine, id, 'pallets')).toEqual([{ id: 1, note: 'empty', _deleted: false }])
    },
    LIVE_MS,
  )
})
