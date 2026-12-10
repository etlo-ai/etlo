import type { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, syncToEnd } from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS } from './server.ts'
import { addedPostgres, replicatedPostgres, replicatingIn } from './sources.ts'

const LIVE_MS = 120_000

const LARGE_TEXT_CHARACTERS = 200_000

afterEach(cleanup)

async function publishedTables(superuser: SQL, publication: string) {
  const rows = (await superuser.unsafe(
    `select schemaname || '.' || tablename as name from pg_publication_tables where pubname = $1 order by 1`,
    [publication],
  )) as { name: string }[]
  return rows.map(({ name }) => name)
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
})
