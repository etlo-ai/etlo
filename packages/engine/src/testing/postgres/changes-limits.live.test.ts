import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, owner, syncToEnd } from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS, slotHeldElsewhere } from './server.ts'
import { replicatedPostgres, replicatingIn } from './sources.ts'

const LIVE_MS = 120_000

const MILLION = 1_000_000

const MILLION_MS = 300_000

const WIDE_NOTE_CHARACTERS = 200

const MOST_CONNECTOR_BYTES = 300 * 1024 * 1024

const SAMPLE_EVERY_MS = 100

const HELD_FOR_MS = 3_000

const SENDER_TIMEOUT_SECONDS = 2

const BULK_ROWS = 100_000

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

const landed = (engine: Engine, id: string, table: string) =>
  duckdbOf(engine).rows<{ id: number; note: string | null; _deleted: boolean }>(
    `select id, note, _deleted from "${id}".${table} order by id`,
  )

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  const replicating = async (...tables: string[]) => replicatingIn(await database(), ...tables)

  const engineFor = () => openTestEngine({ networkAccess: 'private', subprocess: true })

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
