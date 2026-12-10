import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, syncToEnd } from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS } from './server.ts'
import { addedPostgres } from './sources.ts'

const LIVE_MS = 60_000

afterEach(cleanup)

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  test(
    "a table with a primary key lands in the source's schema, and a row deleted from it is then marked _deleted",
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table orders (id int primary key, customer text, total float8, paid boolean, placed timestamptz);
        insert into orders values
          (1, 'Ada', 12.5, true, '2026-03-04 05:06:07.123456+00'),
          (2, E'Grace\\ttab\\nline', null, false, '2026-03-05 00:00:00+02'),
          (3, 'Edsger', 7, null, null);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['orders'])
      expect(first).toMatchObject({ status: 'succeeded', records: 3 })
      const landed = () =>
        duckdbOf(engine).rows(
          `select id, customer, total, paid, strftime(placed, '%Y-%m-%d %H:%M:%S.%f') as placed, _deleted
           from "${id}".orders order by id`,
        )
      expect(await landed()).toEqual([
        {
          id: 1,
          customer: 'Ada',
          total: 12.5,
          paid: true,
          placed: '2026-03-04 05:06:07.123456',
          _deleted: false,
        },
        {
          id: 2,
          customer: 'Grace\ttab\nline',
          total: null,
          paid: false,
          placed: '2026-03-04 22:00:00.000000',
          _deleted: false,
        },
        { id: 3, customer: 'Edsger', total: 7, paid: null, placed: null, _deleted: false },
      ])

      await superuser.unsafe(`delete from orders where id = 2`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect((await landed()).map((row) => [row.id, row._deleted])).toEqual([
        [1, false],
        [2, true],
        [3, false],
      ])
    },
    LIVE_MS,
  )

  test(
    'a table without a primary key is replaced on each sync, so a row deleted from it is gone',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table visits (page text, seen date);
        insert into visits values ('/home', '2026-01-01'), ('/about', '2026-01-02');
        create schema reports;
        grant usage on schema reports to "${settings.user}";
        create view reports.daily as select seen, count(*) as visits from visits group by seen;
        grant select on reports.daily to "${settings.user}";
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['visits', 'reports.daily'])
      expect(first).toMatchObject({ status: 'succeeded', records: 4 })
      const landed = async () => ({
        visits: await duckdbOf(engine).rows(`select page from "${id}".visits order by page`),
        daily: await duckdbOf(engine).rows(
          `select seen::varchar as seen, visits from "${id}".reports_daily order by seen`,
        ),
      })
      expect(await landed()).toEqual({
        visits: [{ page: '/about' }, { page: '/home' }],
        daily: [
          { seen: '2026-01-01', visits: 1 },
          { seen: '2026-01-02', visits: 1 },
        ],
      })

      await superuser.unsafe(`delete from visits where page = '/about'`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect(await landed()).toEqual({
        visits: [{ page: '/home' }],
        daily: [{ seen: '2026-01-01', visits: 1 }],
      })
    },
    LIVE_MS,
  )
})
