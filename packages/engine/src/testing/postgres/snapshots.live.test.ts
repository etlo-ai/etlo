import type { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import type { PartitionProgress } from '../../shared/types.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, owner, syncToEnd, until } from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS } from './server.ts'
import { addedPostgres } from './sources.ts'

const LIVE_MS = 120_000

const ROWS = 20_000

const CHUNKS_OF_ROWS = 5

const ROWS_IN_FIRST_CHUNK = 1_000

const EVERY_CHUNK_SHOWN = { progressEveryMs: 0 }

afterEach(cleanup)

function onChunk(engine: Engine, number: number, then: (sourceId: string) => Promise<unknown>) {
  const done = Promise.withResolvers<unknown>()
  const stop = engine.subscribe(owner, (event) => {
    if (event.type !== 'sync' || !event.partition || event.partition.number < number) return
    stop()
    then(event.sourceId).then(done.resolve, done.reject)
  })
  return done.promise
}

async function checkpointedAfter(engine: Engine, id: string, stream: string) {
  const [saved] = await duckdbOf(engine).rows<{ state: string }>(
    `select state from _sync.stream_state where source_id = '${id}' and stream = '${stream}'`,
  )
  if (!saved) throw new Error(`The stopped run committed no checkpoint of ${stream}`)
  return Number((JSON.parse(saved.state) as { after: string[] }).after[0])
}

async function rowsPast(superuser: SQL, table: string, id: number) {
  const [past] = (await superuser.unsafe(`select count(*)::int as n from ${table} where id > ${id}`)) as {
    n: number
  }[]
  return past!.n
}

function chunksShown(engine: Engine) {
  const shown: PartitionProgress[] = []
  const stop = engine.subscribe(owner, (event) => {
    if (event.type === 'sync' && event.partition) shown.push(event.partition)
  })
  return { shown, stop }
}

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  async function bigTable(name: string) {
    const { superuser } = await database()
    await superuser.unsafe(`
      create table ${name} (id int primary key, note text);
      insert into ${name} select i, 'first ' || repeat('x', 200) || i from generate_series(1, ${ROWS}) i;
      analyze ${name};
    `)
    return superuser
  }

  const landed = async (engine: Engine, id: string, table: string) =>
    duckdbOf(engine).rows<{ id: number; note: string; _deleted: boolean }>(
      `select id, left(note, 6) as note, _deleted from "${id}".${table} order by id`,
    )

  test(
    'a big table is read in chunks, and the run shows how many of them it has read',
    async () => {
      await bigTable('events')
      const { settings } = await database()
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { shown, stop } = chunksShown(engine)
      const { id, first } = await addedPostgres(engine, settings, ['events'])
      stop()
      expect(first).toMatchObject({ status: 'succeeded', records: ROWS })
      expect(shown.at(0)).toEqual({ number: 1, total: CHUNKS_OF_ROWS, kind: 'part' })
      expect(shown.at(-1)).toEqual({ number: CHUNKS_OF_ROWS, total: CHUNKS_OF_ROWS, kind: 'part' })
      const rows = await landed(engine, id, 'events')
      expect(rows).toHaveLength(ROWS)
      expect(new Set(rows.map((row) => row.id)).size).toBe(ROWS)
    },
    LIVE_MS,
  )

  test(
    'a key of several columns, of text with quotes and backslashes, times and uuids, reads every row once across chunks',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table lines (region text, placed timestamptz, code uuid, amount int,
          primary key (region, placed, code));
        insert into lines select
          E'O''Brien \\\\ ' || (array['north', 'süd', 'Zeta', 'east'])[1 + i % 4],
          timestamptz '2026-01-01 00:00:00+00' + (i / 7) * interval '1 second 250 milliseconds',
          md5(i::text)::uuid,
          i
        from generate_series(1, 2600) i;
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['lines'])
      expect(first).toMatchObject({ status: 'succeeded', records: 2600 })
      const [read] = await duckdbOf(engine).rows<{ rows: number; amounts: number; total: number }>(
        `select count(*)::int as rows, count(distinct amount)::int as amounts, sum(amount)::int as total
         from "${id}".lines`,
      )
      expect(read).toEqual({ rows: 2600, amounts: 2600, total: (2600 * 2601) / 2 })
    },
    LIVE_MS,
  )

  test(
    'a key the warehouse names differently, of a type read as something else, still reads every row once across chunks',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table priced ("Price" money, "Item Name" text, quantity int, primary key ("Price", "Item Name"));
        insert into priced select (i % 300)::numeric::money, 'item ' || i, i from generate_series(1, 2600) i;
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['priced'])
      expect(first).toMatchObject({ status: 'succeeded', records: 2600 })
      const [read] = await duckdbOf(engine).rows<{ rows: number; quantities: number }>(
        `select count(*)::int as rows, count(distinct quantity)::int as quantities from "${id}".priced`,
      )
      expect(read).toEqual({ rows: 2600, quantities: 2600 })
    },
    LIVE_MS,
  )

  test(
    'a citext key whose extension is outside the search path, and an array key, read every row once across chunks',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create schema if not exists keys_ext;
        create extension if not exists citext schema keys_ext;
        create table handles (name keys_ext.citext collate "C" primary key, n int);
        insert into handles select
          case when i % 2 = 0 then 'K' else 'k' end || md5(i::text), i
        from generate_series(1, 2600) i;
        create table tagged (tags int[] primary key, n int);
        insert into tagged select array[i % 50, i], i from generate_series(1, 2600) i;
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['handles', 'tagged'])
      expect(first).toMatchObject({ status: 'succeeded', records: 5200 })
      for (const table of ['handles', 'tagged']) {
        const [read] = await duckdbOf(engine).rows<{ rows: number; numbers: number }>(
          `select count(*)::int as rows, count(distinct n)::int as numbers from "${id}".${table}`,
        )
        expect(read).toEqual({ rows: 2600, numbers: 2600 })
      }
    },
    LIVE_MS,
  )

  test(
    'a snapshot stopped mid-table resumes at its last checkpoint, and once complete marks deleted exactly the rows the database no longer holds',
    async () => {
      const superuser = await bigTable('orders')
      const { settings } = await database()
      const engine = await openTestEngine({ networkAccess: 'private', limits: EVERY_CHUNK_SHOWN })
      const { id } = await addedPostgres(engine, settings, ['orders'])

      const stopped = onChunk(engine, CHUNKS_OF_ROWS, (sourceId) => engine.stopSync(owner, sourceId))
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'stopped' })
      await stopped
      const checkpointed = await checkpointedAfter(engine, id, 'orders')
      expect(checkpointed).toBeGreaterThanOrEqual(ROWS_IN_FIRST_CHUNK)
      const [changedLater, goneLater] = [ROWS - 1, ROWS]
      expect(checkpointed).toBeLessThan(changedLater)
      await superuser.unsafe(`
        update orders set note = 'later' where id in (5, ${changedLater});
        delete from orders where id in (10, ${goneLater});
        insert into orders values (${ROWS + 1}, 'added');
      `)

      const resumed = await syncToEnd(engine, id)
      expect(resumed.status).toBe('succeeded')
      expect(resumed.records).toBe(await rowsPast(superuser, 'orders', checkpointed))
      const after = await landed(engine, id, 'orders')
      expect(after).toHaveLength(ROWS + 1)
      expect(after.filter((row) => row._deleted).map((row) => row.id)).toEqual([goneLater])
      const byId = new Map(after.map((row) => [row.id, row]))
      expect([5, 10, changedLater, ROWS + 1].map((key) => byId.get(key)?.note)).toEqual([
        'first ',
        'first ',
        'later',
        'added',
      ])

      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: ROWS - 1 })
      const next = new Map((await landed(engine, id, 'orders')).map((row) => [row.id, row]))
      expect([5, 10].map((key) => [next.get(key)?.note, next.get(key)?._deleted])).toEqual([
        ['later', false],
        ['first ', true],
      ])
    },
    LIVE_MS,
  )

  test(
    'a connection dropped mid-table fails the run, and the next sync resumes at its last checkpoint',
    async () => {
      const superuser = await bigTable('payments')
      const { settings } = await database()
      const engine = await openTestEngine({ networkAccess: 'private', limits: EVERY_CHUNK_SHOWN })
      const { id } = await addedPostgres(engine, settings, ['payments'])

      const waitingOnLock = `select count(*)::int as n from pg_stat_activity
        where usename = '${settings.user}' and wait_event_type = 'Lock'`
      const dropped = onChunk(engine, 2, () =>
        superuser.begin(async (held) => {
          await held.unsafe(`lock table payments in access exclusive mode`)
          await until(
            () => held.unsafe(waitingOnLock) as Promise<{ n: number }[]>,
            ([waiting]) => waiting!.n > 0,
          )
          await held.unsafe(
            `select pg_terminate_backend(pid) from pg_stat_activity where usename = '${settings.user}'`,
          )
        }),
      )
      const cut = await syncToEnd(engine, id)
      await dropped
      expect(cut.status).toBe('failed')
      const checkpointed = await checkpointedAfter(engine, id, 'payments')
      expect(checkpointed).toBeGreaterThanOrEqual(ROWS_IN_FIRST_CHUNK)

      const resumed = await syncToEnd(engine, id)
      expect(resumed.status).toBe('succeeded')
      expect(resumed.records).toBe(await rowsPast(superuser, 'payments', checkpointed))
      const rows = await landed(engine, id, 'payments')
      expect(rows).toHaveLength(ROWS)
      expect(rows.filter((row) => row._deleted)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    "a first statement slow to return its first row doesn't trip the stall watchdog while the database works on it",
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table quick (id int primary key);
        insert into quick values (1);
        create view slow as select id, pg_sleep(3)::text as waited from quick;
      `)
      const engine = await openTestEngine({
        networkAccess: 'private',
        limits: { stallAfterMs: 1_500, checkEveryMs: 100 },
      })
      const { first } = await addedPostgres(engine, settings, ['slow', 'quick'])
      expect(first).toMatchObject({ status: 'succeeded', records: 2 })
    },
    LIVE_MS,
  )
})
