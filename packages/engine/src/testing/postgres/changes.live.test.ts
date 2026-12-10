import type { SQL } from 'bun'
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import {
  cleanup,
  duckdbOf,
  onceForAllTests,
  openTestEngine,
  owner,
  syncToEnd,
  until,
  workspaceOf,
} from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS, slotHeldElsewhere } from './server.ts'
import { addedPostgres, readinessOf, replicatedPostgres, replicatingIn } from './sources.ts'

const LIVE_MS = 120_000

const LARGE_TEXT_CHARACTERS = 200_000

const MILLION = 1_000_000

const MILLION_MS = 300_000

const WIDE_NOTE_CHARACTERS = 200

const MOST_CONNECTOR_BYTES = 300 * 1024 * 1024

const SAMPLE_EVERY_MS = 100

const HELD_FOR_MS = 3_000

const SENDER_TIMEOUT_SECONDS = 2

const BULK_ROWS = 100_000

const SCHEDULED_SNAPSHOT_DAYS = 7

const DAY_MS = 24 * 60 * 60 * 1000

const SPLIT_ID = 1_000_000

afterEach(cleanup)

function connectorMemory() {
  let peakBytes = 0
  const sample = () => {
    const children = Bun.spawnSync(['pgrep', '-P', String(process.pid)])
      .stdout.toString()
      .trim()
    if (children === '') return
    const sizes = Bun.spawnSync(['ps', '-o', 'rss=', '-p', children.split('\n').join(',')]).stdout.toString()
    for (const kilobytes of sizes.split('\n').filter((line) => line.trim() !== '')) {
      peakBytes = Math.max(peakBytes, Number(kilobytes) * 1024)
    }
  }
  const timer = setInterval(sample, SAMPLE_EVERY_MS)
  return {
    stop() {
      clearInterval(timer)
      return peakBytes
    },
  }
}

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

async function snapshotCheckpoint(engine: Engine, id: string, stream: string) {
  const [saved] = await duckdbOf(engine).rows<{ state: string }>(
    `select state::varchar as state from _sync.source_state where source_id = $id`,
    { id },
  )
  const progress = saved && (JSON.parse(saved.state) as { tables?: Record<string, unknown> }).tables?.[stream]
  const checkpoint = (progress as { checkpoint?: { after?: string[] } | null } | undefined)?.checkpoint
  return checkpoint?.after ? Number(checkpoint.after[0]) : null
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
    "an update that didn't touch a large text or JSON value keeps it, and a row deleted before it could be fetched is left to its delete",
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create table articles (id int primary key, title text, body text, meta jsonb);
        alter table articles alter column body set storage external, alter column meta set storage external;
        alter table articles owner to "${settings.user}";
        insert into articles
          select i, 'draft', repeat(i::text, ${LARGE_TEXT_CHARACTERS}),
            jsonb_build_object('words', repeat('w', ${LARGE_TEXT_CHARACTERS}))
          from generate_series(1, 2) i;
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['articles'])

      await superuser.unsafe(`
        update articles set title = 'published';
        delete from articles where id = 2;
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      const rows = await duckdbOf(engine).rows<{
        id: number
        title: string
        body: number
        words: number
        _deleted: boolean
      }>(
        `select id, title, length(body)::int as body, length(meta->>'words')::int as words, _deleted
         from "${id}".articles order by id`,
      )
      expect(rows).toEqual([
        {
          id: 1,
          title: 'published',
          body: LARGE_TEXT_CHARACTERS,
          words: LARGE_TEXT_CHARACTERS,
          _deleted: false,
        },
        { id: 2, title: 'draft', body: LARGE_TEXT_CHARACTERS, words: LARGE_TEXT_CHARACTERS, _deleted: true },
      ])
    },
    LIVE_MS,
  )

  test(
    'a replicated money, array or composite value lands as the same value a snapshot of the row lands',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create type dimensions as (width int, label text);
        create table goods (id int primary key, price money, sizes int[], box dimensions);
        alter table goods owner to "${settings.user}";
        insert into goods values (1, 12.5, '{1,2}', row(3, 'small'));
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['goods'])
      await superuser.unsafe(`
        insert into goods values (2, 1234.75, '{4,5,6}', row(7, 'large "box"'));
        update goods set price = 99.99, sizes = '{9}' where id = 1;
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 2 })
      const snapshot = await addedPostgres(engine, settings, ['goods'])
      expect(snapshot.first.status).toBe('succeeded')
      const values = (source: string) =>
        duckdbOf(engine).rows(
          `select id, price::varchar as price, sizes::varchar as sizes, box::varchar as box
           from "${source}".goods order by id`,
        )
      const replicated = await values(id)
      expect(replicated).toEqual(await values(snapshot.id))
      expect(replicated[1]).toMatchObject({ price: '1234.75' })
    },
    LIVE_MS,
  )

  test(
    'a row of a table read through a cast, inserted and deleted between two syncs, lands with the values its insert carried, marked deleted',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create table wares (id int primary key, price money, sizes int[], meta jsonb);
        alter table wares owner to "${settings.user}";
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['wares'])
      await superuser.unsafe(`
        insert into wares values (1, 12.5, '{1,2}', '{"tags": ["a"]}');
        delete from wares where id = 1;
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(
        await duckdbOf(engine).rows(
          `select id, price::varchar as price, sizes::varchar as sizes, meta::varchar as meta, _deleted
           from "${id}".wares`,
        ),
      ).toEqual([{ id: 1, price: '12.50', sizes: '[1,2]', meta: '{"tags":["a"]}', _deleted: true }])
    },
    LIVE_MS,
  )

  test(
    'an update that changed the primary key leaves one row, under the new key, and the old key marked deleted',
    async () => {
      const { superuser, settings } = await replicating('badges')
      await superuser.unsafe(`insert into badges values (1, 'gold'), (2, 'silver')`)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['badges'])
      await superuser.unsafe(`update badges set id = 10, note = 'platinum' where id = 1`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await landed(engine, id, 'badges')).toEqual([
        { id: 1, note: 'gold', _deleted: true },
        { id: 2, note: 'silver', _deleted: false },
        { id: 10, note: 'platinum', _deleted: false },
      ])
    },
    LIVE_MS,
  )

  test(
    'a truncated table is read again by snapshot in the sync that sees the truncate, every row it no longer holds marked deleted, and the other tables carry on',
    async () => {
      const { superuser, settings } = await replicating('hampers', 'trolleys')
      await superuser.unsafe(`
        insert into hampers values (1, 'apples'), (2, 'pears'), (3, 'plums');
        insert into trolleys values (1, 'blue');
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['hampers', 'trolleys'])
      await superuser.unsafe(`
        update hampers set note = 'quinces' where id = 3;
        truncate hampers;
        insert into hampers values (4, 'figs');
        insert into trolleys values (2, 'red');
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect((await landed(engine, id, 'trolleys')).map((row) => row.id)).toEqual([1, 2])
      expect(await landed(engine, id, 'hampers')).toEqual([
        { id: 1, note: 'apples', _deleted: true },
        { id: 2, note: 'pears', _deleted: true },
        { id: 3, note: 'quinces', _deleted: true },
        { id: 4, note: 'figs', _deleted: false },
      ])
      await superuser.unsafe(`delete from hampers where id = 4`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect((await landed(engine, id, 'hampers')).at(-1)).toEqual({ id: 4, note: 'figs', _deleted: true })
    },
    LIVE_MS,
  )

  test(
    'a primary key with INCLUDE columns is keyed by its key columns alone, past the first chunk and in its changes',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create table pinned (id int, note text, primary key (id) include (note));
        alter table pinned owner to "${settings.user}";
        insert into pinned select i, case when i = 1000 then null else 'n' end from generate_series(1, 1500) i;
      `)
      const engine = await engineFor()
      const { id, first } = await replicatedPostgres(engine, settings, ['pinned'])
      expect(first).toMatchObject({ status: 'succeeded', records: 1500 })
      await superuser.unsafe(`
        update pinned set note = 'changed' where id = 1;
        update pinned set id = 1501 where id = 3;
        delete from pinned where id = 2;
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      const rows = await duckdbOf(engine).rows<{ id: number; note: string | null; _deleted: boolean }>(
        `select id, note, _deleted from "${id}".pinned where id in (1, 2, 3, 1000, 1501) order by id`,
      )
      expect(rows).toEqual([
        { id: 1, note: 'changed', _deleted: false },
        { id: 2, note: 'n', _deleted: true },
        { id: 3, note: 'n', _deleted: true },
        { id: 1000, note: null, _deleted: false },
        { id: 1501, note: 'n', _deleted: false },
      ])
    },
    LIVE_MS,
  )

  test(
    'a delete of a row keyed by an array, and of a whole old row of arrays and composites, lands as a tombstone on its row',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create type sizing as (width int, label text);
        create table tagged (tags int[] primary key, note text);
        create table boxes (id int primary key, sizes int[], box sizing, note text);
        alter table boxes replica identity full;
        alter table tagged owner to "${settings.user}";
        alter table boxes owner to "${settings.user}";
        insert into tagged values ('{1,2}', 'a'), ('{3}', 'b'), ('{4}', 'c');
        insert into boxes values (1, '{1,2}', row(3, 'small "one"'), 'a'), (2, '{5}', row(7, 'big'), 'b');
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['tagged', 'boxes'])
      await superuser.unsafe(`
        delete from tagged where tags = '{1,2}';
        update tagged set tags = '{5,6}' where tags = '{3}';
        delete from boxes where id = 1;
        update boxes set note = 'c' where id = 2;
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(
        await duckdbOf(engine).rows(
          `select tags::varchar as tags, note, _deleted from "${id}".tagged order by tags::varchar`,
        ),
      ).toEqual([
        { tags: '[1,2]', note: 'a', _deleted: true },
        { tags: '[3]', note: 'b', _deleted: true },
        { tags: '[4]', note: 'c', _deleted: false },
        { tags: '[5,6]', note: 'b', _deleted: false },
      ])
      expect(await landed(engine, id, 'boxes')).toEqual([
        { id: 1, note: 'a', _deleted: true },
        { id: 2, note: 'c', _deleted: false },
      ])
    },
    LIVE_MS,
  )

  test(
    'a delete of a row keyed by an array lands as a tombstone though another column is of a domain that refuses null',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create domain filled as text not null;
        create table labelled (tags int[] primary key, label filled);
        alter table labelled owner to "${settings.user}";
        insert into labelled values ('{1,2}', 'a'), ('{3}', 'b');
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['labelled'])
      await superuser.unsafe(`delete from labelled where tags = '{1,2}'`)

      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(
        await duckdbOf(engine).rows(
          `select tags::varchar as tags, label, _deleted from "${id}".labelled order by tags::varchar`,
        ),
      ).toEqual([
        { tags: '[1,2]', label: 'a', _deleted: true },
        { tags: '[3]', label: 'b', _deleted: false },
      ])
    },
    LIVE_MS,
  )

  test(
    'two tables whose names read the same unquoted are two tables: each is named, published and followed apart',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create schema "crate.yard";
        create schema crate;
        grant usage on schema "crate.yard", crate to "${settings.user}";
        create table "crate.yard".bins (id int primary key, note text);
        create table crate."yard.bins" (id int primary key, note text);
        alter table "crate.yard".bins owner to "${settings.user}";
        alter table crate."yard.bins" owner to "${settings.user}";
        insert into "crate.yard".bins values (1, 'in the yard');
        insert into crate."yard.bins" values (1, 'in the crate');
      `)
      const engine = await engineFor()
      const tables = ['"crate.yard".bins', 'crate."yard.bins"']
      const { id, names, first } = await replicatedPostgres(engine, settings, tables)
      expect(first).toMatchObject({ status: 'succeeded', records: 2 })
      expect(await publishedTables(superuser, names.publication)).toEqual([
        'crate.yard.bins',
        'crate.yard.bins',
      ])

      await superuser.unsafe(`
        update "crate.yard".bins set note = 'yard, moved';
        insert into crate."yard.bins" values (2, 'crate, new');
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 2 })
      expect(await landed(engine, id, 'crate_yard_bins')).toEqual([
        { id: 1, note: 'yard, moved', _deleted: false },
      ])
      expect(await landed(engine, id, 'crate_yard_bins_2')).toEqual([
        { id: 1, note: 'in the crate', _deleted: false },
        { id: 2, note: 'crate, new', _deleted: false },
      ])
    },
    LIVE_MS,
  )

  test(
    'a stored generated column lands the value Postgres computed for an insert and an update',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create table carts (id int primary key, items int, doubled int generated always as (items * 2) stored);
        alter table carts owner to "${settings.user}";
        insert into carts (id, items) values (1, 1);
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['carts'])
      await superuser.unsafe(`
        insert into carts (id, items) values (2, 5);
        update carts set items = 3 where id = 1;
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await duckdbOf(engine).rows(`select id, items, doubled from "${id}".carts order by id`)).toEqual(
        [
          { id: 1, items: 3, doubled: 6 },
          { id: 2, items: 5, doubled: 10 },
        ],
      )
    },
    LIVE_MS,
  )

  test(
    'a row inserted and deleted between two syncs lands with the values its insert carried, marked deleted',
    async () => {
      const { superuser, settings } = await replicating('kettles')
      await superuser.unsafe(`insert into kettles values (1, 'cold')`)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['kettles'])
      await superuser.unsafe(`
        insert into kettles values (2, 'warm');
        delete from kettles where id = 2;
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await landed(engine, id, 'kettles')).toEqual([
        { id: 1, note: 'cold', _deleted: false },
        { id: 2, note: 'warm', _deleted: true },
      ])
    },
    LIVE_MS,
  )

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

  test(
    "a partitioned table's changes arrive under the parent's name",
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create table readings (id int, region text, note text, primary key (id, region)) partition by list (region);
        create table readings_north partition of readings for values in ('north');
        create table readings_south partition of readings for values in ('south');
        alter table readings owner to "${settings.user}";
        alter table readings_north owner to "${settings.user}";
        alter table readings_south owner to "${settings.user}";
        insert into readings values (1, 'north', 'cold'), (3, 'south', 'mild');
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['readings'])
      await superuser.unsafe(`
        insert into readings values (2, 'south', 'warm');
        update readings set note = 'freezing' where id = 1;
        delete from readings where id = 3;
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 3 })
      expect(
        await duckdbOf(engine).rows(`select id, region, note, _deleted from "${id}".readings order by id`),
      ).toEqual([
        { id: 1, region: 'north', note: 'freezing', _deleted: false },
        { id: 2, region: 'south', note: 'warm', _deleted: false },
        { id: 3, region: 'south', note: 'mild', _deleted: true },
      ])
    },
    LIVE_MS,
  )

  test(
    'a followed table that is not partitioned is never read in full again on a schedule, however long ago its snapshot was',
    async () => {
      const { superuser, settings } = await replicating('journal')
      await superuser.unsafe(`insert into journal values (1, 'first'), (2, 'second')`)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['journal'])

      setSystemTime(Date.now() + (SCHEDULED_SNAPSHOT_DAYS + 1) * DAY_MS)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 0 })
      expect(await landed(engine, id, 'journal')).toEqual([
        { id: 1, note: 'first', _deleted: false },
        { id: 2, note: 'second', _deleted: false },
      ])
    },
    LIVE_MS,
  )

  test(
    'a truncated or detached partition is noticed on the next sync, whose snapshot marks its rows deleted',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create table gauges (id int, region text, note text, primary key (id, region)) partition by list (region);
        create table gauges_north partition of gauges for values in ('north');
        create table gauges_south partition of gauges for values in ('south');
        alter table gauges owner to "${settings.user}";
        alter table gauges_north owner to "${settings.user}";
        alter table gauges_south owner to "${settings.user}";
        insert into gauges values (1, 'north', 'cold'), (2, 'south', 'mild');
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['gauges'])
      const clockStarted = await duckdbOf(engine).rows(
        `select stream from _sync.stream_snapshot where source_id = $id and completed_at is not null`,
        { id },
      )
      expect(clockStarted).toEqual([{ stream: 'gauges' }])
      const gauges = () => duckdbOf(engine).rows(`select id, _deleted from "${id}".gauges order by id`)
      await superuser.unsafe(`truncate gauges_north; insert into gauges values (3, 'south', 'warm')`)

      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await gauges()).toEqual([
        { id: 1, _deleted: true },
        { id: 2, _deleted: false },
        { id: 3, _deleted: false },
      ])
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 0 })

      await superuser.unsafe(`alter table gauges detach partition gauges_south`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await gauges()).toEqual([
        { id: 1, _deleted: true },
        { id: 2, _deleted: true },
        { id: 3, _deleted: true },
      ])
    },
    LIVE_MS,
  )

  test(
    'a row inserted into a partition that is then truncated is not left live by the next sync',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create table buoys (id int, region text, primary key (id, region)) partition by list (region);
        create table buoys_north partition of buoys for values in ('north');
        create table buoys_south partition of buoys for values in ('south');
        alter table buoys owner to "${settings.user}";
        alter table buoys_north owner to "${settings.user}";
        alter table buoys_south owner to "${settings.user}";
        insert into buoys values (1, 'north'), (2, 'south');
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['buoys'])
      await superuser.unsafe(`insert into buoys values (3, 'north')`)
      await superuser.unsafe('truncate buoys_north')

      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(
        await duckdbOf(engine).rows(`select id from "${id}".buoys where not _deleted order by id`),
      ).toEqual([{ id: 2 }])
    },
    LIVE_MS,
  )

  test(
    'a table in overwrite does not show a row the sync changes inserted and its snapshot never saw, deleted while the snapshot read',
    async () => {
      const { superuser, settings } = await replicating('buoyages')
      await superuser.unsafe(`
        insert into buoyages select i, 'row' from generate_series(1, ${BULK_ROWS}) i;
        analyze buoyages;
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['buoyages'])
      const saved = (await workspaceOf(engine).source(id))!
      await workspaceOf(engine).saveSource({ ...saved, streams: { buoyages: { mode: 'overwrite' } } })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      const gone = BULK_ROWS + 1
      await superuser.unsafe(`insert into buoyages values (${gone}, 'gone')`)

      const deleting = until(
        () => snapshotCheckpoint(engine, id, 'buoyages'),
        (after) => after !== null,
        LIVE_MS,
      ).then(() => superuser.unsafe(`delete from buoyages where id = ${gone}`))
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      await deleting
      expect(
        await duckdbOf(engine).rows(
          `select id from "${id}".buoyages where id > ${BULK_ROWS} and not _deleted`,
        ),
      ).toEqual([])
    },
    LIVE_MS,
  )

  test(
    'a scheduled snapshot stopped after its first chunk is resumed from its checkpoint, and marks deleted the rows it never saw',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create table accounts (id int primary key, note text) partition by range (id);
        create table accounts_low partition of accounts for values from (1) to (${SPLIT_ID});
        create table accounts_high partition of accounts for values from (${SPLIT_ID}) to (maxvalue);
        alter table accounts owner to "${settings.user}";
        alter table accounts_low owner to "${settings.user}";
        alter table accounts_high owner to "${settings.user}";
        insert into accounts select i, 'low' from generate_series(1, ${BULK_ROWS}) i;
        insert into accounts select ${SPLIT_ID} + i, 'high' from generate_series(0, 9) i;
        analyze accounts;
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['accounts'])
      await superuser.unsafe('truncate accounts_high')

      setSystemTime(Date.now() + (SCHEDULED_SNAPSHOT_DAYS + 1) * DAY_MS)
      const stopping = until(
        () => snapshotCheckpoint(engine, id, 'accounts'),
        (after) => after !== null,
        LIVE_MS,
      ).then(() => engine.stopSync(owner, id))
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'stopped' })
      await stopping
      const checkpointed = (await snapshotCheckpoint(engine, id, 'accounts'))!
      expect(checkpointed).toBeLessThan(BULK_ROWS)

      const resumed = await syncToEnd(engine, id)
      expect(resumed).toMatchObject({ status: 'succeeded', records: BULK_ROWS - checkpointed })
      const [counts] = await duckdbOf(engine).rows<{ live: number; deleted: number }>(
        `select count(*) filter (where not _deleted)::int as live, count(*) filter (where _deleted)::int as deleted
         from "${id}".accounts`,
      )
      expect(counts).toEqual({ live: BULK_ROWS, deleted: 10 })
    },
    LIVE_MS,
  )

  test(
    'a transaction of a million rows lands whole, the connector holding no more of it than a stage',
    async () => {
      const { superuser, settings } = await replicating('ledger')
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['ledger'])
      await superuser.unsafe(
        `insert into ledger select i, repeat('x', ${WIDE_NOTE_CHARACTERS}) from generate_series(1, ${MILLION}) i`,
      )
      const sampling = connectorMemory()
      const synced = await syncToEnd(engine, id)
      const peakBytes = sampling.stop()
      expect(synced).toMatchObject({ status: 'succeeded', records: MILLION })
      const [counted] = await duckdbOf(engine).rows<{ rows: number }>(
        `select count(distinct id)::int as rows from "${id}".ledger where not _deleted`,
      )
      expect(counted).toEqual({ rows: MILLION })
      expect(peakBytes).toBeLessThan(MOST_CONNECTOR_BYTES)
    },
    MILLION_MS,
  )

  test(
    'a sync while the slot is still held by another connection waits for it, then reads',
    async () => {
      const { superuser, settings } = await replicating('lockers')
      const engine = await engineFor()
      const { id, names } = await replicatedPostgres(engine, settings, ['lockers'])
      await superuser.unsafe(`insert into lockers values (1, 'taken')`)
      const held = await slotHeldElsewhere(await database(), names)
      setTimeout(() => void held.letGo(), HELD_FOR_MS)
      const startedMs = performance.now()
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(performance.now() - startedMs).toBeGreaterThanOrEqual(HELD_FOR_MS)
    },
    LIVE_MS,
  )

  test(
    "a slot held longer than the server's own timeout for a dead connection fails the sync, saying the slot is busy",
    async () => {
      const { superuser, settings } = await replicating('drawers')
      const engine = await engineFor()
      const { id, names } = await replicatedPostgres(engine, settings, ['drawers'])
      await superuser.unsafe(
        `alter role "${settings.user}" set wal_sender_timeout = '${SENDER_TIMEOUT_SECONDS}s'`,
      )
      await slotHeldElsewhere(await database(), names)
      const startedMs = performance.now()
      expect(await syncToEnd(engine, id)).toMatchObject({
        status: 'failed',
        error: expect.stringContaining(`The replication slot ${names.slot} is busy`),
      })
      const tookMs = performance.now() - startedMs
      expect(tookMs).toBeGreaterThanOrEqual(SENDER_TIMEOUT_SECONDS * 1000)
      expect(tookMs).toBeLessThan(LIVE_MS / 2)
    },
    LIVE_MS,
  )

  const streamRecords = async (engine: Engine, id: string) => {
    const [run] = await engine.syncHistory(owner, id, 1)
    return Object.fromEntries(run?.streams?.map(({ stream, records }) => [stream, records]) ?? [])
  }

  const notesOf = async (engine: Engine, id: string) =>
    (await engine.syncHistory(owner, id, 1))[0]?.notes ?? []

  test(
    'a column added to a followed table is added to its warehouse table, with the values changes carry',
    async () => {
      const { superuser, settings } = await replicating('lamps')
      await superuser.unsafe(`insert into lamps values (1, 'desk'), (2, 'floor')`)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['lamps'])
      await superuser.unsafe(`
        alter table lamps add column color text;
        update lamps set color = 'blue' where id = 1;
        insert into lamps values (3, 'wall', 'red');
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 2 })
      expect(await duckdbOf(engine).rows(`select id, note, color from "${id}".lamps order by id`)).toEqual([
        { id: 1, note: 'desk', color: 'blue' },
        { id: 2, note: 'floor', color: null },
        { id: 3, note: 'wall', color: 'red' },
      ])
    },
    LIVE_MS,
  )

  test(
    'a followed table whose column changed type is read again by snapshot, saying why, and the other tables carry on',
    async () => {
      const { superuser, settings } = await replicating('judges')
      await superuser.unsafe(`
        create table scores (id int primary key, points int);
        alter table scores owner to "${settings.user}";
        insert into scores values (1, 10), (2, 20);
        insert into judges values (1, 'ann');
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['scores', 'judges'])
      await superuser.unsafe(`
        update scores set points = 11 where id = 1;
        alter table scores alter column points type text;
        update scores set points = 'twelve' where id = 1;
        insert into judges values (2, 'ben');
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await streamRecords(engine, id)).toMatchObject({ judges: 1 })
      expect(await notesOf(engine, id)).toContainEqual(expect.stringContaining('scores'))
      expect(
        await duckdbOf(engine).rows(`select id, points, _deleted from "${id}".scores order by id`),
      ).toEqual([
        { id: 1, points: 'twelve', _deleted: false },
        { id: 2, points: '20', _deleted: false },
      ])
      expect((await landed(engine, id, 'judges')).map((row) => row.id)).toEqual([1, 2])

      await superuser.unsafe(`delete from scores where id = 2`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(await duckdbOf(engine).rows(`select id, _deleted from "${id}".scores order by id`)).toEqual([
        { id: 1, _deleted: false },
        { id: 2, _deleted: true },
      ])
    },
    LIVE_MS,
  )

  test(
    'a followed table whose primary key changed is read again by snapshot under the new key',
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(`
        create table berths (dock int, slip int, note text, primary key (dock));
        alter table berths owner to "${settings.user}";
        insert into berths values (1, 1, 'a');
      `)
      const engine = await engineFor()
      const { id } = await replicatedPostgres(engine, settings, ['berths'])
      await superuser.unsafe(`
        alter table berths drop constraint berths_pkey, add primary key (dock, slip);
        insert into berths values (1, 2, 'b');
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await notesOf(engine, id)).toContainEqual(expect.stringContaining('berths'))
      expect(
        await duckdbOf(engine).rows(`select dock, slip, note from "${id}".berths order by slip`),
      ).toEqual([
        { dock: 1, slip: 1, note: 'a' },
        { dock: 1, slip: 2, note: 'b' },
      ])
    },
    LIVE_MS,
  )

  test(
    'a column added while a sync reads is read by snapshot on the next sync, and the tables beside it carry on',
    async () => {
      const { superuser, settings } = await replicating('tubs', 'bulk')
      await superuser.unsafe(`
        insert into tubs values (1, 'small');
        insert into bulk select i, 'row' from generate_series(1, ${BULK_ROWS}) i;
        analyze bulk;
      `)
      const engine = await openTestEngine({
        networkAccess: 'private',
        limits: { progressEveryMs: 0 },
        subprocess: true,
      })
      const { id } = await replicatedPostgres(engine, settings, ['tubs'])
      const altered = Promise.withResolvers<void>()
      const stop = engine.subscribe(owner, (event) => {
        if (event.type !== 'sync' || !/all tables: [1-9][\d,]* records/.test(event.message ?? '')) return
        stop()
        superuser
          .unsafe(`
            alter table tubs add column color text;
            insert into tubs values (2, 'large', 'red');
          `)
          .then(() => altered.resolve(), altered.reject)
      })
      await engine.editSource(owner, id, { config: { tables: ['public.tubs', 'public.bulk'] } })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      await altered.promise
      expect((await landed(engine, id, 'tubs')).map((row) => row.id)).toEqual([1, 2])

      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await streamRecords(engine, id)).toEqual({ tubs: 2, bulk: 0 })
      expect(await duckdbOf(engine).rows(`select id, color from "${id}".tubs order by id`)).toEqual([
        { id: 1, color: null },
        { id: 2, color: 'red' },
      ])
    },
    LIVE_MS,
  )
})
