import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, owner, syncToEnd } from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS } from './server.ts'
import { addedPostgres } from './sources.ts'

const LIVE_MS = 60_000

interface Landed {
  types: Record<string, string>
  rows: Record<string, string | null>[]
}

async function landed(engine: Engine, schema: string, table: string): Promise<Landed> {
  const db = duckdbOf(engine)
  const columns = await db.rows<{ name: string; type: string }>(
    `select column_name as name, data_type as type from information_schema.columns
     where table_schema = '${schema}' and table_name = '${table}' and column_name not like '\\_%' escape '\\'
     order by ordinal_position`,
  )
  const shown = columns.map(({ name }) => `"${name}"::varchar as "${name}"`)
  const rows = await db.rows<Record<string, string | null>>(
    `select ${shown.join(', ')} from "${schema}"."${table}"
     where _deleted is distinct from true order by id::bigint`,
  )
  return { types: Object.fromEntries(columns.map(({ name, type }) => [name, type])), rows }
}

async function everyRow(engine: Engine, schema: string, table: string) {
  const rows = await duckdbOf(engine).rows<{ id: number; code: string; _deleted: boolean }>(
    `select id::int as id, code, _deleted from "${schema}"."${table}" order by id, code`,
  )
  return rows.map(({ id, code, _deleted }) => `${id} ${code}${_deleted ? ' (deleted)' : ''}`)
}

const notes = async (engine: Engine, id: string) => (await engine.syncHistory(owner, id, 1))[0]?.notes ?? []

afterEach(cleanup)

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  async function synced(table: string, columns: string, rows: string) {
    const { superuser, settings } = await database()
    await superuser.unsafe(`create table ${table} (${columns}); insert into ${table} values ${rows};`)
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { id, first } = await addedPostgres(engine, settings, [table])
    expect(first.status).toBe('succeeded')
    return { superuser, engine, id }
  }

  test(
    "a column added that would land under an existing column's name lands under a suffix, and the existing one keeps its name",
    async () => {
      const { superuser, engine, id } = await synced(
        'clashing',
        'id int primary key, "OrderId" int',
        `(1, 10)`,
      )
      await superuser.unsafe(
        `alter table clashing add column order_id int; update clashing set order_id = 99`,
      )
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect((await landed(engine, id, 'clashing')).rows).toEqual([
        { id: '1', order_id: '10', order_id_2: '99' },
      ])
    },
    LIVE_MS,
  )

  test(
    'a column added under the name an existing one landed as takes a name of its own, and the existing one keeps its warehouse column',
    async () => {
      const { superuser, engine, id } = await synced(
        'suffixes',
        'id int primary key, "OrderId" int, order_id int',
        `(1, 10, 20)`,
      )
      expect((await landed(engine, id, 'suffixes')).rows).toEqual([
        { id: '1', order_id: '10', order_id_2: '20' },
      ])
      await superuser.unsafe(
        `alter table suffixes add column order_id_2 int; update suffixes set order_id_2 = 30`,
      )

      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect((await landed(engine, id, 'suffixes')).rows).toEqual([
        { id: '1', order_id: '10', order_id_2: '20', order_id_2_2: '30' },
      ])
    },
    LIVE_MS,
  )

  test(
    'a column dropped from a clash leaves the others in their warehouse columns, and its own stays',
    async () => {
      const { superuser, engine, id } = await synced(
        'dropped_clash',
        'id int primary key, "OrderId" int, order_id int, "ORDER_ID" int',
        `(1, 10, 20, 30)`,
      )
      await superuser.unsafe(
        `alter table dropped_clash drop column "OrderId"; insert into dropped_clash values (2, 21, 31)`,
      )

      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })
      expect((await landed(engine, id, 'dropped_clash')).rows).toEqual([
        { id: '1', order_id: null, order_id_2: '20', order_id_3: '30' },
        { id: '2', order_id: null, order_id_2: '21', order_id_3: '31' },
      ])
    },
    LIVE_MS,
  )

  test(
    'a column added in the database is in the table after the next sync, filled for the rows it read',
    async () => {
      const { superuser, engine, id } = await synced(
        'added',
        'id int primary key, total int',
        `(1, 10), (2, 20)`,
      )
      await superuser.unsafe(`alter table added add column note text; update added set note = 'n' || id;`)
      expect((await syncToEnd(engine, id)).status).toBe('succeeded')
      expect(await landed(engine, id, 'added')).toEqual({
        types: { id: 'BIGINT', total: 'BIGINT', note: 'VARCHAR' },
        rows: [
          { id: '1', total: '10', note: 'n1' },
          { id: '2', total: '20', note: 'n2' },
        ],
      })
    },
    LIVE_MS,
  )

  test.each([
    ['with a primary key', 'id int primary key, total int'],
    ['without a primary key', 'id int, total int'],
  ])(
    'a column dropped in the database stays in the table, %s, and the rows read afterwards hold NULL in it',
    async (_, columns) => {
      const table = columns.includes('primary') ? 'dropped_keyed' : 'dropped_keyless'
      const { superuser, engine, id } = await synced(table, columns, `(1, 10), (2, 20)`)
      await superuser.unsafe(`alter table ${table} drop column total; insert into ${table} values (3);`)
      expect((await syncToEnd(engine, id)).status).toBe('succeeded')
      expect(await landed(engine, id, table)).toEqual({
        types: { id: 'BIGINT', total: 'BIGINT' },
        rows: [
          { id: '1', total: null },
          { id: '2', total: null },
          { id: '3', total: null },
        ],
      })
    },
    LIVE_MS,
  )

  test(
    'a renamed column shows as a new column, and the old one stays, empty',
    async () => {
      const { superuser, engine, id } = await synced('renamed', 'id int primary key, total int', `(1, 10)`)
      await superuser.unsafe(`alter table renamed rename column total to amount`)
      expect((await syncToEnd(engine, id)).status).toBe('succeeded')
      expect(await landed(engine, id, 'renamed')).toEqual({
        types: { id: 'BIGINT', total: 'BIGINT', amount: 'BIGINT' },
        rows: [{ id: '1', total: null, amount: '10' }],
      })
    },
    LIVE_MS,
  )

  test(
    'a changed column type reads the table again by snapshot into a column of the new type, and the run says why',
    async () => {
      const { superuser, engine, id } = await synced(
        'retyped',
        'id int primary key, total int',
        `(1, 10), (2, 20)`,
      )
      await superuser.unsafe(
        `alter table retyped alter column total type numeric(10, 2); update retyped set total = total + 0.5`,
      )
      expect((await syncToEnd(engine, id)).status).toBe('succeeded')
      expect(await landed(engine, id, 'retyped')).toEqual({
        types: { id: 'BIGINT', total: 'DECIMAL(10,2)' },
        rows: [
          { id: '1', total: '10.50' },
          { id: '2', total: '20.50' },
        ],
      })
      expect(await notes(engine, id)).toContain(
        'retyped: the column total changed from BIGINT to DECIMAL(10,2), so the stream is read again whole into a ' +
          'table of its new shape. The table keeps its rows until that read completes.',
      )
    },
    LIVE_MS,
  )

  test(
    'a changed primary key reads the table again by snapshot, and the run says why',
    async () => {
      const { superuser, engine, id } = await synced(
        'rekeyed',
        'id int primary key, code text not null',
        `(1, 'a'), (2, 'b')`,
      )
      await superuser.unsafe(`
        alter table rekeyed drop constraint rekeyed_pkey, add primary key (code);
        update rekeyed set id = 3 where code = 'b';
      `)
      expect((await syncToEnd(engine, id)).status).toBe('succeeded')
      expect(await everyRow(engine, id, 'rekeyed')).toEqual(['1 a', '3 b'])
      expect(await notes(engine, id)).toContain(
        'rekeyed: the primary key changed from (id) to (code), so the stream is read again whole into a table of ' +
          'its new shape. The table keeps its rows until that read completes.',
      )
    },
    LIVE_MS,
  )

  test(
    'a table that lost its primary key is read by snapshot from then on, replacing its table',
    async () => {
      const { superuser, engine, id } = await synced(
        'unkeyed',
        'id int primary key, code text',
        `(1, 'a'), (2, 'b')`,
      )
      await superuser.unsafe(
        `alter table unkeyed drop constraint unkeyed_pkey; insert into unkeyed values (1, 'again')`,
      )
      expect((await syncToEnd(engine, id)).status).toBe('succeeded')
      expect(await everyRow(engine, id, 'unkeyed')).toEqual(['1 a', '1 again', '2 b'])
      expect(await notes(engine, id)).toContain(
        'unkeyed: the primary key (id) was dropped, so from now on the stream is read whole on every sync and ' +
          'replaces its table. The table keeps its rows until that read completes.',
      )
      await superuser.unsafe(`delete from unkeyed where code = 'a'`)
      expect((await syncToEnd(engine, id)).status).toBe('succeeded')
      expect(await everyRow(engine, id, 'unkeyed')).toEqual(['1 again', '2 b'])
    },
    LIVE_MS,
  )

  test(
    'a table that gained a primary key is read again by snapshot and merged on it from then on',
    async () => {
      const { superuser, engine, id } = await synced('keyed_later', 'id int, code text', `(1, 'a'), (2, 'b')`)
      await superuser.unsafe(`alter table keyed_later add primary key (id)`)
      expect((await syncToEnd(engine, id)).status).toBe('succeeded')
      expect(await notes(engine, id)).toContain(
        'keyed_later: the primary key (id) was added, so the stream is read again whole into a table of its new ' +
          'shape. The table keeps its rows until that read completes.',
      )
      await superuser.unsafe(
        `update keyed_later set code = 'a, edited' where id = 1; delete from keyed_later where id = 2`,
      )
      expect((await syncToEnd(engine, id)).status).toBe('succeeded')
      expect(await everyRow(engine, id, 'keyed_later')).toEqual(['1 a, edited', '2 b (deleted)'])
    },
    LIVE_MS,
  )

  test.each([
    ['dropped', (table: string) => `drop table ${table}`, 'has no table or view public.gone_dropped'],
    [
      'no longer readable',
      (table: string, role: string) => `revoke select on ${table} from ${role}`,
      'may not read public.gone_no_longer_readable',
    ],
  ])(
    'a table %s fails its own stream, saying so, and the other tables sync',
    async (how, change, said) => {
      const table = `gone_${how.replaceAll(' ', '_')}`
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table ${table} (id int primary key, code text); insert into ${table} values (1, 'a');
        create table kept_beside_${table} (id int primary key, code text); insert into kept_beside_${table} values (1, 'a');
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, [table, `kept_beside_${table}`])
      expect(first.status).toBe('succeeded')
      await superuser.unsafe(
        `${change(table, settings.user)}; insert into kept_beside_${table} values (2, 'b')`,
      )
      const later = await syncToEnd(engine, id)
      expect(later.status).toBe('partial')
      const [run] = await engine.syncHistory(owner, id, 1)
      const failed = run?.streams?.find(({ stream }) => stream === table)
      expect(failed).toMatchObject({ status: 'failed' })
      expect(failed?.error).toContain(said)
      expect(await everyRow(engine, id, `kept_beside_${table}`)).toEqual(['1 a', '2 b'])
      expect(await everyRow(engine, id, table)).toEqual(['1 a'])
    },
    LIVE_MS,
  )
})
