import { afterEach, describe, expect, test } from 'bun:test'
import { normalizeStream, type StreamSchema } from '@etlo/connector-sdk'
import type { DuckDB } from '../db/duckdb.ts'
import { cleanup, duckdbOf, openTestEngine } from '../testing/harness.ts'
import { chooseClusterColumn, clusterOrderClause, type ColumnSpec } from './cluster-order.ts'
import { DuckDBDestination } from './duckdb-destination.ts'

afterEach(cleanup)

describe('chooseClusterColumn', () => {
  test('prefers cursorColumn when its type is TIMESTAMP or DATE', () => {
    const columns: ColumnSpec[] = [
      ['id', 'BIGINT'],
      ['created_at', 'TIMESTAMP'],
      ['updated_at', 'TIMESTAMP'],
      ['billed_on', 'DATE'],
    ]
    expect(chooseClusterColumn(columns, 'updated_at')).toBe('updated_at')
    expect(chooseClusterColumn(columns, 'billed_on')).toBe('billed_on')
  })

  test('ignores cursorColumn when it is not TIMESTAMP or DATE', () => {
    const columns: ColumnSpec[] = [
      ['id', 'BIGINT'],
      ['seq', 'VARCHAR'],
      ['created_at', 'TIMESTAMP'],
    ]
    expect(chooseClusterColumn(columns, 'id')).toBe('created_at')
    expect(chooseClusterColumn(columns, 'seq')).toBe('created_at')
    expect(chooseClusterColumn(columns, 'missing')).toBe('created_at')
  })

  test('prefers created_at, then updated_at, then date among TIMESTAMP and DATE columns', () => {
    expect(
      chooseClusterColumn(
        [
          ['occurred_at', 'TIMESTAMP'],
          ['date', 'DATE'],
          ['updated_at', 'TIMESTAMP'],
          ['created_at', 'TIMESTAMP'],
        ],
        undefined,
      ),
    ).toBe('created_at')

    expect(
      chooseClusterColumn(
        [
          ['occurred_at', 'TIMESTAMP'],
          ['date', 'DATE'],
          ['updated_at', 'TIMESTAMP'],
        ],
        undefined,
      ),
    ).toBe('updated_at')

    expect(
      chooseClusterColumn(
        [
          ['occurred_at', 'TIMESTAMP'],
          ['date', 'DATE'],
        ],
        undefined,
      ),
    ).toBe('date')
  })

  test('skips preferred column names whose declared type is not TIMESTAMP or DATE', () => {
    expect(
      chooseClusterColumn(
        [
          ['created_at', 'VARCHAR'],
          ['updated_at', 'BIGINT'],
          ['date', 'VARCHAR'],
          ['occurred_at', 'TIMESTAMP'],
        ],
        undefined,
      ),
    ).toBe('occurred_at')
  })

  test('falls back to the first declared TIMESTAMP or DATE column', () => {
    expect(
      chooseClusterColumn(
        [
          ['id', 'BIGINT'],
          ['due', 'TIME'],
          ['occurred_at', 'TIMESTAMP'],
          ['settled_on', 'DATE'],
        ],
        undefined,
      ),
    ).toBe('occurred_at')
  })

  test('returns undefined when no TIMESTAMP or DATE column exists', () => {
    expect(
      chooseClusterColumn(
        [
          ['id', 'BIGINT'],
          ['title', 'VARCHAR'],
          ['due', 'TIME'],
        ],
        'id',
      ),
    ).toBeUndefined()
  })
})

describe('clusterOrderClause', () => {
  test('prefixes _deleted when includeDeleted is true', () => {
    expect(
      clusterOrderClause({
        columns: [
          ['id', 'BIGINT'],
          ['created_at', 'TIMESTAMP'],
        ],
        cursorColumn: undefined,
        includeDeleted: true,
      }),
    ).toBe('order by "_deleted", "created_at"')
  })

  test('orders only by the cluster column when includeDeleted is false', () => {
    expect(
      clusterOrderClause({
        columns: [
          ['id', 'BIGINT'],
          ['event_date', 'DATE'],
        ],
        cursorColumn: 'event_date',
        includeDeleted: false,
      }),
    ).toBe('order by "event_date"')
  })

  test('returns undefined when no cluster column exists', () => {
    expect(
      clusterOrderClause({
        columns: [
          ['id', 'BIGINT'],
          ['name', 'VARCHAR'],
        ],
        cursorColumn: undefined,
        includeDeleted: true,
      }),
    ).toBeUndefined()
  })
})

const DAY_MICROS = 86_400_000_000n
const BASE_DAY = 19_723
const BASE_MICROS = BigInt(BASE_DAY) * DAY_MICROS

const ts = (dayOffset: number) => BASE_MICROS + BigInt(dayOffset) * DAY_MICROS

const eventsSchema = (overrides: Partial<StreamSchema> = {}): StreamSchema => ({
  name: 'events',
  primaryKey: ['id'],
  columns: {
    id: 'BIGINT',
    created_at: 'TIMESTAMP',
    updated_at: 'TIMESTAMP',
    event_date: 'DATE',
  },
  syncMode: 'incremental',
  ...overrides,
})

async function rowIdsInOrder(db: DuckDB, table = 'src.events') {
  const rows = await db.rows<{ id: number }>(`select id::int as id from ${table} order by rowid`)
  return rows.map((row) => row.id)
}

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

describe('clustered landing in DuckDB', () => {
  test('overwrite orders rows by (_deleted, clusterColumn) across parts and keeps undeclared columns', async () => {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    const destination = new DuckDBDestination(db, { rowsPerPart: 2 })
    const layout = normalizeStream(eventsSchema())
    const open = (cursorColumn?: string) =>
      destination.openStream(layout, {
        namespace: 'src',
        mode: 'overwrite',
        deletes: 'mark',
        fullRead: true,
        onShapeChange: 'keep-the-table',
        scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
        ...(cursorColumn ? { cursorColumn } : {}),
      })

    const first = await open('updated_at')
    await first.write([
      { id: 1, created_at: ts(10), updated_at: ts(30), event_date: BASE_DAY + 10 },
      { id: 2, created_at: ts(20), updated_at: ts(10), event_date: BASE_DAY + 20, _deleted: true },
      { id: 3, created_at: ts(30), updated_at: ts(20), event_date: BASE_DAY + 30 },
      { id: 4, created_at: ts(5), updated_at: ts(5), event_date: BASE_DAY + 5 },
    ])
    await first.complete()

    expect(await rowIdsInOrder(db)).toEqual([4, 3, 1, 2])

    await db.write((conn) => conn.run('alter table src.events add column extra varchar'))
    const second = await open()
    await second.write([
      { id: 10, created_at: ts(25), updated_at: ts(1), event_date: BASE_DAY + 25 },
      { id: 11, created_at: ts(2), updated_at: ts(99), event_date: BASE_DAY + 2 },
      { id: 12, created_at: ts(12), updated_at: ts(50), event_date: BASE_DAY + 12 },
    ])
    await second.complete()

    expect(await rowIdsInOrder(db)).toEqual([11, 12, 10])
    const columns = await db.rows<{ name: string }>(
      `select column_name as name from information_schema.columns
       where table_schema = 'src' and table_name = 'events'`,
    )
    expect(columns.map((c) => c.name)).toContain('extra')
  })

  test('full rebuild on mode switch clusters live table, preserves _deleted default and __current view', async () => {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    const destination = new DuckDBDestination(db)
    const layout = normalizeStream(eventsSchema())
    const open = (mode: 'overwrite' | 'merge' | 'append_history') =>
      destination.openStream(layout, {
        namespace: 'src',
        mode,
        deletes: 'mark',
        fullRead: true,
        onShapeChange: 'keep-the-table',
        scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
        cursorColumn: 'created_at',
      })

    const initial = await open('overwrite')
    await initial.write([{ id: 1, created_at: ts(10), updated_at: ts(10), event_date: BASE_DAY + 10 }])
    await initial.complete()

    const rebuiltMerge = await open('merge')
    expect(rebuiltMerge.rebuilt).toBe(true)
    await rebuiltMerge.write([
      { id: 1, created_at: ts(30), updated_at: ts(30), event_date: BASE_DAY + 30 },
      { id: 2, created_at: ts(5), updated_at: ts(5), event_date: BASE_DAY + 5, _deleted: true },
      { id: 3, created_at: ts(10), updated_at: ts(10), event_date: BASE_DAY + 10 },
      { id: 4, created_at: ts(20), updated_at: ts(20), event_date: BASE_DAY + 20 },
    ])
    await rebuiltMerge.complete()

    expect(await rowIdsInOrder(db)).toEqual([3, 4, 1, 2])
    const [deletedDefault] = await db.rows<{ column_default: string | null }>(
      `select column_default from information_schema.columns
       where table_schema = 'src' and table_name = 'events' and column_name = '_deleted'`,
    )
    expect(deletedDefault?.column_default).toBe('false')

    const rebuiltHistory = await open('append_history')
    expect(rebuiltHistory.rebuilt).toBe(true)
    await rebuiltHistory.write([
      { id: 1, created_at: ts(40), updated_at: ts(40), event_date: BASE_DAY + 40 },
      { id: 2, created_at: ts(15), updated_at: ts(15), event_date: BASE_DAY + 15 },
    ])
    await rebuiltHistory.complete()

    expect(await rowIdsInOrder(db)).toEqual([2, 1])
    const current = await db.rows<{ id: number }>(`select id::int as id from src.events__current order by id`)
    expect(current.map((row) => row.id)).toEqual([1, 2])
  })

  test('produces non-overlapping row-group zonemaps on overwrite and preserves them across incremental merges', async () => {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    const destination = new DuckDBDestination(db)
    const layout = normalizeStream({
      name: 'orders',
      primaryKey: ['id'],
      columns: { id: 'BIGINT', created_at: 'TIMESTAMP' },
      syncMode: 'incremental',
    })

    const initial = await destination.openStream(layout, {
      namespace: 'src',
      mode: 'overwrite',
      deletes: 'mark',
      fullRead: true,
      onShapeChange: 'keep-the-table',
      scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
      cursorColumn: 'created_at',
    })
    const seedUnsorted = async (writer: Awaited<ReturnType<DuckDBDestination['openStream']>>) => {
      const batchSize = 50_000
      for (let offset = 0; offset < total; offset += batchSize) {
        const count = Math.min(batchSize, total - offset)
        const batch = Array.from({ length: count }, (_, i) => {
          const id = offset + i
          const dayOffset = (id * 97) % 365
          return { id, created_at: ts(dayOffset), ...(id % 25 === 0 ? { _deleted: true } : {}) }
        })
        await writer.write(batch)
      }
    }

    const total = 260_000
    await seedUnsorted(initial)
    await initial.complete()

    const initialRanges = await columnRowGroupRanges(db, 'src.orders', 'created_at')
    const initialDeleted = await columnRowGroupRanges(db, 'src.orders', '_deleted')
    expect(initialRanges.length).toBeGreaterThanOrEqual(3)
    expect(initialDeleted[0]).toMatchObject({ min: 'false', max: 'false' })
    expect(initialDeleted[1]).toMatchObject({ min: 'false', max: 'false' })
    expect(initialRanges[0]!.max <= initialRanges[1]!.min).toBe(true)

    const rebuildToMerge = await destination.openStream(layout, {
      namespace: 'src',
      mode: 'merge',
      deletes: 'mark',
      fullRead: false,
      onShapeChange: 'keep-the-table',
      scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
      cursorColumn: 'created_at',
    })
    expect(rebuildToMerge.rebuilt).toBe(true)
    await seedUnsorted(rebuildToMerge)
    await rebuildToMerge.complete()

    const beforeIncremental = await columnRowGroupRanges(db, 'src.orders', 'created_at')
    expect(beforeIncremental[0]!.max <= beforeIncremental[1]!.min).toBe(true)

    const incremental = await destination.openStream(layout, {
      namespace: 'src',
      mode: 'merge',
      deletes: 'mark',
      fullRead: false,
      onShapeChange: 'keep-the-table',
      scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
      cursorColumn: 'created_at',
    })
    expect(incremental.rebuilt).toBe(false)
    await incremental.write([
      { id: total + 1, created_at: ts(370) },
      { id: total + 2, created_at: ts(371) },
      { id: total + 3, created_at: ts(1) },
    ])
    await incremental.commit({ cursor: 371 })
    await incremental.complete()

    const afterIncremental = await columnRowGroupRanges(db, 'src.orders', 'created_at')
    expect(afterIncremental[0]).toEqual(beforeIncremental[0])
    expect(afterIncremental[1]).toEqual(beforeIncremental[1])
  })
})
