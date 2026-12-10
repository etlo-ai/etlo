import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, owner, syncToEnd } from '../harness.ts'
import type { Engine } from '../../engine.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS } from './server.ts'
import { addedPostgres } from './sources.ts'

const LIVE_MS = 60_000

const DAY_MS = 24 * 60 * 60 * 1000

afterEach(cleanup)

const landed = (engine: Engine, id: string, table: string) =>
  duckdbOf(engine).rows(`select id, note, _deleted from "${id}".${table} order by id`)

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  test(
    'a table with a cursor column reads only the rows past its cursor on the next sync, and merges them on its key',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table tickets (id int primary key, note text, updated_at timestamptz not null);
        insert into tickets values (1, 'opened', '2026-01-01 00:00:00+00'), (2, 'opened', '2026-01-02 00:00:00+00');
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['public.tickets'], {
        cursors: { 'public.tickets': 'updated_at' },
      })
      expect(first).toMatchObject({ status: 'succeeded', records: 2 })

      await superuser.unsafe(`
        update tickets set note = 'closed', updated_at = now() where id = 2;
        update tickets set note = 'changed without its cursor' where id = 1;
        insert into tickets values (3, 'opened', now());
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 2 })
      expect(await landed(engine, id, 'tickets')).toEqual([
        { id: 1, note: 'opened', _deleted: false },
        { id: 2, note: 'closed', _deleted: false },
        { id: 3, note: 'opened', _deleted: false },
      ])
    },
    LIVE_MS,
  )

  test(
    'a row committed after a sync read past its cursor value arrives on the next sync, when its value is within the lookback',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table payments (id int primary key, note text, updated_at timestamptz not null default now());
        insert into payments (id, note) values (1, 'settled');
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id } = await addedPostgres(engine, settings, ['public.payments'], {
        cursors: { 'public.payments': 'updated_at' },
      })

      await superuser.unsafe(`insert into payments (id, note) values (3, 'committed first')`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect((await landed(engine, id, 'payments')).map((row) => row.id)).toEqual([1, 3])

      await superuser.unsafe(`
        insert into payments values (2, 'begun a minute before 3, committed after', (select updated_at from payments where id = 3) - interval '1 minute');
      `)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect((await landed(engine, id, 'payments')).map((row) => row.id)).toEqual([1, 2, 3])
    },
    LIVE_MS,
  )
  test(
    'a bigint cursor within the lookback of its smallest value reads past it on the next sync',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table ledger_lines (id int primary key, note text, seq bigint not null);
        insert into ledger_lines values (1, 'first', -9223372036854775807);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id } = await addedPostgres(engine, settings, ['public.ledger_lines'], {
        cursors: { 'public.ledger_lines': 'seq' },
      })
      await superuser.unsafe(`insert into ledger_lines values (2, 'second', -9223372036854775800)`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect((await landed(engine, id, 'ledger_lines')).map((row) => row.id)).toEqual([1, 2])
    },
    LIVE_MS,
  )

  test(
    "changing a table's cursor column, or clearing it, makes its next read a snapshot",
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table orders (id int primary key, note text, updated_at timestamptz not null, version bigint not null);
        insert into orders values (1, 'placed', '2026-01-01 00:00:00+00', 1), (2, 'placed', '2026-01-02 00:00:00+00', 1);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id } = await addedPostgres(engine, settings, ['public.orders'], {
        cursors: { 'public.orders': 'updated_at' },
      })
      const cursorOf = (cursors: Record<string, string>) =>
        engine.editSource(owner, id, { config: { cursors } })

      await superuser.unsafe(`update orders set note = 'missed by updated_at' where id = 1`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect((await landed(engine, id, 'orders')).map((row) => row.note)).toEqual(['placed', 'placed'])

      await cursorOf({ 'public.orders': 'version' })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 2 })
      expect((await landed(engine, id, 'orders')).map((row) => row.note)).toEqual([
        'missed by updated_at',
        'placed',
      ])

      await expect(cursorOf({ 'public.orders': 'note' })).rejects.toThrow(
        'note of public.orders is a text column, and a cursor is a timestamp or integer column',
      )
      await cursorOf({})
      await superuser.unsafe(`delete from orders where id = 2`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(await landed(engine, id, 'orders')).toEqual([
        { id: 1, note: 'missed by updated_at', _deleted: false },
        { id: 2, note: 'placed', _deleted: true },
      ])
    },
    LIVE_MS,
  )

  test(
    'a table read by a cursor is read in full once a week, marking the rows deleted in the database and righting one its cursor missed',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table plans (id int primary key, note text, updated_at timestamptz not null);
        insert into plans values (1, 'monthly', '2026-01-01 00:00:00+00'), (2, 'yearly', '2026-01-02 00:00:00+00'),
          (3, 'trial', '2026-01-03 00:00:00+00');
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id } = await addedPostgres(engine, settings, ['public.plans'], {
        cursors: { 'public.plans': 'updated_at' },
      })

      await superuser.unsafe(`
        delete from plans where id = 2;
        update plans set note = 'monthly, changed without its cursor' where id = 1;
      `)
      setSystemTime(Date.now() + 6 * DAY_MS)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(await landed(engine, id, 'plans')).toEqual([
        { id: 1, note: 'monthly', _deleted: false },
        { id: 2, note: 'yearly', _deleted: false },
        { id: 3, note: 'trial', _deleted: false },
      ])

      setSystemTime(Date.now() + 2 * DAY_MS)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 2 })
      expect(await landed(engine, id, 'plans')).toEqual([
        { id: 1, note: 'monthly, changed without its cursor', _deleted: false },
        { id: 2, note: 'yearly', _deleted: true },
        { id: 3, note: 'trial', _deleted: false },
      ])
      const [run] = await engine.syncHistory(owner, id, 1)
      expect(run?.notes).toContain(
        'plans: read in full, as its last full read completed 8 days ago and it is read in full every 7 days, so ' +
          'rows no longer in the source are marked deleted and rows the cursor missed are read again.',
      )

      await superuser.unsafe(`update plans set note = 'trial, extended', updated_at = now() where id = 3`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect((await landed(engine, id, 'plans')).map((row) => row.note)).toEqual([
        'monthly, changed without its cursor',
        'yearly',
        'trial, extended',
      ])
    },
    LIVE_MS,
  )
})

describe.each(POSTGRES_VERSIONS)('Postgres %s: naming a cursor', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  test(
    'a cursor column dropped from the database fails its own table, saying so, and the other tables sync',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table shipments (id int primary key, note text, updated_at timestamptz not null default now());
        create table carriers (id int primary key, note text);
        insert into shipments (id, note) values (1, 'sent');
        insert into carriers values (1, 'post');
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['public.shipments', 'public.carriers'], {
        cursors: { 'public.shipments': 'updated_at' },
      })
      expect(first.status).toBe('succeeded')

      await superuser.unsafe(`
        alter table shipments drop column updated_at;
        insert into carriers values (2, 'courier');
      `)
      expect((await syncToEnd(engine, id)).status).toBe('partial')
      const [run] = await engine.syncHistory(owner, id, 1)
      const failed = run?.streams?.find(({ stream }) => stream === 'shipments')
      expect(failed).toMatchObject({ status: 'failed' })
      expect(failed?.error).toContain('public.shipments has no column updated_at for its cursor')
      expect((await landed(engine, id, 'carriers')).map((row) => row.note)).toEqual(['post', 'courier'])
    },
    LIVE_MS,
  )

  test(
    'is refused for a table without a primary key and for a column that is neither a timestamp nor an integer, saying why',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table visits (page text, seen_at timestamptz);
        create table notes (id int primary key, body text, edited date, changed_at timestamptz);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const added = (tables: string[], cursors: Record<string, string>) =>
        addedPostgres(engine, settings, tables, { cursors })

      await expect(added(['public.visits'], { 'public.visits': 'seen_at' })).rejects.toThrow(
        "public.visits has no primary key, so it can't be read by a cursor",
      )
      await expect(added(['public.notes'], { 'public.notes': 'edited' })).rejects.toThrow(
        'edited of public.notes is a date column, and a cursor is a timestamp or integer column: pick one of id, changed_at',
      )
      await expect(added(['public.notes'], { 'public.notes': 'gone' })).rejects.toThrow(
        'public.notes has no column gone for its cursor: pick one of id, changed_at',
      )
      const injected = 'changed_at" from notes; drop table notes; --'
      await expect(added(['public.notes'], { 'public.notes': injected })).rejects.toThrow(
        `public.notes has no column ${injected} for its cursor`,
      )
      await expect(added(['public.notes'], { 'public.visits': 'seen_at' })).rejects.toThrow(
        "Cursor columns name a cursor for public.visits, which Tables doesn't list",
      )
      const saved = await engine.sourceList(owner)
      expect(saved.filter(({ connector }) => connector === 'postgres')).toEqual([])
      expect(await superuser.unsafe('select count(*)::int as n from notes')).toEqual([{ n: 0 }])
    },
    LIVE_MS,
  )
})
