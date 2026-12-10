import { afterEach, describe, expect, test } from 'bun:test'
import {
  cleanup,
  duckdbOf,
  onceForAllTests,
  openTestEngine,
  owner,
  syncToEnd,
  workspaceOf,
} from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS, type ReaderSettings } from './server.ts'
import { addedPostgres, confirmedAddress } from './sources.ts'

const LIVE_MS = 60_000

afterEach(cleanup)

const typed = (settings: ReaderSettings) => ({
  connector: 'postgres',
  config: { ...settings },
  confirmedHosts: [confirmedAddress(settings)],
})

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  test(
    'the tables are listed with the credentials as typed: kind, rows, size, whether the role may read them, a key, and cursor candidates',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create schema picker_sales;
        grant usage on schema picker_sales to "${settings.user}";
        create table picker_sales.orders (id int primary key, total float8, placed timestamptz, seq bigint, note text);
        insert into picker_sales.orders select n, n, now(), n, 'x' from generate_series(1, 500) n;
        analyze picker_sales.orders;
        create view picker_sales.order_totals as select sum(total) as total from picker_sales.orders;
        grant select on picker_sales.order_totals to "${settings.user}";
        create table picker_sales.events (id int, at timestamp, primary key (id, at)) partition by range (at);
        create table picker_sales.events_2025 partition of picker_sales.events for values from ('2025-01-01') to ('2026-01-01');
        create table picker_sales.events_2026 partition of picker_sales.events for values from ('2026-01-01') to ('2027-01-01');
        insert into picker_sales.events select n, '2025-06-01'::timestamp + n * interval '1 day' from generate_series(1, 300) n;
        analyze picker_sales.events;
        create table picker_sales.refunds (id int primary key);
        alter table picker_sales.refunds replica identity nothing;
        grant select on all tables in schema picker_sales to "${settings.user}";
        create schema picker_private;
        create table picker_private.salaries (person text, amount int);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })

      const listed = await engine.sourceTables(owner, typed(settings))
      if (listed.status !== 'loaded') throw new Error(`Tables not listed: ${JSON.stringify(listed)}`)
      const ours = listed.tables.filter(({ schema }) => schema.startsWith('picker_'))

      expect(ours.map(({ sizeBytes, ...table }) => ({ ...table, sized: typeof sizeBytes }))).toEqual([
        {
          schema: 'picker_private',
          name: 'salaries',
          kind: 'table',
          estimatedRows: 'unknown',
          sized: 'number',
          readable: false,
          hasPrimaryKey: false,
          replicaIdentity: 'lacks the primary key',
          cursorCandidates: ['amount'],
        },
        {
          schema: 'picker_sales',
          name: 'events',
          kind: 'partitioned table',
          estimatedRows: 300,
          sized: 'number',
          readable: true,
          hasPrimaryKey: true,
          replicaIdentity: 'carries the primary key',
          cursorCandidates: ['id', 'at'],
        },
        {
          schema: 'picker_sales',
          name: 'order_totals',
          kind: 'view',
          estimatedRows: 'unknown',
          sized: 'string',
          readable: true,
          hasPrimaryKey: false,
          replicaIdentity: 'lacks the primary key',
          cursorCandidates: [],
        },
        {
          schema: 'picker_sales',
          name: 'orders',
          kind: 'table',
          estimatedRows: 500,
          sized: 'number',
          readable: true,
          hasPrimaryKey: true,
          replicaIdentity: 'carries the primary key',
          cursorCandidates: ['id', 'placed', 'seq'],
        },
        {
          schema: 'picker_sales',
          name: 'refunds',
          kind: 'table',
          estimatedRows: 'unknown',
          sized: 'number',
          readable: true,
          hasPrimaryKey: true,
          replicaIdentity: 'lacks the primary key',
          cursorCandidates: ['id'],
        },
      ])
      const events = ours.find(({ name }) => name === 'events')
      expect(events?.sizeBytes).toBeGreaterThan(0)
    },
    LIVE_MS,
  )

  test(
    'a source reads the tables it names and no others, a table added is read from the next sync, and one removed keeps its warehouse table',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table named_a (id int primary key);
        create table named_b (id int primary key);
        create table never_named (id int primary key);
        insert into named_a values (1);
        insert into named_b values (1), (2);
        insert into never_named values (1);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['public.named_a'])
      expect(first).toMatchObject({ status: 'succeeded', records: 1 })
      const tablesOf = async () =>
        (
          await duckdbOf(engine).rows<{ name: string }>(
            `select table_name as name from information_schema.tables
             where table_schema = '${id}' and table_name not like '\\_%' escape '\\' order by 1`,
          )
        ).map(({ name }) => name)
      expect(await tablesOf()).toEqual(['named_a'])

      await engine.editSource(owner, id, { config: { tables: ['public.named_a', 'public.named_b'] } })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 3 })
      expect(await tablesOf()).toEqual(['named_a', 'named_b'])

      const misspelt = engine.editSource(owner, id, {
        config: { tables: ['public.named_b', 'public.nmed_c'] },
      })
      expect(misspelt).rejects.toThrow('Postgres has no table or view public.nmed_c')
      await misspelt.catch(() => {})
      expect((await workspaceOf(engine).source(id))?.config.tables).toEqual([
        'public.named_a',
        'public.named_b',
      ])

      await engine.editSource(owner, id, { config: { tables: ['public.named_b'] } })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 2 })
      expect(await tablesOf()).toEqual(['named_a', 'named_b'])
    },
    LIVE_MS,
  )
})
