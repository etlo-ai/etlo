import { afterEach, describe, expect, test } from 'bun:test'
import { parseDay, UTC } from '@etlo/calendar'
import { DuckDB } from '../../db/duckdb.ts'
import { cleanup, onceForAllTests } from '../../testing/harness.ts'
import { RowsBehindCache } from './cache.ts'

afterEach(cleanup)

const sharedDb = onceForAllTests(async () => {
  const db = await DuckDB.open(':memory:')
  await db.write(async (conn) => {
    await conn.run('create schema if not exists models')
    await conn.run('create table models.orders as select 1 as id, 10 as amount union all select 2, 20')
  })
  return db
})

describe('RowsBehindCache', () => {
  test('coalesces concurrent calls, ignores unrelated table bumps, invalidates on dependency bump, and evicts LRU', async () => {
    const db = await sharedDb()
    let calls = 0
    const execute = async (tag: string) => {
      calls++
      await Promise.resolve()
      return { tag, calls }
    }

    const cache = new RowsBehindCache(2)
    const sql = 'select id, amount from models.orders'
    const today = parseDay('2026-01-15')
    if (today === null) throw new Error('expected valid day')
    const baseRevs = new Map([
      ['models.orders', 1],
      ['raw.unrelated', 1],
    ])

    const [a, b] = await Promise.all([
      cache.run(
        db,
        { sql, params: {}, browse: { limit: 10, offset: 0 } },
        { today, timezone: UTC, revisions: baseRevs },
        () => execute('first'),
      ),
      cache.run(
        db,
        { sql, params: {}, browse: { limit: 10, offset: 0 } },
        { today, timezone: UTC, revisions: baseRevs },
        () => execute('first'),
      ),
    ])
    expect(a.tag).toBe('first')
    expect(b.tag).toBe('first')
    expect(calls).toBe(1)

    const unrelatedRevs = new Map([
      ['models.orders', 1],
      ['raw.unrelated', 99],
    ])
    const hit = await cache.run(
      db,
      { sql, params: {}, browse: { limit: 10, offset: 0 } },
      { today, timezone: UTC, revisions: unrelatedRevs },
      () => execute('should-not-run'),
    )
    expect(hit.tag).toBe('first')
    expect(calls).toBe(1)

    const bumpedRevs = new Map([
      ['models.orders', 2],
      ['raw.unrelated', 99],
    ])
    await cache.run(
      db,
      { sql, params: {}, browse: { limit: 10, offset: 0 } },
      { today, timezone: UTC, revisions: bumpedRevs },
      () => execute('second'),
    )
    expect(calls).toBe(2)

    await cache.run(
      db,
      { sql, params: {}, browse: { limit: 1, offset: 0 } },
      { today, timezone: UTC, revisions: bumpedRevs },
      () => execute('p1'),
    )
    await cache.run(
      db,
      { sql, params: {}, browse: { limit: 1, offset: 1 } },
      { today, timezone: UTC, revisions: bumpedRevs },
      () => execute('p2'),
    )
    expect(calls).toBe(4)

    await cache.run(
      db,
      { sql, params: {}, browse: { limit: 10, offset: 0 } },
      { today, timezone: UTC, revisions: bumpedRevs },
      () => execute('recomputed'),
    )
    expect(calls).toBe(5)
  })
})
