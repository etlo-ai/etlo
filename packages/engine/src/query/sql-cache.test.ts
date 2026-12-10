import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { UTC } from '@etlo/calendar'
import { DuckDB } from '../db/duckdb.ts'
import { cleanup, onCleanup, onceForAllTests } from '../testing/harness.ts'
import { isCacheableReadSql, SqlQueryCache } from './sql-cache.ts'

afterEach(cleanup)

const sharedDb = onceForAllTests(async () => {
  const db = await DuckDB.open(':memory:')
  await db.write(async (conn) => {
    await conn.run('create schema if not exists models')
    await conn.run('create table models.sales as select 1 as id, 100 as amount union all select 2, 200')
  })
  return db
})

describe('SqlQueryCache', () => {
  test('classifies volatile and non-deterministic SQL as non-cacheable', () => {
    expect(isCacheableReadSql('select id, amount from models.sales')).toBe(true)
    expect(isCacheableReadSql('select now(), id from models.sales')).toBe(false)
    expect(isCacheableReadSql('select random(), id from models.sales')).toBe(false)
    expect(isCacheableReadSql('select current_date, id from models.sales')).toBe(false)
    expect(isCacheableReadSql('select uuid() as u, id from models.sales')).toBe(false)
  })

  test('coalesces concurrent read SQL, ignores unrelated table bumps, invalidates on dependency bump, and bypasses volatile/0-dep queries', async () => {
    const db = await sharedDb()
    const selectSpy = spyOn(db, 'select')
    onCleanup(() => selectSpy.mockRestore())

    const cache = new SqlQueryCache(2)
    const sql = 'select id, amount from models.sales'
    const baseRevs = new Map([
      ['models.sales', 1],
      ['raw.other', 1],
    ])

    const [first, second] = await Promise.all([
      cache.run(db, sql, { limit: 10 }, baseRevs, UTC),
      cache.run(db, sql, { limit: 10 }, baseRevs, UTC),
    ])
    expect(first.total).toBe(2)
    expect(second.total).toBe(2)
    const callsAfterWarm = selectSpy.mock.calls.length
    expect(callsAfterWarm).toBe(2)

    const unrelatedRevs = new Map([
      ['models.sales', 1],
      ['raw.other', 99],
    ])
    const hit = await cache.run(db, sql, { limit: 10 }, unrelatedRevs, UTC)
    expect(hit.total).toBe(2)
    expect(selectSpy.mock.calls.length).toBe(callsAfterWarm)

    const bumpedRevs = new Map([
      ['models.sales', 2],
      ['raw.other', 99],
    ])
    await cache.run(db, sql, { limit: 10 }, bumpedRevs, UTC)
    expect(selectSpy.mock.calls.length).toBe(callsAfterWarm + 2)

    const beforeVolatile = selectSpy.mock.calls.length
    await cache.run(db, 'select now() as ts, id from models.sales', { limit: 1 }, bumpedRevs, UTC)
    await cache.run(db, 'select now() as ts, id from models.sales', { limit: 1 }, bumpedRevs, UTC)
    expect(selectSpy.mock.calls.length).toBe(beforeVolatile + 4)

    const beforeNoDep = selectSpy.mock.calls.length
    await cache.run(db, 'select 1 as n', { limit: 1 }, bumpedRevs, UTC)
    await cache.run(db, 'select 1 as n', { limit: 1 }, bumpedRevs, UTC)
    expect(selectSpy.mock.calls.length).toBe(beforeNoDep + 4)
  })
})
