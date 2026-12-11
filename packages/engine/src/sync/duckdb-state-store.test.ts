import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { normalizeStream, type StreamLayout, type StreamSchema, type TableLayout } from '@etlo/connector-sdk'
import { DuckDB } from '../db/duckdb.ts'
import { qualified } from '../db/sql.ts'
import { STAGE_SCHEMA } from '../shared/warehouse-names.ts'
import type { OpenOptions } from './destination.ts'
import {
  builtInMode,
  clearState,
  DuckDBStateStore,
  finishStreamBookkeeping,
  keyChangeOf,
  keyColumnsChange,
  keyTypesChanged,
  liveColumnTypes,
  liveTypesOf,
  recordedKey,
  recordKey,
  recordMode,
  recordSnapshot,
  savedState,
  saveSourceState,
  saveState,
  scheduledSnapshotOf,
  typeChangeOf,
} from './duckdb-state-store.ts'
import { seenName, type LandedTable, type LandedTables } from './landed-table.ts'

let db: DuckDB
let seq = 0
const DAY_MS = 24 * 60 * 60 * 1000
const T0 = new Date('2026-04-01T00:00:00Z')

const nextNs = (prefix: string) => `${prefix}_${++seq}`

function streamSchemaOf(
  name: string,
  primaryKey: string[] = ['id'],
  extra: Partial<StreamSchema> = {},
): StreamSchema {
  return {
    name,
    primaryKey,
    columns: { id: 'BIGINT', title: 'VARCHAR' },
    syncMode: 'incremental',
    ...extra,
  }
}

function layoutOf(name: string, primaryKey: string[] = ['id'], children = false): StreamLayout {
  const schema = streamSchemaOf(
    name,
    primaryKey,
    children
      ? {
          columns: { id: 'BIGINT', title: 'VARCHAR', items: 'JSON' },
          jsonSchema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              title: { type: 'string' },
              items: {
                type: 'array',
                items: { type: 'object', properties: { sku: { type: 'string' } } },
              },
            },
          },
        }
      : {},
  )
  return normalizeStream(schema)
}

function openOptions(namespace: string, overrides: Partial<OpenOptions> = {}): OpenOptions {
  return {
    namespace,
    mode: 'merge',
    deletes: 'mark',
    fullRead: false,
    onShapeChange: 'keep-the-table',
    scheduledSnapshots: { everyDays: 7, readBy: 'the connector' },
    ...overrides,
  }
}

beforeAll(async () => {
  db = await DuckDB.open(':memory:')
})

afterAll(async () => {
  await db.close()
})

describe('DuckDBStateStore and sync state bookkeeping', () => {
  test('reads live column types for single-table and parent-child stream layouts', async () => {
    const ns = nextNs('types')
    const single = layoutOf('orders')
    const withChild = layoutOf('invoices', ['id'], true)
    const childName = withChild.children[0]?.name ?? 'invoices_items'

    await db.write(async (conn) => {
      await conn.run(`create schema ${ns}`)
      await conn.run(`create table ${qualified(ns, 'orders')} (id bigint, title varchar)`)
      await conn.run(`create table ${qualified(ns, 'invoices')} (id bigint, title varchar)`)
      await conn.run(`create table ${qualified(ns, childName)} (sku varchar)`)

      const singleMap = await liveColumnTypes(conn, ns, 'orders')
      expect(singleMap.get('id')).toBe('BIGINT')
      expect(singleMap.get('title')).toBe('VARCHAR')

      const singleLive = await liveTypesOf(conn, { layout: single, namespace: ns })
      expect(singleLive.get('orders')?.get('id')).toBe('BIGINT')

      const multiLive = await liveTypesOf(conn, { layout: withChild, namespace: ns })
      expect(multiLive.get('invoices')?.get('title')).toBe('VARCHAR')
      expect(multiLive.get(childName)?.get('sku')).toBe('VARCHAR')
    })
  })

  test('persists, reads, clears, and forgets stream state, source state, resync flags, and seen tables', async () => {
    const ns = nextNs('store')
    const clock = () => T0
    const store = new DuckDBStateStore(db, clock)

    expect(await store.get(ns, 'orders')).toBeUndefined()
    expect(await store.sourceState(ns)).toBeUndefined()

    await store.put(ns, 'orders', { cursor: 42 })
    expect(await store.get(ns, 'orders')).toEqual({ cursor: 42 })

    await db.write(async (conn) => {
      expect(await savedState(conn, ns, 'orders')).toEqual({ state: { cursor: 42 } })
      await saveSourceState(conn, ns, { lsn: '0/10' }, T0)
      await conn.run(`create table ${qualified(STAGE_SCHEMA, seenName(ns, 'orders'))} (k varchar)`)
      await conn.run(`insert into ${qualified(STAGE_SCHEMA, seenName(ns, 'orders'))} values ('1')`)
    })
    expect(await store.sourceState(ns)).toEqual({ lsn: '0/10' })

    await store.resync(ns, ['orders'])
    expect(await store.get(ns, 'orders')).toBeUndefined()

    await store.put(ns, 'orders', { cursor: 99 })
    await store.clear(ns, 'orders')
    expect(await store.get(ns, 'orders')).toBeUndefined()

    await store.put(ns, 'orders', { cursor: 100 })
    await db.write(async (conn) => {
      await conn.run(`create table ${qualified(STAGE_SCHEMA, seenName(ns, 'orders'))} (k varchar)`)
    })
    await store.forget(ns)
    expect(await store.get(ns, 'orders')).toBeUndefined()
    expect(await store.sourceState(ns)).toBeUndefined()
    const remainingSeen = await db.rows<{ table_name: string }>(
      `select table_name from duckdb_tables() where schema_name = $schema and table_name = $table`,
      { schema: STAGE_SCHEMA, table: seenName(ns, 'orders') },
    )
    expect(remainingSeen).toEqual([])
  })

  test('keeps and merges landed source names only while the upstream source stream matches', async () => {
    const ns = nextNs('names')
    const store = new DuckDBStateStore(db)
    await db.write(async (conn) => {
      await conn.run(`create schema ${ns}`)
      await conn.run(`create table ${qualified(ns, 'users')} (id bigint, email varchar)`)
    })

    await store.keepNames(ns, [streamSchemaOf('unnamed')])
    expect(await store.landedNames(ns)).toEqual([])

    await store.keepNames(ns, [
      streamSchemaOf('users', ['id'], {
        sourceNames: { stream: 'public.users', columnSources: { id: 'user_id', dropped: 'old_col' } },
      }),
    ])
    await store.keepNames(ns, [
      streamSchemaOf('users', ['id'], {
        sourceNames: { stream: 'public.users', columnSources: { email: 'email_addr' } },
      }),
    ])
    expect(await store.landedNames(ns)).toEqual([
      {
        name: 'users',
        source: 'public.users',
        columns: [
          { name: 'id', source: 'user_id' },
          { name: 'email', source: 'email_addr' },
        ],
      },
    ])

    await store.keepNames(ns, [
      streamSchemaOf('users', ['id'], {
        sourceNames: { stream: 'crm.contacts', columnSources: { email: 'contact_email' } },
      }),
    ])
    expect(await store.landedNames(ns)).toEqual([
      {
        name: 'users',
        source: 'crm.contacts',
        columns: [{ name: 'email', source: 'contact_email' }],
      },
    ])
  })

  test('tracks mode, key, and type changes for own and child tables', async () => {
    const ns = nextNs('shape')
    const tableA: TableLayout = {
      name: 'orders',
      primaryKey: ['id'],
      columns: { id: 'BIGINT', title: 'VARCHAR' },
    }
    const tableB: TableLayout = {
      name: 'orders',
      primaryKey: ['id', 'tenant'],
      columns: { id: 'BIGINT', title: 'VARCHAR' },
    }

    await db.write(async (conn) => {
      expect(await builtInMode(conn, ns, 'orders', 'merge')).toBeUndefined()
      expect(await builtInMode(conn, ns, 'orders', 'merge')).toBeUndefined()
      expect(await builtInMode(conn, ns, 'orders', 'append')).toBe('merge')
      await recordMode(conn, ns, 'orders', 'append')
      expect(await builtInMode(conn, ns, 'orders', 'append')).toBeUndefined()

      expect(await recordedKey(conn, ns, 'orders')).toBeNull()
      expect(await keyChangeOf(conn, ns, tableA)).toBeNull()
      expect(await recordedKey(conn, ns, 'orders')).toEqual(['id'])
      expect(await keyChangeOf(conn, ns, tableA)).toBeNull()
      expect(await keyChangeOf(conn, ns, tableB)).toEqual({ kind: 'key', from: ['id'], to: ['id', 'tenant'] })
      await recordKey(conn, ns, tableB)
      expect(await keyChangeOf(conn, ns, tableB)).toBeNull()
    })

    expect(keyColumnsChange(['id'], tableA)).toBeNull()
    expect(keyColumnsChange(['id'], tableB)).toEqual({ kind: 'key', from: ['id'], to: ['id', 'tenant'] })

    const fakeTable = {
      keyColumns: ['id', 'missing'],
      liveType: (col: string) => (col === 'id' ? 'BIGINT' : 'VARCHAR'),
    } as unknown as LandedTable
    expect(keyTypesChanged(fakeTable, new Map([['id', 'VARCHAR']]), (col) => `t.${col}`)).toEqual([
      { column: 't.id', from: 'VARCHAR', to: 'BIGINT' },
      { column: 't.missing', from: 'no column', to: 'VARCHAR' },
    ])
    expect(
      keyTypesChanged(
        fakeTable,
        new Map([
          ['id', 'BIGINT'],
          ['missing', 'VARCHAR'],
        ]),
        (col) => col,
      ),
    ).toEqual([])

    const emptyTypes = { own: { layout: { name: 'orders' } }, keptTypes: [] } as unknown as LandedTables
    expect(typeChangeOf(emptyTypes)).toBeNull()

    const changedTypes = {
      own: { layout: { name: 'orders' } },
      keptTypes: [
        { table: 'orders', column: 'amount', held: 'VARCHAR', declared: 'DOUBLE' },
        { table: 'orders_items', column: 'qty', held: 'VARCHAR', declared: 'BIGINT' },
      ],
    } as unknown as LandedTables
    expect(typeChangeOf(changedTypes)).toEqual({
      kind: 'types',
      changed: [
        { column: 'amount', from: 'VARCHAR', to: 'DOUBLE' },
        { column: 'orders_items.qty', from: 'VARCHAR', to: 'BIGINT' },
      ],
    })
  })

  test('computes scheduled snapshot due status across full reads, unkeyed/non-marking modes, resyncs, resumed chunks, and snapshot ages', async () => {
    const ns = nextNs('snap')
    const keyed = layoutOf('orders', ['id'])
    const unkeyed = layoutOf('events', [])
    const store = new DuckDBStateStore(db, () => T0)

    await db.write(async (conn) => {
      expect(await scheduledSnapshotOf(conn, keyed, openOptions(ns, { fullRead: true }), T0)).toBe('not due')

      expect(await scheduledSnapshotOf(conn, unkeyed, openOptions(ns), T0)).toBe('not due')
      expect(await scheduledSnapshotOf(conn, keyed, openOptions(ns, { mode: 'append' }), T0)).toBe('not due')
      expect(await scheduledSnapshotOf(conn, keyed, openOptions(ns, { mode: 'overwrite' }), T0)).toBe(
        'not due',
      )

      expect(
        await scheduledSnapshotOf(
          conn,
          keyed,
          openOptions(ns, { scheduledSnapshots: { everyDays: 'never', readBy: 'the connector' } }),
          T0,
        ),
      ).toBe('not due')
      expect(await scheduledSnapshotOf(conn, keyed, openOptions(ns), T0)).toBe('first read')

      await saveState(conn, ns, 'orders', { cursor: 1 }, T0)
      const firstDue = await scheduledSnapshotOf(conn, keyed, openOptions(ns), T0)
      expect(typeof firstDue).toBe('object')

      await recordSnapshot(conn, ns, 'orders', T0)
      expect(
        await scheduledSnapshotOf(conn, keyed, openOptions(ns), new Date(T0.getTime() + 3 * DAY_MS)),
      ).toBe('not due')
      const agedDue = await scheduledSnapshotOf(
        conn,
        keyed,
        openOptions(ns),
        new Date(T0.getTime() + 8 * DAY_MS),
      )
      expect(typeof agedDue).toBe('object')

      await conn.run(`create table ${qualified(STAGE_SCHEMA, seenName(ns, 'orders'))} (k varchar)`)
      const emptyChunksDue = await scheduledSnapshotOf(
        conn,
        keyed,
        openOptions(ns),
        new Date(T0.getTime() + 8 * DAY_MS),
      )
      expect(typeof emptyChunksDue).toBe('object')

      await conn.run(`insert into ${qualified(STAGE_SCHEMA, seenName(ns, 'orders'))} values ('k1')`)
      expect(
        await scheduledSnapshotOf(conn, keyed, openOptions(ns), new Date(T0.getTime() + 8 * DAY_MS)),
      ).toBe('not due')
      const appReadDue = await scheduledSnapshotOf(
        conn,
        keyed,
        openOptions(ns, { scheduledSnapshots: { everyDays: 7, readBy: 'the runtime' } }),
        new Date(T0.getTime() + 8 * DAY_MS),
      )
      expect(typeof appReadDue).toBe('object')
    })

    await store.resync(ns, ['events', 'orders'])
    await db.write(async (conn) => {
      const unkeyedResync = await scheduledSnapshotOf(conn, unkeyed, openOptions(ns), T0)
      expect(typeof unkeyedResync).toBe('object')
      expect(await scheduledSnapshotOf(conn, unkeyed, openOptions(ns, { mode: 'overwrite' }), T0)).toBe(
        'not due',
      )
      expect(
        await scheduledSnapshotOf(
          conn,
          unkeyed,
          openOptions(ns, { scheduledSnapshots: { everyDays: 7, readBy: 'the runtime' } }),
          T0,
        ),
      ).toBe('not due')

      const keyedResync = await scheduledSnapshotOf(conn, keyed, openOptions(ns), T0)
      expect(typeof keyedResync).toBe('object')

      await conn.run(`create table ${qualified(STAGE_SCHEMA, seenName(ns, 'orders'))} (k varchar)`)
      await conn.run(`insert into ${qualified(STAGE_SCHEMA, seenName(ns, 'orders'))} values ('k1')`)
      expect(await scheduledSnapshotOf(conn, keyed, openOptions(ns), T0)).toBe('not due')
    })
  })

  test('finishes stream bookkeeping by dropping views, clearing cursors, recording snapshots, or clearing resyncs', async () => {
    const ns = nextNs('book')
    const store = new DuckDBStateStore(db, () => T0)
    await store.put(ns, 'orders', { cursor: 7 })
    await store.resync(ns, ['events'])

    await db.write(async (conn) => {
      await conn.run(`create schema ${ns}`)
      await conn.run(`create view ${qualified(ns, 'legacy_view')} as select 1 as id`)

      await finishStreamBookkeeping(conn, {
        namespace: ns,
        stream: 'orders',
        dropView: 'legacy_view',
        clearCursor: true,
        snapshotCompleted: true,
        clearResync: false,
        now: T0,
      })

      const views = await conn.runAndReadAll(
        `select view_name from duckdb_views() where schema_name = $schema and view_name = 'legacy_view'`,
        { schema: ns },
      )
      expect(views.getRowObjectsJson()).toEqual([])
      expect(await savedState(conn, ns, 'orders')).toBeNull()
      await saveState(conn, ns, 'orders', { cursor: 8 }, T0)
      expect(
        await scheduledSnapshotOf(
          conn,
          layoutOf('orders', ['id']),
          openOptions(ns),
          new Date(T0.getTime() + 2 * DAY_MS),
        ),
      ).toBe('not due')

      await finishStreamBookkeeping(conn, {
        namespace: ns,
        stream: 'orders',
        clearCursor: false,
        snapshotCompleted: false,
        clearResync: false,
        now: T0,
      })
      expect(await savedState(conn, ns, 'orders')).toEqual({ state: { cursor: 8 } })

      await finishStreamBookkeeping(conn, {
        namespace: ns,
        stream: 'events',
        clearCursor: false,
        snapshotCompleted: false,
        clearResync: false,
        now: T0,
      })
      expect(typeof (await scheduledSnapshotOf(conn, layoutOf('events', []), openOptions(ns), T0))).toBe(
        'object',
      )

      await finishStreamBookkeeping(conn, {
        namespace: ns,
        stream: 'events',
        clearCursor: false,
        snapshotCompleted: false,
        clearResync: true,
        now: T0,
      })
      expect(await scheduledSnapshotOf(conn, layoutOf('events', []), openOptions(ns), T0)).toBe('not due')

      await saveState(conn, ns, 'fresh', { cursor: 1 }, T0)
      await finishStreamBookkeeping(conn, {
        namespace: ns,
        stream: 'fresh',
        clearCursor: false,
        snapshotCompleted: false,
        clearResync: false,
        now: T0,
      })
      expect(
        typeof (await scheduledSnapshotOf(
          conn,
          layoutOf('fresh', ['id']),
          openOptions(ns),
          new Date(T0.getTime() + 2 * DAY_MS),
        )),
      ).toBe('object')

      await clearState(conn, ns, 'orders')
    })
  })
})
