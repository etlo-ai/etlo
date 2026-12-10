import { afterEach, describe, expect, test } from 'bun:test'
import { Database as Sqlite } from 'bun:sqlite'
import { join } from 'node:path'
import {
  cleanup,
  duckdbOf,
  metaOf,
  onCleanup,
  openTestEngine,
  temporaryFolder,
  workspaceOf,
} from '../../testing/harness.ts'
import { Revisions } from '../revisions.ts'
import { MetaDatabase } from './index.ts'
import { forgetSchemaMisfits, forgetTableMisfits, recordMisfits } from './misfit-counts.ts'

afterEach(cleanup)

async function metaPath() {
  const dir = await temporaryFolder('etlo-meta-misfits-')
  return join(dir, 'meta.sqlite')
}

async function openMeta() {
  const path = await metaPath()
  const meta = MetaDatabase.open(path)
  onCleanup(() => meta.close())
  return { meta, path }
}

const amount = (misfitRows: number) => ({ column: 'amount', misfitRows })

const misfit = (column: string) => `{"column":"${column}","value":"x","error":"BIGINT: not a number"}`

function forgetCounting(path: string) {
  const raw = new Sqlite(path)
  try {
    raw.exec('delete from misfit_counted_tables')
  } finally {
    raw.close()
  }
}

async function shopEngine(
  options: { catchUp?: 'manual'; inMemory?: boolean; allowInconsistentState?: boolean } = {},
) {
  const engine = await openTestEngine(options)
  const db = duckdbOf(engine)
  await db.write(async (conn) => {
    await conn.run('create schema shop')
    await conn.run(`
      create table shop.orders (id bigint, amount bigint, closed_at date, _sync_errors json, _deleted boolean);
      insert into shop.orders values
        (1, null, null, '[${misfit('amount')},${misfit('closed_at')}]', false),
        (2, null, '2026-01-01', '[${misfit('amount')},${misfit('amount')}]', null),
        (3, null, '2026-01-01', '[${misfit('amount')}]', true),
        (4, 100, '2026-01-02', null, false),
        (5, 200, '2026-01-03', '[]', false);
    `)
    await conn.run(`
      create table shop.history (id bigint, amount bigint, _sync_errors json, _deleted boolean, _active boolean);
      insert into shop.history values
        (1, null, '[${misfit('amount')}]', false, false),
        (1, 50, null, false, true),
        (2, null, '[${misfit('amount')}]', false, true),
        (3, null, '[${misfit('amount')}]', true, true);
      create view shop.history__current as
        select * exclude (_active) from shop.history where _active;
    `)
    await conn.run(`
      create table shop.order_item (order_id bigint, qty bigint, _sync_errors json);
      insert into shop.order_item values (1, null, '[${misfit('qty')}]'), (1, 3, null);
      create table shop.plain (id bigint, amount bigint);
      insert into shop.plain values (1, 10);
    `)
  })
  const meta = metaOf(engine)
  return { engine, db, meta, path: workspaceOf(engine).metadataPath, revisions: new Revisions(db, meta) }
}

describe('misfit counts in MetaDatabase', () => {
  test('internal misfit mutators refuse to run outside a transaction', async () => {
    const { path } = await openMeta()
    const raw = new Sqlite(path)
    onCleanup(() => raw.close())
    expect(() => recordMisfits(raw, 'shop.orders', [amount(1)])).toThrow('outside a transaction')
    expect(() => forgetTableMisfits(raw, 'shop.orders')).toThrow('outside a transaction')
    expect(() => forgetSchemaMisfits(raw, 'shop')).toThrow('outside a transaction')
  })

  test('recording a table replaces its counts, keeps only non-zero ones, and forgetting it clears them', async () => {
    const { meta } = await openMeta()
    meta.tables.recordTable('shop.orders', '3:a', 3, [amount(2), { column: 'closed_at', misfitRows: 1 }])
    meta.tables.recordTable('shop.customers', '1:b', 1, [{ column: 'age', misfitRows: 4 }])

    expect(
      meta.misfitCounts.of([
        { table: 'shop.orders', column: 'amount' },
        { table: 'shop.orders', column: 'amount' },
        { table: 'shop.orders', column: 'missing' },
        { table: 'shop.customers', column: 'age' },
      ]),
    ).toEqual([
      { table: 'shop.orders', column: 'amount', misfitRows: 2 },
      { table: 'shop.customers', column: 'age', misfitRows: 4 },
    ])
    expect(meta.misfitCounts.of([])).toEqual([])

    meta.tables.recordTable('shop.orders', '3:c', 3, [amount(1), { column: 'closed_at', misfitRows: 0 }])
    const orders = [
      { table: 'shop.orders', column: 'amount' },
      { table: 'shop.orders', column: 'closed_at' },
    ]
    expect(meta.misfitCounts.of(orders)).toEqual([{ table: 'shop.orders', column: 'amount', misfitRows: 1 }])

    meta.tables.recordTable('shop.orders', '3:d', 3, [])
    expect(meta.misfitCounts.of(orders)).toEqual([])

    meta.tables.forgetTable('shop.customers')
    expect(meta.misfitCounts.of([{ table: 'shop.customers', column: 'age' }])).toEqual([])
  })

  test('recording an unchanged fingerprint still stores the counts without advancing the revision', async () => {
    const { meta } = await openMeta()
    expect(meta.tables.recordTable('shop.orders', '2:a', 2, [])).toBe(true)
    expect(meta.tables.recordTable('shop.orders', '2:a', 2, [amount(2)])).toBe(false)
    expect(meta.misfitCounts.of([{ table: 'shop.orders', column: 'amount' }])).toEqual([
      { table: 'shop.orders', column: 'amount', misfitRows: 2 },
    ])
    expect(meta.tables.tables().find((table) => table.name === 'shop.orders')?.revision).toBe(1)
  })

  test("deleting a source's runtime clears its counts, not those of a source whose id it prefixes", async () => {
    const { meta } = await openMeta()
    meta.tables.recordTable('shop.orders', '1:a', 1, [amount(2)])
    meta.tables.recordTable('shop_eu.orders', '1:b', 1, [amount(3)])

    meta.sourceRuntime.delete('shop')

    expect(
      meta.misfitCounts.of([
        { table: 'shop.orders', column: 'amount' },
        { table: 'shop_eu.orders', column: 'amount' },
      ]),
    ).toEqual([{ table: 'shop_eu.orders', column: 'amount', misfitRows: 3 }])
    expect(meta.misfitCounts.tablesIn('shop')).toEqual([])
    expect(meta.misfitCounts.tablesIn('shop_eu')).toEqual(['shop_eu.orders'])
  })

  test('forgetCounts clears counts while leaving the table revision intact', async () => {
    const { meta } = await openMeta()
    meta.tables.recordTable('shop.orders', '1:a', 1, [amount(2)])
    meta.misfitCounts.forgetCounts('shop.orders')
    expect(meta.misfitCounts.of([{ table: 'shop.orders', column: 'amount' }])).toEqual([])
    expect(meta.tables.tableFingerprint('shop.orders')).toBe('1:a')
  })

  test('a pre-migration database without misfit_counted_tables marks existing revisions uncounted, and a later count does not undo a newer one', async () => {
    const path = await metaPath()
    const old = new Sqlite(path, { create: true })
    old.exec(`create table table_revisions (
      name text primary key, revision integer not null, fingerprint text not null,
      row_count integer not null, changed_at text not null)`)
    old.exec(`insert into table_revisions values ('shop.orders', 4, '1:a', 1, '2026-01-01'),
      ('shop.customers', 2, '1:b', 1, '2026-01-01')`)
    old.close()

    const meta = MetaDatabase.open(path)
    onCleanup(() => meta.close())
    expect(meta.misfitCounts.uncounted()).toEqual(['shop.customers', 'shop.orders'])

    meta.tables.recordTable('shop.orders', '1:c', 1, [])
    meta.misfitCounts.recordUncounted('shop.orders', [amount(5)])
    meta.misfitCounts.recordUncounted('shop.customers', [{ column: 'age', misfitRows: 1 }])

    expect(meta.misfitCounts.uncounted()).toEqual([])
    expect(
      meta.misfitCounts.of([
        { table: 'shop.orders', column: 'amount' },
        { table: 'shop.customers', column: 'age' },
      ]),
    ).toEqual([{ table: 'shop.customers', column: 'age', misfitRows: 1 }])
  })

  test('simulating a pre-migration misfit_counted_tables upgrade through a direct SQLite handle re-surfaces uncounted tables', async () => {
    const path = await metaPath()
    const first = MetaDatabase.open(path)
    first.tables.recordTable('shop.orders', 'old', 5, [])
    first.tables.recordTable('shop.order_item', 'old', 2, [])
    first.close()

    const raw = new Sqlite(path)
    raw.exec('delete from misfit_counted_tables')
    raw.close()

    const reopened = MetaDatabase.open(path)
    onCleanup(() => reopened.close())
    expect(reopened.misfitCounts.uncounted()).toEqual(['shop.order_item', 'shop.orders'])
    reopened.misfitCounts.recordUncounted('shop.orders', [amount(2)])
    reopened.misfitCounts.recordUncounted('shop.order_item', [{ column: 'qty', misfitRows: 1 }])
    expect(reopened.misfitCounts.uncounted()).toEqual([])
    expect(
      reopened.misfitCounts.of([
        { table: 'shop.orders', column: 'amount' },
        { table: 'shop.order_item', column: 'qty' },
      ]),
    ).toEqual([
      { table: 'shop.orders', column: 'amount', misfitRows: 2 },
      { table: 'shop.order_item', column: 'qty', misfitRows: 1 },
    ])
  })
})

describe('counting the misfits of live rows in the warehouse', () => {
  test('counts each row once per column, leaving out deleted rows and inactive versions', async () => {
    const { db } = await shopEngine()

    expect(await db.misfitsOfLiveRows('shop', 'orders')).toEqual([
      amount(2),
      { column: 'closed_at', misfitRows: 1 },
    ])
    expect(await db.misfitsOfLiveRows('shop', 'history')).toEqual([amount(1)])
    expect(await db.misfitsOfLiveRows('shop', 'history__current')).toEqual([amount(1)])
    expect(await db.misfitsOfLiveRows('shop', 'order_item')).toEqual([{ column: 'qty', misfitRows: 1 }])
    expect(await db.misfitsOfLiveRows('shop', 'plain')).toEqual([])
    expect(await db.misfitsOfLiveRows('shop', 'missing')).toEqual([])
  })
})

describe('revisions keep misfit counts', () => {
  test("a check records a synced table's counts, and a model reading it records none", async () => {
    const { db, meta, revisions } = await shopEngine()
    await db.stageModel('orders_copy', 'select * from shop.orders')
    await db.publishStagedModel('orders_copy')

    await revisions.check('shop', 'orders')
    await revisions.check('models', 'orders_copy')

    expect(
      meta.misfitCounts.of([
        { table: 'shop.orders', column: 'amount' },
        { table: 'models.orders_copy', column: 'amount' },
      ]),
    ).toEqual([{ table: 'shop.orders', column: 'amount', misfitRows: 2 }])
  })

  test('tables recorded before counts existed are counted once, and stopping leaves the rest for later', async () => {
    const { meta, path, revisions } = await shopEngine({ inMemory: false, allowInconsistentState: true })
    meta.tables.recordTable('shop.orders', 'old', 5, [])
    meta.tables.recordTable('shop.order_item', 'old', 2, [])
    forgetCounting(path)

    await revisions.countUncountedMisfits(() => true)
    expect(meta.misfitCounts.uncounted()).toEqual(['shop.order_item', 'shop.orders'])

    await revisions.countUncountedMisfits(() => false)
    expect(meta.misfitCounts.uncounted()).toEqual([])
    expect(
      meta.misfitCounts.of([
        { table: 'shop.orders', column: 'amount' },
        { table: 'shop.order_item', column: 'qty' },
      ]),
    ).toEqual([
      { table: 'shop.orders', column: 'amount', misfitRows: 2 },
      { table: 'shop.order_item', column: 'qty', misfitRows: 1 },
    ])
    expect(meta.tables.tables().find((table) => table.name === 'shop.orders')?.revision).toBe(1)
  })

  test('start-up catch-up counts the tables recorded before counts existed', async () => {
    const { engine, meta, path } = await shopEngine({
      catchUp: 'manual',
      inMemory: false,
      allowInconsistentState: true,
    })
    meta.tables.recordTable('shop.orders', 'old', 5, [])
    forgetCounting(path)

    await engine.catchUp()

    expect(meta.misfitCounts.of([{ table: 'shop.orders', column: 'amount' }])).toEqual([
      { table: 'shop.orders', column: 'amount', misfitRows: 2 },
    ])
  })

  test('a dropped table or view loses its counts and its revision', async () => {
    const { db, meta, revisions } = await shopEngine()
    await revisions.check('shop', 'history')
    await revisions.check('shop', 'history__current')
    await db.write((conn) => conn.run('drop view shop.history__current'))

    await revisions.forgetDropped('shop')

    expect(
      meta.misfitCounts.of([
        { table: 'shop.history', column: 'amount' },
        { table: 'shop.history__current', column: 'amount' },
      ]),
    ).toEqual([{ table: 'shop.history', column: 'amount', misfitRows: 1 }])
    expect(meta.tables.tableFingerprint('shop.history__current')).toBeUndefined()
  })
})
