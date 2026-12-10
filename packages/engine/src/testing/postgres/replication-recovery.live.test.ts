import type { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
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
import { databaseOfItsOwn, POSTGRES_VERSIONS, type ReaderSettings } from './server.ts'
import { replicatedDraft, replicatedPostgres, replicatingIn } from './sources.ts'

const LIVE_MS = 120_000

const BIG_TRANSACTION_ROWS = 100_000

const BALLAST_ROWS = 3_000_000

const WAITING_CONSUMER_MS = 1_000

afterEach(cleanup)

interface Slot {
  confirmed: string
  active: boolean
}

async function slotOf(superuser: SQL, slot: string): Promise<Slot | null> {
  const [found] = (await superuser.unsafe(
    `select confirmed_flush_lsn::text as confirmed, active from pg_replication_slots where slot_name = $1`,
    [slot],
  )) as Slot[]
  return found ?? null
}

async function slotsOf(superuser: SQL, database: string) {
  const rows = (await superuser.unsafe(`select slot_name from pg_replication_slots where database = $1`, [
    database,
  ])) as { slot_name: string }[]
  return rows.map((row) => row.slot_name)
}

function lsn(text: string) {
  const [high = '0', low = '0'] = text.split('/')
  return (BigInt(`0x${high}`) << 32n) | BigInt(`0x${low}`)
}

function connectorProcesses() {
  const listed = Bun.spawnSync(['pgrep', '-P', String(process.pid)]).stdout.toString()
  return listed
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(Number)
}

function whenRecordsArrive(engine: Engine, then: () => void) {
  const stop = engine.subscribe(owner, (event) => {
    if (event.type !== 'sync' || !/all tables: [1-9][\d,]* records/.test(event.message ?? '')) return
    stop()
    then()
  })
}

const landed = (engine: Engine, id: string, table: string) =>
  duckdbOf(engine).rows<{ id: number; note: string | null; _deleted: boolean }>(
    `select id, note, _deleted from "${id}".${table} order by id`,
  )

async function publicationsOf(superuser: SQL) {
  const rows = (await superuser.unsafe(`select pubname from pg_publication`)) as { pubname: string }[]
  return rows.map((row) => row.pubname)
}

async function warningsOf(engine: Engine, id: string) {
  const status = (await engine.sourceStatuses(owner)).find((source) => source.id === id)
  return status?.lastRun?.warnings ?? []
}

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  async function replicating(...tables: string[]) {
    return replicatingIn(await database(), ...tables)
  }

  const engineFor = (limits?: NonNullable<Parameters<typeof openTestEngine>[0]>['limits']) =>
    openTestEngine({ networkAccess: 'private', subprocess: true, ...(limits && { limits }) })

  async function added(engine: Engine, settings: ReaderSettings, tables: string[]) {
    return replicatedPostgres(engine, settings, tables)
  }

  test(
    'a consumer killed after it received changes and before it acknowledged them gets them again and applies them once',
    async () => {
      const { superuser, settings } = await replicating('events')
      const engine = await engineFor()
      const { id, names } = await added(engine, settings, ['events'])
      const before = lsn((await slotOf(superuser, names.slot))!.confirmed)
      await superuser.unsafe(
        `insert into events select i, 'event ' || i from generate_series(1, ${BIG_TRANSACTION_ROWS}) i`,
      )

      whenRecordsArrive(engine, () => {
        for (const pid of connectorProcesses()) process.kill(pid, 'SIGKILL')
      })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'failed' })
      expect(await landed(engine, id, 'events')).toEqual([])
      await until(
        () => slotOf(superuser, names.slot),
        (slot) => slot?.active === false,
        10_000,
      )
      expect(lsn((await slotOf(superuser, names.slot))!.confirmed)).toBe(before)

      expect(await syncToEnd(engine, id)).toMatchObject({
        status: 'succeeded',
        records: BIG_TRANSACTION_ROWS,
      })
      const [counted] = await duckdbOf(engine).rows<{ rows: number; ids: number }>(
        `select count(*)::int as rows, count(distinct id)::int as ids from "${id}".events`,
      )
      expect(counted).toEqual({ rows: BIG_TRANSACTION_ROWS, ids: BIG_TRANSACTION_ROWS })
    },
    LIVE_MS,
  )

  test(
    'a consumer killed while it waits, holding a transaction it has not checkpointed, leaves the slot where the warehouse stands, and the next sync reads that transaction again',
    async () => {
      const { superuser, settings } = await replicatingIn(await databaseOfItsOwn(version), 'visits')
      await superuser.unsafe(`create table ballast (id int primary key, note text)`)
      const engine = await engineFor({ progressEveryMs: 0 })
      const { id, names } = await added(engine, settings, ['visits'])
      const before = lsn((await slotOf(superuser, names.slot))!.confirmed)
      await superuser.unsafe(`insert into visits values (1, 'one'), (2, 'two'), (3, 'three')`)
      await superuser.unsafe(
        `insert into ballast select i, 'ballast ' || i from generate_series(1, ${BALLAST_ROWS}) i`,
      )

      const killed = Promise.withResolvers<void>()
      whenRecordsArrive(engine, () => {
        const waited = until(
          () => slotOf(superuser, names.slot),
          (slot) => slot !== null && lsn(slot.confirmed) > before,
          WAITING_CONSUMER_MS,
        ).catch(() => null)
        void waited.then(() => {
          for (const pid of connectorProcesses()) process.kill(pid, 'SIGKILL')
          killed.resolve()
        })
      })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'failed' })
      await killed.promise
      await until(
        () => slotOf(superuser, names.slot),
        (slot) => slot?.active === false,
        10_000,
      )
      expect(lsn((await slotOf(superuser, names.slot))!.confirmed)).toBe(before)

      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 3, warnings: [] })
      expect(await landed(engine, id, 'visits')).toEqual([
        { id: 1, note: 'one', _deleted: false },
        { id: 2, note: 'two', _deleted: false },
        { id: 3, note: 'three', _deleted: false },
      ])
    },
    LIVE_MS,
  )

  test(
    'a table taken out of the source misses no change: when it comes back it is read again by snapshot, its rows deleted meanwhile marked deleted, then followed',
    async () => {
      const { superuser, settings } = await replicating('stock', 'prices')
      await superuser.unsafe(
        `insert into stock values (1, 'ten'); insert into prices values (1, 'low'), (3, 'old')`,
      )
      const engine = await engineFor()
      const { id } = await added(engine, settings, ['stock', 'prices'])
      await engine.editSource(owner, id, { config: { tables: ['public.stock'] } })
      await superuser.unsafe(
        `update prices set note = 'high' where id = 1; insert into prices values (2, 'new'); delete from prices where id = 3`,
      )
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded' })

      await engine.editSource(owner, id, { config: { tables: ['public.stock', 'public.prices'] } })
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 2 })
      await superuser.unsafe(`delete from prices where id = 2`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(await landed(engine, id, 'prices')).toEqual([
        { id: 1, note: 'high', _deleted: false },
        { id: 2, note: 'new', _deleted: true },
        { id: 3, note: 'old', _deleted: true },
      ])
    },
    LIVE_MS,
  )

  test(
    'a slot dropped on the server between syncs: the next sync makes a new one and reads every table again, keeping their rows until the new ones land, and says why',
    async () => {
      const { superuser, settings } = await replicating('orders', 'lines')
      await superuser.unsafe(`
        insert into orders values (1, 'open'), (2, 'open'), (3, 'open');
        insert into lines values (10, 'a');
      `)
      const engine = await engineFor({ progressEveryMs: 0 })
      const { id, names } = await added(engine, settings, ['orders', 'lines'])
      await superuser.unsafe(`select pg_drop_replication_slot('${names.slot}')`)
      await superuser.unsafe(`
        update orders set note = 'paid' where id = 1;
        delete from orders where id = 2;
        insert into lines values (11, 'b');
      `)
      const during = Promise.withResolvers<number>()
      whenRecordsArrive(engine, () => {
        landed(engine, id, 'orders').then((rows) => during.resolve(rows.length), during.reject)
      })

      const repaired = await syncToEnd(engine, id)

      const why = `The server dropped the replication slot ${names.slot}`
      expect(repaired).toMatchObject({ status: 'succeeded', warnings: [expect.stringContaining(why)] })
      expect(await during.promise).toBe(3)
      expect(await landed(engine, id, 'orders')).toEqual([
        { id: 1, note: 'paid', _deleted: false },
        { id: 2, note: 'open', _deleted: true },
        { id: 3, note: 'open', _deleted: false },
      ])
      expect((await landed(engine, id, 'lines')).map((row) => row.id)).toEqual([10, 11])
      expect(await slotOf(superuser, names.slot)).toMatchObject({ active: false })
      expect(await warningsOf(engine, id)).toEqual(repaired.warnings)

      await superuser.unsafe(`delete from orders where id = 3`)
      const followed = await syncToEnd(engine, id)
      expect(followed).toMatchObject({ status: 'succeeded', records: 1, warnings: [] })
      expect((await landed(engine, id, 'orders')).at(-1)).toEqual({ id: 3, note: 'open', _deleted: true })
    },
    LIVE_MS,
  )

  test(
    'a deleted source leaves no slot and no publication in the database',
    async () => {
      const { superuser, settings } = await replicating('bins')
      const engine = await engineFor()
      const { id, names } = await added(engine, settings, ['bins'])
      expect(await slotsOf(superuser, settings.database)).toContain(names.slot)
      expect(await publicationsOf(superuser)).toContain(names.publication)

      const deleted = await engine.deleteSource(owner, id)

      expect(deleted.left).toEqual([])
      expect(await slotsOf(superuser, settings.database)).not.toContain(names.slot)
      expect(await publicationsOf(superuser)).not.toContain(names.publication)
    },
    LIVE_MS,
  )

  test(
    'a source deleted while its database refuses it is deleted all the same, and says the slot is still there with the statement that drops it',
    async () => {
      const { superuser, settings } = await replicatingIn(await databaseOfItsOwn(version), 'crates')
      const engine = await engineFor()
      const { id, names } = await added(engine, settings, ['crates'])
      await superuser.unsafe(`alter role "${settings.user}" nologin`)

      const deleted = await engine.deleteSource(owner, id)

      expect(await workspaceOf(engine).source(id)).toBeUndefined()
      expect(deleted.left).toEqual([
        {
          kind: 'statement',
          what: expect.stringMatching(
            new RegExp(`^The replication slot ${names.slot} is still in the database`),
          ),
          statement: `select pg_drop_replication_slot('${names.slot}')`,
          madeBy: 'etlo',
        },
        {
          kind: 'statement',
          what: expect.stringContaining(`The publication ${names.publication} is still in the database`),
          statement: `drop publication "${names.publication}"`,
          madeBy: 'etlo',
        },
      ])
      expect(JSON.stringify(deleted.left)).not.toContain(settings.password)
      expect(await slotsOf(superuser, settings.database)).toEqual([names.slot])
      for (const { statement } of deleted.left as { statement: string }[]) await superuser.unsafe(statement)
      expect(await slotsOf(superuser, settings.database)).toEqual([])
      expect(await publicationsOf(superuser)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    'turning logical replication off drops the slot and the publication, and the tables are read by query from then on',
    async () => {
      const { superuser, settings } = await replicatingIn(await databaseOfItsOwn(version), 'pallets')
      await superuser.unsafe(`insert into pallets values (1, 'full')`)
      const engine = await engineFor()
      const { id } = await added(engine, settings, ['pallets'])

      await engine.editSource(owner, id, { config: { changes: 'query' } })

      expect(await slotsOf(superuser, settings.database)).toEqual([])
      expect(await publicationsOf(superuser)).toEqual([])
      await superuser.unsafe(`update pallets set note = 'empty'`)
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(await landed(engine, id, 'pallets')).toEqual([{ id: 1, note: 'empty', _deleted: false }])
      expect(await slotsOf(superuser, settings.database)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    "turning logical replication off while the slot can't be dropped goes ahead, and says the slot and the publication are still there with the statements that drop them",
    async () => {
      const { superuser, settings } = await replicatingIn(await databaseOfItsOwn(version), 'trolleys')
      const engine = await engineFor()
      const { id, names } = await added(engine, settings, ['trolleys'])
      await superuser.unsafe(`alter role "${settings.user}" noreplication`)

      const turnedOff = await engine.editSource(owner, id, { config: { changes: 'query' } })

      expect((await workspaceOf(engine).source(id))?.config.changes).toBe('query')
      expect(turnedOff.left).toEqual([
        {
          kind: 'statement',
          what: expect.stringMatching(
            new RegExp(`^The replication slot ${names.slot} is still in the database`),
          ),
          statement: `select pg_drop_replication_slot('${names.slot}')`,
          madeBy: 'etlo',
        },
        {
          kind: 'statement',
          what: expect.stringContaining(
            `The publication ${names.publication} is still in the database, since Etlo drops it only once the slot is gone`,
          ),
          statement: `drop publication "${names.publication}"`,
          madeBy: 'etlo',
        },
      ])
      expect(JSON.stringify(turnedOff.left)).not.toContain(settings.password)
      expect(await slotsOf(superuser, settings.database)).toEqual([names.slot])
      for (const { statement } of turnedOff.left as { statement: string }[]) await superuser.unsafe(statement)
      expect(await slotsOf(superuser, settings.database)).toEqual([])
      expect(await publicationsOf(superuser)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    "a source whose statements weren't approved fails its sync and runs nothing in the database",
    async () => {
      const { superuser, settings } = await replicatingIn(await databaseOfItsOwn(version), 'unapproved')
      const engine = await engineFor()
      const draft = replicatedDraft(settings, ['unapproved'])
      await expect(engine.createSource(owner, { name: 'Unapproved', ...draft })).rejects.toThrow('approve')
      await workspaceOf(engine).saveSource({
        id: 'unapproved',
        name: 'Unapproved',
        connector: 'postgres',
        config: draft.config,
      })
      await engine['binding'].save(
        await engine['binding'].access({
          connector: await engine['connectors'].get('postgres'),
          config: draft.config,
          secrets: { kind: 'entered', typed: { password: settings.password } },
          confirmedHosts: draft.confirmedHosts,
        }),
        'unapproved',
      )
      const synced = await syncToEnd(engine, 'unapproved')
      expect(synced).toMatchObject({ status: 'failed', error: expect.stringContaining('approve') })
      expect(await slotsOf(superuser, settings.database)).toEqual([])
      const publications = (await superuser.unsafe(`select pubname from pg_publication`)) as unknown[]
      expect(publications).toEqual([])
    },
    LIVE_MS,
  )
})
