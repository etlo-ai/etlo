import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, owner } from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS } from './server.ts'
import { addedPostgres } from './sources.ts'

const LIVE_MS = 60_000

interface Landed {
  types: Record<string, string>
  rows: Record<string, string | null>[]
  misfits: Record<string, string[]>
}

async function landed(engine: Engine, schema: string, table: string): Promise<Landed> {
  const db = duckdbOf(engine)
  const columns = await db.rows<{ name: string; type: string }>(
    `select column_name as name, data_type as type from information_schema.columns
     where table_schema = '${schema}' and table_name = '${table}' and column_name not like '\\_%' escape '\\'
     order by ordinal_position`,
  )
  const shown = columns.map(({ name, type }) =>
    type === 'BLOB' ? `hex("${name}") as "${name}"` : `"${name}"::varchar as "${name}"`,
  )
  const rows = await db.rows<Record<string, string | null> & { _errors: string | null }>(
    `select ${shown.join(', ')}, _sync_errors::varchar as _errors from "${schema}"."${table}" order by id::bigint`,
  )
  const misfits: Record<string, string[]> = {}
  for (const { id, _errors } of rows) {
    const found = _errors === null ? [] : (JSON.parse(_errors) as { column: string }[])
    if (found.length) misfits[id!] = found.map(({ column }) => column)
  }
  return {
    types: Object.fromEntries(columns.map(({ name, type }) => [name, type])),
    rows: rows.map(({ _errors, ...row }) => row),
    misfits,
  }
}

const tablesOf = async (engine: Engine, schema: string) =>
  (
    await duckdbOf(engine).rows<{ name: string }>(
      `select table_name as name from information_schema.tables
       where table_schema = '${schema}' and table_type = 'BASE TABLE' order by table_name`,
    )
  ).map(({ name }) => name)

afterEach(cleanup)

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  test(
    'integers, floats, booleans, text, dates, uuid, bytea, time, json and jsonb land as their types, value by value',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table scalars (
          id int primary key, small int2, big int8, single float4, double float8, flag bool, note text,
          code varchar(5), letters char(3), day date, uid uuid, bytes bytea, clock time, doc json, docb jsonb
        );
        insert into scalars values
          (1, -32768, 9223372036854775807, 1.5, 0.1, true, 'Grüße, "quoted"', 'ab', 'x', '2024-02-29',
           'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11', '\\x00ff10', '23:59:59.999999',
           '{"big": 12345678901234567890, "n": 0.1000000000000000055511151231257827}', '{"list": [1, null, "two"]}'),
          (2, null, -9223372036854775808, null, -1e300, false, '', null, null, null, null, '', '00:00', 'null', '[]'),
          (3, null, null, null, null, null, null, null, null, 'infinity', null, null, null, null, null),
          (4, null, null, null, null, null, null, null, null, '-infinity', null, null, null, null, null);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['scalars'])
      expect(first).toMatchObject({ status: 'succeeded', records: 4, errorRows: 2 })
      expect(await landed(engine, id, 'scalars')).toEqual({
        types: {
          id: 'BIGINT',
          small: 'BIGINT',
          big: 'BIGINT',
          single: 'DOUBLE',
          double: 'DOUBLE',
          flag: 'BOOLEAN',
          note: 'VARCHAR',
          code: 'VARCHAR',
          letters: 'VARCHAR',
          day: 'DATE',
          uid: 'UUID',
          bytes: 'BLOB',
          clock: 'TIME',
          doc: 'JSON',
          docb: 'JSON',
        },
        rows: [
          {
            id: '1',
            small: '-32768',
            big: '9223372036854775807',
            single: '1.5',
            double: '0.1',
            flag: 'true',
            note: 'Grüße, "quoted"',
            code: 'ab',
            letters: 'x  ',
            day: '2024-02-29',
            uid: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
            bytes: '00FF10',
            clock: '23:59:59.999999',
            doc: '{"big":12345678901234567890,"n":0.1000000000000000055511151231257827}',
            docb: '{"list":[1,null,"two"]}',
          },
          {
            id: '2',
            small: null,
            big: '-9223372036854775808',
            single: null,
            double: '-1e+300',
            flag: 'false',
            note: '',
            code: null,
            letters: null,
            day: null,
            uid: null,
            bytes: '',
            clock: '00:00:00',
            doc: null,
            docb: '[]',
          },
          ...[3, 4].map((n) => ({
            id: String(n),
            small: null,
            big: null,
            single: null,
            double: null,
            flag: null,
            note: null,
            code: null,
            letters: null,
            day: null,
            uid: null,
            bytes: null,
            clock: null,
            doc: null,
            docb: null,
          })),
        ],
        misfits: { 3: ['day'], 4: ['day'] },
      })
    },
    LIVE_MS,
  )

  test(
    'numeric keeps its precision and scale up to 38 digits, a wider or open one lands as DECIMAL(38,9), and money as DECIMAL(19,2)',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table amounts (id int primary key, price numeric(10,2), open numeric, wide numeric(40,2), cash money);
        insert into amounts values
          (1, 12345678.91, 12345678901234567890123456789.123456789, 1.25, 1234567.89),
          (2, -0.01, 0.0000000005, null, -12.34),
          (3, null, 100000000000000000000000000000, null, null),
          (4, null, 'NaN', null, null),
          (5, null, 'Infinity', null, null),
          (6, null, '-Infinity', null, null);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['amounts'])
      expect(first).toMatchObject({ status: 'succeeded', records: 6, errorRows: 4 })
      expect(await landed(engine, id, 'amounts')).toEqual({
        types: {
          id: 'BIGINT',
          price: 'DECIMAL(10,2)',
          open: 'DECIMAL(38,9)',
          wide: 'DECIMAL(38,9)',
          cash: 'DECIMAL(19,2)',
        },
        rows: [
          {
            id: '1',
            price: '12345678.91',
            open: '12345678901234567890123456789.123456789',
            wide: '1.250000000',
            cash: '1234567.89',
          },
          { id: '2', price: '-0.01', open: '0.000000001', wide: null, cash: '-12.34' },
          ...[3, 4, 5, 6].map((n) => ({ id: String(n), price: null, open: null, wide: null, cash: null })),
        ],
        misfits: { 3: ['open'], 4: ['open'], 5: ['open'], 6: ['open'] },
      })
    },
    LIVE_MS,
  )

  test(
    'timestamptz and timestamp land as TIMESTAMP in UTC with their microseconds, and an infinite one is a misfit',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table moments (id int primary key, zoned timestamptz, plain timestamp);
        insert into moments values
          (1, '2026-03-04 05:06:07.123456+05:30', '2026-03-04 05:06:07.654321'),
          (2, '1969-12-31 23:59:59.999999-08', '0001-01-01 00:00:00'),
          (3, 'infinity', '-infinity');
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['moments'])
      expect(first).toMatchObject({ status: 'succeeded', records: 3, errorRows: 1 })
      expect(await landed(engine, id, 'moments')).toEqual({
        types: { id: 'BIGINT', zoned: 'TIMESTAMP', plain: 'TIMESTAMP' },
        rows: [
          { id: '1', zoned: '2026-03-03 23:36:07.123456', plain: '2026-03-04 05:06:07.654321' },
          { id: '2', zoned: '1970-01-01 07:59:59.999999', plain: '0001-01-01 00:00:00' },
          { id: '3', zoned: null, plain: null },
        ],
        misfits: { 3: ['zoned', 'plain'] },
      })
    },
    LIVE_MS,
  )

  test(
    'arrays, ranges, composites, geometric types and hstore land as JSON in one column, and no child table is made',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create extension if not exists hstore;
        create type address as (street text, zip int);
        create table nested (
          id int primary key, tags text[], grid int[][], span int4range, home address, attrs hstore, spot point,
          stamps timestamptz[], amounts numeric[]
        );
        insert into nested values
          (1, array['a', null, 'c "q"'], '{{1,2},{3,null}}', '[1,10)', row('Main St', 12345), 'a=>1, b=>NULL',
           '(1.5,2)', array['2026-03-04 05:06:07.123456+01'::timestamptz], array[12345678901234567890.5]),
          (2, '{}', null, 'empty', null, '', null, null, null);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['nested'])
      expect(first).toMatchObject({ status: 'succeeded', records: 2, errorRows: 0 })
      expect(await landed(engine, id, 'nested')).toEqual({
        types: {
          id: 'BIGINT',
          tags: 'JSON',
          grid: 'JSON',
          span: 'JSON',
          home: 'JSON',
          attrs: 'JSON',
          spot: 'JSON',
          stamps: 'JSON',
          amounts: 'JSON',
        },
        rows: [
          {
            id: '1',
            tags: '["a",null,"c \\"q\\""]',
            grid: '[[1,2],[3,null]]',
            span: '"[1,10)"',
            home: '{"street":"Main St","zip":12345}',
            attrs: '{"a":"1","b":null}',
            spot: '"(1.5,2)"',
            stamps: '["2026-03-04T04:06:07.123456+00:00"]',
            amounts: '[12345678901234567890.5]',
          },
          {
            id: '2',
            tags: '[]',
            grid: null,
            span: '"empty"',
            home: null,
            attrs: '{}',
            spot: null,
            stamps: null,
            amounts: null,
          },
        ],
        misfits: {},
      })
      expect(await tablesOf(engine, id)).toEqual(['nested'])
    },
    LIVE_MS,
  )

  test(
    "enums, domains, inet, citext, interval, xml and a type the connector doesn't know land as VARCHAR in the database's text form, and a domain over a number as that number",
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create extension if not exists citext;
        create type mood as enum ('happy', 'sad');
        create domain label as text check (value <> 'banned');
        create domain quantity as int check (value > 0);
        create domain price as numeric(8,3);
        create domain day_of as date;
        create table texts (
          id int primary key, feeling mood, tag label, amount quantity, cost price, seen day_of, address inet,
          network cidr, nic macaddr, name citext, took interval, page xml, noon timetz, flags bit(3), words tsvector
        );
        insert into texts values
          (1, 'happy', 'red', 5, 12.5, '2026-01-02', '192.168.0.1/24', '10.0.0.0/8', '08:00:2b:01:02:03', 'MiXed',
           '1 day 02:03:04.5', '<a>1</a>', '12:00:00+02', B'101', 'a fat cat');
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['texts'])
      expect(first).toMatchObject({ status: 'succeeded', records: 1, errorRows: 0 })
      expect(await landed(engine, id, 'texts')).toEqual({
        types: {
          id: 'BIGINT',
          feeling: 'VARCHAR',
          tag: 'VARCHAR',
          amount: 'BIGINT',
          cost: 'DECIMAL(8,3)',
          seen: 'DATE',
          address: 'VARCHAR',
          network: 'VARCHAR',
          nic: 'VARCHAR',
          name: 'VARCHAR',
          took: 'VARCHAR',
          page: 'VARCHAR',
          noon: 'VARCHAR',
          flags: 'VARCHAR',
          words: 'VARCHAR',
        },
        rows: [
          {
            id: '1',
            feeling: 'happy',
            tag: 'red',
            amount: '5',
            cost: '12.500',
            seen: '2026-01-02',
            address: '192.168.0.1/24',
            network: '10.0.0.0/8',
            nic: '08:00:2b:01:02:03',
            name: 'MiXed',
            took: '1 day 02:03:04.5',
            page: '<a>1</a>',
            noon: '12:00:00+02',
            flags: '101',
            words: "'a' 'cat' 'fat'",
          },
        ],
        misfits: {},
      })
    },
    LIVE_MS,
  )

  test(
    'tables and columns are named by one rule, and of names that would clash the older keeps it and the others are told apart by a suffix the run reports',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table "OrderLines" (id int primary key, "firstName" text, "Name" text, name text);
        insert into "OrderLines" values (1, 'Ada', 'upper', 'lower');
        create schema sales;
        grant usage on schema sales to "${settings.user}";
        create table sales.orders (id int primary key);
        create table sales_orders (id int primary key);
        grant select on sales.orders to "${settings.user}";
        insert into sales.orders values (1), (2);
        insert into sales_orders values (3);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, [
        'sales.orders',
        'OrderLines',
        'sales_orders',
      ])
      expect(first).toMatchObject({ status: 'succeeded', records: 4 })
      expect(await tablesOf(engine, id)).toEqual(['order_lines', 'sales_orders', 'sales_orders_2'])
      expect(await landed(engine, id, 'order_lines')).toMatchObject({
        rows: [{ id: '1', first_name: 'Ada', name: 'upper', name_2: 'lower' }],
      })
      expect(await landed(engine, id, 'sales_orders')).toMatchObject({ rows: [{ id: '1' }, { id: '2' }] })
      const [run] = await engine.syncHistory(owner, id, 1)
      expect(run!.notes).toEqual([
        'Postgres tables sales.orders and public.sales_orders would both land as sales_orders, so public.sales_orders lands as sales_orders_2',
        'Columns Name and name of Postgres table public.OrderLines would both land as name, so name lands as name_2',
      ])
    },
    LIVE_MS,
  )
})
