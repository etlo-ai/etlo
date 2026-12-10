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
import { databaseOfItsOwn, POSTGRES_VERSIONS } from './server.ts'
import { replicatedPostgres, replicatingIn } from './sources.ts'

const LIVE_MS = 120_000

const BULK_ROWS = 100_000

const SCHEDULED_SNAPSHOT_DAYS = 7

const DAY_MS = 24 * 60 * 60 * 1000

const SPLIT_ID = 1_000_000

afterEach(cleanup)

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
})
