import { describe, expect, test } from 'bun:test'
import { lacksOf, slotsCapped, statementsFor, type ServerFacts } from './readiness.ts'

const names = { slot: 'etlo_k2a9', publication: 'etlo_k2a9' }

const tables = [
  { schema: 'public', table: 'orders' },
  { schema: 'Sales', table: 'line items' },
]

const ready: ServerFacts = {
  user: 'reader',
  version: 190000,
  walLevel: 'logical',
  mayReplicate: true,
  replicationRefused: null,
  inRecovery: false,
  mayTakeTransactionId: true,
  slots: { taken: 3, most: 10, ours: 'missing' },
  senders: { taken: 1, most: 10 },
  slotKeepMegabytes: 1024,
  idleSlotTimeoutSeconds: 0,
  makesPublication: true,
  publication: 'missing',
}

const messages = (facts: Partial<ServerFacts>) =>
  lacksOf({ ...ready, ...facts }, names, tables, 'first').map((lack) => lack.message)

describe('what a server lacks for logical replication', () => {
  test('a server that is ready lacks nothing, even before its publication is made, when the role owns the tables', () => {
    expect(lacksOf(ready, names, tables, 'first')).toEqual([])
  })

  test('each lack has its own message, naming what to change', () => {
    expect(messages({ walLevel: 'replica' })).toEqual([expect.stringContaining('wal_level = logical')])
    expect(messages({ mayReplicate: false })).toEqual([
      expect.stringContaining('alter role reader replication'),
    ])
    expect(messages({ replicationRefused: 'unsupported startup parameter: replication' })).toEqual([
      expect.stringMatching(/pooler.*direct address/),
    ])
    expect(messages({ slots: { taken: 10, most: 10, ours: 'missing' } })).toEqual([
      expect.stringContaining('max_replication_slots'),
    ])
    expect(messages({ senders: { taken: 10, most: 10 } })).toEqual([
      expect.stringContaining('max_wal_senders'),
    ])
  })

  test('a standby is refused before any slot is made, saying to point the source at the primary or read by query', () => {
    expect(messages({ inRecovery: true })).toEqual([
      expect.stringMatching(/standby.*point the source at the primary.*turn logical replication off/),
    ])
    expect(lacksOf({ ...ready, inRecovery: true }, names, tables, 'held')).toHaveLength(1)
  })

  test('a role that may not run txid_current() is told to be granted it, since a sync notes its position with it', () => {
    expect(messages({ mayTakeTransactionId: false })).toEqual([
      expect.stringContaining('grant execute on function txid_current() to reader'),
    ])
  })

  test('a slot of its own counts as free, though every slot is taken', () => {
    expect(messages({ slots: { taken: 10, most: 10, ours: 'exists' } })).toEqual([])
  })

  test('a server that no longer sets a limit gets no new slot for a lost one, and is told which setting changed', () => {
    const unlimited = { ...ready, slotKeepMegabytes: -1, idleSlotTimeoutSeconds: 0 }
    expect(lacksOf(unlimited, names, tables, 'again').map((lack) => lack.message)).toEqual([
      expect.stringMatching(
        /no longer sets a limit.*max_slot_wal_keep_size is -1 and idle_replication_slot_timeout is 0.*makes no new slot/,
      ),
    ])
    expect(
      lacksOf({ ...unlimited, version: 160004, idleSlotTimeoutSeconds: null }, names, tables, 'again'),
    ).toEqual([{ kind: 'server', message: expect.stringMatching(/\(max_slot_wal_keep_size is -1\), so/) }])
  })

  test('a slot that is still held is not kept on a server that no longer sets a limit: the lack names the setting and says the tables are read again', () => {
    const unlimited = {
      ...ready,
      slotKeepMegabytes: -1,
      slots: { taken: 3, most: 10, ours: 'exists' as const },
    }
    expect(lacksOf(unlimited, names, tables, 'held')).toEqual([
      {
        kind: 'server',
        message: expect.stringMatching(
          /no longer sets a limit.*\(max_slot_wal_keep_size is -1 and idle_replication_slot_timeout is 0\).*keeps no slot.*Set max_slot_wal_keep_size or idle_replication_slot_timeout again.*reads the followed tables again by snapshot/,
        ),
      },
    ])
    expect(slotsCapped(unlimited)).toBe(false)
    expect(slotsCapped(ready)).toBe(true)
    expect(lacksOf({ ...ready, slots: unlimited.slots }, names, tables, 'held')).toEqual([])
  })

  test('with no limit on what a slot may hold back, it names the settings that would set one', () => {
    expect(messages({ slotKeepMegabytes: -1 })).toEqual([
      expect.stringMatching(/max_slot_wal_keep_size or idle_replication_slot_timeout.*makes no slot/),
    ])
    expect(messages({ slotKeepMegabytes: -1, idleSlotTimeoutSeconds: 3600 })).toEqual([])
    expect(messages({ version: 140010, slotKeepMegabytes: -1, idleSlotTimeoutSeconds: null })).toEqual([
      expect.not.stringContaining('idle_replication_slot_timeout'),
    ])
  })

  test("a role that doesn't own the tables is shown the statement an owner runs, until the publication holds them through the root", () => {
    const owner = (publication: ServerFacts['publication']) =>
      lacksOf({ ...ready, makesPublication: false, publication }, names, tables, 'first')
    const [missing] = owner('missing')
    expect(missing).toEqual({
      kind: 'owner-runs',
      message: expect.stringContaining('owner'),
      statement:
        'create publication "etlo_k2a9" for table "public"."orders", "Sales"."line items" with (publish_via_partition_root = true)',
    })
    expect(owner({ tables: ['public.orders'], viaRoot: true })).toEqual([
      expect.objectContaining({ kind: 'owner-runs', message: expect.stringContaining('Sales.line items') }),
    ])
    expect(owner({ tables: ['public.orders', 'Sales.line items'], viaRoot: false })).toEqual([
      expect.objectContaining({
        kind: 'owner-runs',
        statement: expect.stringContaining('alter publication'),
      }),
    ])
    expect(owner({ tables: ['public.orders', 'Sales.line items'], viaRoot: true })).toEqual([])
  })

  test("an owner's publication that holds a table Etlo doesn't follow is shown the statement that takes it out", () => {
    const lacks = lacksOf(
      {
        ...ready,
        makesPublication: false,
        publication: { tables: ['public.orders', 'Sales.line items', 'public.ledgers'], viaRoot: true },
      },
      names,
      tables,
      'held',
    )
    expect(lacks).toEqual([
      {
        kind: 'owner-runs',
        message: expect.stringContaining("holds public.ledgers, which Etlo doesn't follow"),
        statement: 'alter publication "etlo_k2a9" set table "public"."orders", "Sales"."line items"',
      },
    ])
  })
})

describe('the statements to approve', () => {
  test('before any table is picked, the server is checked and no statement is shown', () => {
    expect(lacksOf({ ...ready, makesPublication: false }, names, [], 'first')).toEqual([])
    expect(statementsFor(names, [], ready)).toEqual([])
  })

  test('make, change and drop the publication and the slot, each said in words', () => {
    const statements = statementsFor(names, tables, { makesPublication: true })
    expect(statements.map(({ statement, runBy }) => [statement, runBy])).toEqual([
      [
        'create publication "etlo_k2a9" for table "public"."orders", "Sales"."line items" with (publish_via_partition_root = true)',
        'etlo',
      ],
      ['alter publication "etlo_k2a9" set table "public"."orders", "Sales"."line items"', 'etlo'],
      ['drop publication "etlo_k2a9"', 'etlo'],
      ['CREATE_REPLICATION_SLOT "etlo_k2a9" LOGICAL pgoutput NOEXPORT_SNAPSHOT', 'etlo'],
      ["select pg_drop_replication_slot('etlo_k2a9')", 'etlo'],
    ])
    expect(statements.every(({ does }) => does.length > 0)).toBe(true)
  })

  test("the publication's are an owner's to run when the role doesn't own the tables", () => {
    const runBy = statementsFor(names, tables, { makesPublication: false }).map(
      (statement) => statement.runBy,
    )
    expect(runBy).toEqual(['owner', 'owner', 'owner', 'etlo', 'etlo'])
  })
})
