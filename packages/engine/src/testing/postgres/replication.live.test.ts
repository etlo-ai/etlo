import type { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import {
  cleanup,
  duckdbOf,
  onCleanup,
  onceForAllTests,
  openTestEngine,
  owner,
  syncToEnd,
  until,
  workspaceOf,
} from '../harness.ts'
import {
  databaseOfItsOwn,
  idleJustPastAWalSwitch,
  POSTGRES_VERSIONS,
  slotHeldElsewhere,
  type ReaderSettings,
} from './server.ts'
import { readinessOf, replicatedDraft, replicatedPostgres, replicatingIn } from './sources.ts'

const LIVE_MS = 120_000

const QUIET_SYNC_MS = 8_000

const BIG_TRANSACTION_ROWS = 100_000

const SNAPSHOT_ROWS = 20_000

const BALLAST_ROWS = 3_000_000

const WAITING_CONSUMER_MS = 1_000

const IDLE_SYNC_MS = 15_000

const IDLE_TEST_MS = 240_000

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

async function insertPosition(superuser: SQL) {
  const [row] = (await superuser.unsafe(`select pg_current_wal_insert_lsn()::text as position`)) as {
    position: string
  }[]
  return lsn(row!.position)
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
    'the first sync makes the slot and reads the tables; a later one applies the inserts, updates and deletes committed since, for all tables together',
    async () => {
      const { superuser, settings } = await replicating('shipments', 'parcels')
      await superuser.unsafe(`
        insert into shipments values (1, 'packed'), (2, 'packed'), (3, 'packed');
        insert into parcels values (10, 'small');
      `)
      const engine = await engineFor()
      const { id, first, names } = await added(engine, settings, ['shipments', 'parcels'])
      expect(first).toMatchObject({ status: 'succeeded', records: 4 })
      expect(await slotOf(superuser, names.slot)).toMatchObject({ active: false })

      await superuser.unsafe(`
        begin;
        insert into shipments values (4, 'packed');
        update shipments set note = 'shipped' where id = 1;
        delete from shipments where id = 2;
        insert into parcels values (11, 'large');
        commit;
      `)
      const later = await syncToEnd(engine, id)
      expect(later).toMatchObject({ status: 'succeeded', records: 4 })
      expect(await landed(engine, id, 'shipments')).toEqual([
        { id: 1, note: 'shipped', _deleted: false },
        { id: 2, note: 'packed', _deleted: true },
        { id: 3, note: 'packed', _deleted: false },
        { id: 4, note: 'packed', _deleted: false },
      ])
      expect((await landed(engine, id, 'parcels')).map((row) => row.id)).toEqual([10, 11])
      expect(await slotOf(superuser, names.slot)).toMatchObject({ active: false })
      const status = (await engine.sourceStatuses(owner)).find((source) => source.id === id)
      expect(status?.streamHealth.map(({ stream, health }) => [stream, health])).toEqual([
        ['shipments', 'fresh'],
        ['parcels', 'fresh'],
      ])
      const history = await engine.syncHistory(owner, id, 5)
      expect(history.map((run) => [run.status, run.records])).toEqual([
        ['succeeded', 4],
        ['succeeded', 4],
      ])
    },
    LIVE_MS,
  )
  test(
    'a role that may not replicate is told so, in its own message, and no slot is made',
    async () => {
      const own = await databaseOfItsOwn(version)
      const { superuser, settings } = own
      await superuser.unsafe(
        `create table plain (id int primary key); alter table plain owner to "${settings.user}"`,
      )
      await superuser.unsafe(`grant create on database "${settings.database}" to "${settings.user}"`)
      const engine = await engineFor()
      const readiness = await readinessOf(engine, settings, ['plain'])
      expect(readiness.lacks.map((lack) => lack.message)).toEqual([
        expect.stringContaining(`alter role ${settings.user} replication`),
      ])
      const tested = await engine.testSource(owner, {
        ...replicatedDraft(settings, ['plain']),
        replicationNames: readiness.names,
      })
      expect(tested).toMatchObject({
        status: 'failed',
        failed: { stage: 'replication', message: expect.stringContaining('may not replicate') },
      })
      const creating = engine.createSource(owner, {
        name: 'Plain',
        ...replicatedDraft(settings, ['plain']),
        approvedReplication: readiness.names,
      })
      await expect(creating).rejects.toThrow(`alter role ${settings.user} replication`)
      expect(await slotsOf(superuser, settings.database)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    'a role that may not run txid_current(), with which a sync notes its position, is told so before any slot is made',
    async () => {
      const { superuser, settings } = await replicatingIn(await databaseOfItsOwn(version), 'meters')
      await superuser.unsafe('revoke execute on function txid_current() from public')
      const engine = await engineFor()
      const readiness = await readinessOf(engine, settings, ['meters'])
      expect(readiness.lacks.map((lack) => lack.message)).toEqual([
        expect.stringContaining(`grant execute on function txid_current() to ${settings.user}`),
      ])
      const creating = engine.createSource(owner, {
        name: 'Meters',
        ...replicatedDraft(settings, ['meters']),
        approvedReplication: readiness.names,
      })
      await expect(creating).rejects.toThrow('txid_current()')
      expect(await slotsOf(superuser, settings.database)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    "a role that can't make the publication is shown the statement for an owner, and the test passes once an owner ran it",
    async () => {
      const { superuser, settings } = await replicating()
      await superuser.unsafe(
        `create table invoices (id int primary key, note text); insert into invoices values (1, 'due')`,
      )
      const engine = await engineFor()
      const first = await readinessOf(engine, settings, ['invoices'])
      const [lack] = first.lacks
      expect(lack).toEqual({
        kind: 'owner-runs',
        message: expect.stringContaining('ask an owner'),
        statement: `create publication "${first.names.publication}" for table "public"."invoices" with (publish_via_partition_root = true)`,
      })
      const approvedNow = {
        name: 'Invoices',
        ...replicatedDraft(settings, ['invoices']),
        approvedReplication: first.names,
      }
      await expect(engine.createSource(owner, approvedNow)).rejects.toThrow('ask an owner')

      const tested = await engine.testSource(owner, {
        ...replicatedDraft(settings, ['invoices']),
        replicationNames: first.names,
      })
      expect(tested).toMatchObject({ status: 'failed', failed: { stage: 'replication' } })
      expect(tested.notes).toContainEqual({
        kind: 'script',
        message: lack!.message,
        script: first.statements[0]!.statement,
      })

      await superuser.unsafe(first.statements[0]!.statement)
      expect((await readinessOf(engine, settings, ['invoices'], first.names)).lacks).toEqual([])
      const { result } = await engine.createSource(owner, approvedNow)
      expect(await syncToEnd(engine, result.id)).toMatchObject({ status: 'succeeded', records: 1 })
      await superuser.unsafe(`update invoices set note = 'paid'`)
      expect(await syncToEnd(engine, result.id)).toMatchObject({ status: 'succeeded', records: 1 })
      expect(await duckdbOf(engine).rows(`select id, note from "${result.id}".invoices order by id`)).toEqual(
        [{ id: 1, note: 'paid' }],
      )
    },
    LIVE_MS,
  )

  test(
    'a sync with nothing new ends quickly and still moves the slot forward, past what other tables wrote',
    async () => {
      const { superuser, settings } = await replicating('quiet')
      await superuser.unsafe(`create table noisy (id int)`)
      const engine = await engineFor()
      const { id, names } = await added(engine, settings, ['quiet'])
      await superuser.unsafe(`insert into noisy select generate_series(1, 1000)`)
      const written = await insertPosition(superuser)

      const startedMs = performance.now()
      expect(await syncToEnd(engine, id)).toMatchObject({ status: 'succeeded', records: 0 })
      expect(performance.now() - startedMs).toBeLessThan(QUIET_SYNC_MS)
      expect(lsn((await slotOf(superuser, names.slot))!.confirmed)).toBeGreaterThanOrEqual(written)
    },
    LIVE_MS,
  )

  test(
    'a row changed while the first sync reads its table ends in its latest state',
    async () => {
      const { superuser, settings } = await replicating('readings')
      await superuser.unsafe(
        `insert into readings select i, 'first' from generate_series(1, ${SNAPSHOT_ROWS}) i; analyze readings`,
      )
      const engine = await engineFor({ progressEveryMs: 0 })
      const changed = Promise.withResolvers<void>()
      whenRecordsArrive(engine, () => {
        superuser
          .unsafe(
            `update readings set note = 'changed' where id in (1, ${SNAPSHOT_ROWS}); delete from readings where id = 2`,
          )
          .then(() => changed.resolve(), changed.reject)
      })
      const { id, first } = await added(engine, settings, ['readings'])
      await changed.promise
      expect(first.status).toBe('succeeded')
      const rows = new Map((await landed(engine, id, 'readings')).map((row) => [row.id, row]))
      expect([1, 2, SNAPSHOT_ROWS].map((key) => [rows.get(key)?.note, rows.get(key)?._deleted])).toEqual([
        ['changed', false],
        ['first', true],
        ['changed', false],
      ])
    },
    LIVE_MS,
  )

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

describe('a server whose limit on what a slot may hold back is one megabyte', () => {
  const database = onceForAllTests(() => databaseOfItsOwn('19', 'one megabyte'))

  async function walStatusOf(superuser: SQL, slot: string) {
    const [found] = (await superuser.unsafe(
      `select wal_status as status from pg_replication_slots where slot_name = $1`,
      [slot],
    )) as { status: string }[]
    return found?.status ?? null
  }

  test(
    'invalidates a slot that holds back more, and the next sync makes a new one and reads every table again',
    async () => {
      const { superuser, settings } = await replicatingIn(await database(), 'tickets')
      await superuser.unsafe(
        `insert into tickets values (1, 'open'), (2, 'open'); create table filler (id int)`,
      )
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, names } = await replicatedPostgres(engine, settings, ['tickets'])
      await superuser.unsafe(`delete from tickets where id = 2; update tickets set note = 'closed'`)
      await until(
        async () => {
          await superuser.unsafe(`insert into filler select generate_series(1, 50000)`)
          await superuser.unsafe(`select pg_switch_wal()`)
          await superuser.unsafe(`checkpoint`)
          return walStatusOf(superuser, names.slot)
        },
        (status) => status === 'lost',
        60_000,
      )

      const repaired = await syncToEnd(engine, id)

      expect(repaired).toMatchObject({
        status: 'succeeded',
        warnings: [
          expect.stringMatching(
            new RegExp(`^The server invalidated the replication slot ${names.slot}.*max_slot_wal_keep_size`),
          ),
        ],
      })
      expect(await landed(engine, id, 'tickets')).toEqual([
        { id: 1, note: 'closed', _deleted: false },
        { id: 2, note: 'open', _deleted: true },
      ])
      expect(await walStatusOf(superuser, names.slot)).not.toBe('lost')
    },
    LIVE_MS,
  )
})

describe('a server that sets no limit on what a slot may hold back', () => {
  const database = onceForAllTests(async () => {
    const own = await databaseOfItsOwn('19', 'uncapped')
    await slotLimitSet(own.superuser, 'none')
    return own
  })

  async function slotLimitSet(superuser: SQL, limit: '1GB' | 'none') {
    await superuser.unsafe(
      limit === 'none'
        ? 'alter system reset max_slot_wal_keep_size'
        : `alter system set max_slot_wal_keep_size = '${limit}'`,
    )
    await superuser.unsafe('select pg_reload_conf()')
    const wanted = limit === 'none' ? '-1' : '1024'
    await until(
      async () => {
        const [row] = (await superuser.unsafe(
          `select setting from pg_settings where name = 'max_slot_wal_keep_size'`,
        )) as { setting: string }[]
        return row?.setting
      },
      (setting) => setting === wanted,
    )
  }

  async function slotLimitedUntilCleanup(superuser: SQL) {
    await slotLimitSet(superuser, '1GB')
    onCleanup(() => slotLimitSet(superuser, 'none'))
  }

  test(
    'a server that stops setting a limit between two syncs loses the slot: the sync drops it and says which setting to set again, and once it is set the next sync reads the tables again by snapshot',
    async () => {
      const { superuser, settings } = await replicatingIn(await databaseOfItsOwn('19', 'uncapped'), 'beacons')
      await superuser.unsafe(`insert into beacons values (1, 'lit'), (2, 'lit')`)
      await slotLimitedUntilCleanup(superuser)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, names, first } = await replicatedPostgres(engine, settings, ['beacons'])
      expect(first).toMatchObject({ status: 'succeeded', records: 2 })
      await superuser.unsafe(`delete from beacons where id = 2; update beacons set note = 'out'`)

      await slotLimitSet(superuser, 'none')
      const dropped = await syncToEnd(engine, id)

      expect(dropped).toMatchObject({
        status: 'failed',
        error: expect.stringMatching(
          new RegExp(
            `dropped the replication slot ${names.slot}.*disk.*max_slot_wal_keep_size is -1.*` +
              'Set max_slot_wal_keep_size or idle_replication_slot_timeout again.*reads the followed tables again by snapshot',
            's',
          ),
        ),
      })
      expect(await slotsOf(superuser, settings.database)).toEqual([])
      expect(await publicationsOf(superuser)).toContain(names.publication)
      const stillUncapped = await syncToEnd(engine, id)
      expect(stillUncapped).toMatchObject({
        status: 'failed',
        error: expect.stringMatching(/sets no limit.*makes no slot until one is set/),
      })

      await slotLimitSet(superuser, '1GB')
      const repaired = await syncToEnd(engine, id)

      expect(repaired).toMatchObject({ status: 'succeeded', warnings: [] })
      expect(await landed(engine, id, 'beacons')).toEqual([
        { id: 1, note: 'out', _deleted: false },
        { id: 2, note: 'lit', _deleted: true },
      ])
      expect(await slotsOf(superuser, settings.database)).toEqual([names.slot])
    },
    LIVE_MS,
  )

  test(
    'a held slot that the server can no longer let go of is named in the failure with the statement that drops it',
    async () => {
      const own = await databaseOfItsOwn('19', 'uncapped')
      const { superuser, settings } = await replicatingIn(own, 'buoys')
      await superuser.unsafe(`insert into buoys values (1, 'afloat')`)
      await slotLimitedUntilCleanup(superuser)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, names } = await replicatedPostgres(engine, settings, ['buoys'])
      await slotHeldElsewhere(own, names)

      await slotLimitSet(superuser, 'none')
      const refused = await syncToEnd(engine, id)

      expect(refused).toMatchObject({
        status: 'failed',
        error: expect.stringMatching(
          new RegExp(
            `couldn't drop the replication slot ${names.slot}.*select pg_drop_replication_slot\\('${names.slot}'\\)`,
            's',
          ),
        ),
      })
      expect(await slotsOf(superuser, settings.database)).toEqual([names.slot])
    },
    LIVE_MS,
  )

  test(
    'gets no slot, and is told which settings would set a limit',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`alter role "${settings.user}" replication`)
      await superuser.unsafe(`grant create on database "${settings.database}" to "${settings.user}"`)
      await superuser.unsafe(
        `create table capped (id int primary key); alter table capped owner to "${settings.user}"`,
      )
      const engine = await openTestEngine({ networkAccess: 'private' })
      const readiness = await readinessOf(engine, settings, ['capped'])
      expect(readiness.lacks.map((lack) => lack.message)).toEqual([
        expect.stringMatching(/max_slot_wal_keep_size or idle_replication_slot_timeout.*makes no slot/),
      ])
      const creating = engine.createSource(owner, {
        name: 'Uncapped',
        ...replicatedDraft(settings, ['capped']),
        approvedReplication: readiness.names,
      })
      await expect(creating).rejects.toThrow('max_slot_wal_keep_size')
      expect(await slotsOf(superuser, settings.database)).toEqual([])
    },
    LIVE_MS,
  )

  test(
    'a held slot that moved past the stored position is dropped, and the sync says so and which setting would set a limit',
    async () => {
      const { superuser, settings } = await replicatingIn(await database(), 'drifted')
      await superuser.unsafe(`insert into drifted values (1, 'a')`)
      await slotLimitedUntilCleanup(superuser)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, names, first } = await replicatedPostgres(engine, settings, ['drifted'])
      expect(first).toMatchObject({ status: 'succeeded' })

      await superuser.unsafe(`insert into drifted values (2, 'b')`)
      await superuser.unsafe(`select pg_switch_wal()`)
      await superuser.unsafe(`select pg_replication_slot_advance($1, pg_current_wal_flush_lsn())`, [
        names.slot,
      ])
      await slotLimitSet(superuser, 'none')
      const refused = await syncToEnd(engine, id)

      expect(refused).toMatchObject({
        status: 'failed',
        error: expect.stringMatching(
          new RegExp(
            `dropped the replication slot ${names.slot}, which it had lost.*max_slot_wal_keep_size.*makes no new slot`,
            's',
          ),
        ),
      })
      expect(await slotsOf(superuser, settings.database)).toEqual([])
    },
    LIVE_MS,
  )
})

describe('a server that switches to a new WAL file once it has been idle', () => {
  const database = onceForAllTests(() => databaseOfItsOwn('19', 'switching WAL files when idle'))

  test(
    'a sync that starts while the server is idle just past a switch applies what was committed and ends',
    async () => {
      const { superuser, settings } = await replicatingIn(await database(), 'lanterns')
      await superuser.unsafe(`insert into lanterns values (1, 'lit')`)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id } = await replicatedPostgres(engine, settings, ['lanterns'])
      await superuser.unsafe(`update lanterns set note = 'out'`)
      await idleJustPastAWalSwitch(superuser)

      const syncing = syncToEnd(engine, id)
      syncing.catch(() => {})
      const outcome = await Promise.race([
        syncing,
        // oxlint-disable-next-line etlo/no-sleep-in-tests -- the stall this catches never ends on its own, so the sync gets a time limit of its own
        Bun.sleep(IDLE_SYNC_MS).then(() => ({ status: `still running after ${IDLE_SYNC_MS} ms` })),
      ])

      expect(outcome).toMatchObject({ status: 'succeeded', records: 1 })
      expect(await landed(engine, id, 'lanterns')).toEqual([{ id: 1, note: 'out', _deleted: false }])
    },
    IDLE_TEST_MS,
  )
})
