import { afterEach, describe, expect, test } from 'bun:test'
import { STAGED_MODEL_PREFIX } from '../shared/model-checks.ts'
import { DuckDB } from './duckdb.ts'
import type { ColumnClusterState } from './warehouse-storage.ts'

const openDbs: DuckDB[] = []

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()
    if (db) await db.close()
  }
})

async function openWarehouse() {
  const db = await DuckDB.open(':memory:')
  openDbs.push(db)
  return db
}

describe('readStorageClustering / DuckDB.storageClustering', () => {
  test('reports sorted: true with zero overlaps across multiple row groups on a clustered table', async () => {
    const db = await openWarehouse()
    await db.write(async (conn) => {
      await conn.run(`
        create schema raw;
        create table raw.clustered_events as
        select i::bigint as id,
               i::integer as seq,
               timestamp '2025-01-01 00:00:00' + interval (i) minute as created_at,
               date '2020-01-01' + interval (i // 1000) day as event_date,
               'k_' || lpad(i::varchar, 7, '0') as code
        from range(250000) t(i)
        order by created_at
      `)
    })

    const clustering = await db.storageClustering(['raw.clustered_events'])
    const table = clustering.get('raw.clustered_events')
    expect(table).toBeDefined()
    expect(table?.table).toBe('raw.clustered_events')
    expect(table?.rowGroups).toBeGreaterThanOrEqual(2)

    for (const column of ['id', 'seq', 'created_at', 'event_date', 'code']) {
      const state: ColumnClusterState | undefined = table?.columns.get(column)
      expect(state).toBeDefined()
      expect(state?.rowGroups).toBeGreaterThanOrEqual(2)
      expect(state?.overlaps).toBe(0)
      expect(state?.sorted).toBe(true)
    }
  })

  test('reports sorted: false with positive overlaps on an unclustered or wrong-order column', async () => {
    const db = await openWarehouse()
    await db.write(async (conn) => {
      await conn.run(`
        create schema raw;
        create table raw.drifted_events as
        select i::bigint as id,
               timestamp '2025-01-01 00:00:00' + interval ((i * 7919) % 250000) minute as created_at
        from range(250000) t(i)
      `)
    })

    const clustering = await db.storageClustering(['raw.drifted_events'])
    const table = clustering.get('raw.drifted_events')
    expect(table).toBeDefined()
    expect(table?.rowGroups).toBeGreaterThanOrEqual(2)

    const idState = table?.columns.get('id')
    expect(idState?.sorted).toBe(true)
    expect(idState?.overlaps).toBe(0)

    const timeState = table?.columns.get('created_at')
    expect(timeState?.rowGroups).toBeGreaterThanOrEqual(2)
    expect(timeState?.overlaps).toBeGreaterThan(0)
    expect(timeState?.sorted).toBe(false)
  })

  test('silently skips unknown, internal _sync, staged, and injection table names without executing pragma_storage_info', async () => {
    const db = await openWarehouse()
    const stagedTable = `${STAGED_MODEL_PREFIX}hidden`
    await db.write(async (conn) => {
      await conn.run(`
        create schema raw;
        create table raw.safe_table as select i::bigint as id from range(10) t(i);
        create table models.${stagedTable} as select i::bigint as id from range(10) t(i);
      `)
    })

    const clustering = await db.storageClustering([
      'raw.does_not_exist',
      '_sync.stream_state',
      '_stage.anything',
      'information_schema.tables',
      `models.${stagedTable}`,
      "raw.safe_table'); drop table raw.safe_table; --",
      'raw.safe_table',
    ])

    expect([...clustering.keys()]).toEqual(['raw.safe_table'])
    const rows = await db.rows<{ n: number }>('select count(*)::bigint as n from raw.safe_table')
    expect(rows[0]?.n).toBe(10)
  })

  test('never returns raw min/max cell values in clustering output', async () => {
    const db = await openWarehouse()
    const secret = 'sk_live_never_expose_in_storage_info_9f8e7d'
    await db.write(async (conn) => {
      await conn.run(`
        create schema raw;
        create table raw.sensitive as
        select i::bigint as id, '${secret}' || '_' || i::varchar as token
        from range(100) t(i)
      `)
    })

    const clustering = await db.storageClustering(['raw.sensitive'])
    const table = clustering.get('raw.sensitive')
    expect(table).toBeDefined()
    const tokenState = table?.columns.get('token')
    expect(tokenState).toEqual({ rowGroups: 1, overlaps: 0, sorted: true })
    expect(Object.keys(tokenState ?? {}).sort()).toEqual(['overlaps', 'rowGroups', 'sorted'])
    const serialized = JSON.stringify({
      table: table?.table,
      rowGroups: table?.rowGroups,
      columns: Object.fromEntries(table?.columns ?? []),
    })
    expect(serialized).not.toContain(secret)
  })
})
