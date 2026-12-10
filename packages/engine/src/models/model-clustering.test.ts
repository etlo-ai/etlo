import { afterEach, describe, expect, test } from 'bun:test'
import type { DuckDB } from '../db/duckdb.ts'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

interface RowGroupRange {
  rowGroup: number
  min: string
  max: string
}

async function columnRowGroupRanges(db: DuckDB, table: string, column: string): Promise<RowGroupRange[]> {
  await db.checkpoint()
  const rows = await db.rows<{
    row_group_id: number
    stats: { min?: string | boolean; max?: string | boolean } | string
  }>(
    `select row_group_id::int as row_group_id, stats
     from pragma_storage_info('${table}')
     where column_name = '${column}' and segment_type != 'VALIDITY'
     order by row_group_id`,
  )
  const byGroup = new Map<number, { min: string; max: string }>()
  for (const row of rows) {
    const parsed =
      typeof row.stats === 'string'
        ? (JSON.parse(row.stats) as { min?: string | boolean; max?: string | boolean })
        : row.stats
    if (parsed.min === undefined || parsed.max === undefined) continue
    const min = String(parsed.min)
    const max = String(parsed.max)
    const current = byGroup.get(row.row_group_id)
    if (!current) {
      byGroup.set(row.row_group_id, { min, max })
    } else {
      if (min < current.min) current.min = min
      if (max > current.max) current.max = max
    }
  }
  return [...byGroup.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([rowGroup, bounds]) => ({ rowGroup, ...bounds }))
}

describe('clustered model builds', () => {
  test('clusters full model builds on the primary time column with non-overlapping row-group zonemaps', async () => {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    await db.write(async (conn) => {
      await conn.run('create schema if not exists src')
      await conn.run(`
        create table src.events as
        select
          i::bigint as id,
          timestamp '2025-01-01 00:00:00' + to_days(((i * 97) % 365)::int) as created_at,
          (i % 100)::bigint as amount
        from range(260000) t(i)
      `)
    })
    await engine['revisions'].check('src', 'events')
    await workspaceOf(engine).saveModel({
      name: 'clustered_events',
      sql: 'select id, created_at, amount from src.events',
    })
    await engine.refresh()

    const ranges = await columnRowGroupRanges(db, 'models.clustered_events', 'created_at')
    expect(ranges.length).toBeGreaterThanOrEqual(3)
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i - 1]!.max <= ranges[i]!.min).toBe(true)
    }

    const matchingGroups = ranges.filter(
      (range) => range.min <= '2025-01-10 00:00:00' && range.max >= '2025-01-01 00:00:00',
    )
    expect(matchingGroups.length).toBeLessThan(ranges.length)
  })

  test('prefers partitionBy over default time column and preserves explicit top-level ORDER BY', async () => {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    await db.write(async (conn) => {
      await conn.run('create schema if not exists src')
      await conn.run(`
        create table src.items as
        select * from (values
          (1, timestamp '2026-01-03 00:00:00', date '2026-01-01'),
          (2, timestamp '2026-01-01 00:00:00', date '2026-01-03'),
          (3, timestamp '2026-01-02 00:00:00', date '2026-01-02')
        ) t(id, created_at, event_date)
      `)
    })
    await engine['revisions'].check('src', 'items')

    await workspaceOf(engine).saveModel(
      {
        name: 'by_partition',
        sql: 'select id, created_at, event_date from src.items',
      },
      { partitionBy: 'event_date' },
    )
    await workspaceOf(engine).saveModel({
      name: 'explicit_order',
      sql: 'select id, created_at, event_date from src.items order by id desc',
    })
    await workspaceOf(engine).saveModel({
      name: 'union_explicit_order',
      sql: `
        select id, created_at from src.items where id <= 2
        union all
        select id, created_at from src.items where id > 2
        order by id desc
      `,
    })
    await engine.refresh()

    const byPartitionIds = (
      await engine.query(owner, 'select id from models.by_partition order by rowid')
    ).rows.map((row) => row.id)
    expect(byPartitionIds).toEqual([1, 3, 2])

    const explicitIds = (
      await engine.query(owner, 'select id from models.explicit_order order by rowid')
    ).rows.map((row) => row.id)
    expect(explicitIds).toEqual([3, 2, 1])

    const unionExplicitIds = (
      await engine.query(owner, 'select id from models.union_explicit_order order by rowid')
    ).rows.map((row) => row.id)
    expect(unionExplicitIds).toEqual([3, 2, 1])
  })
})
