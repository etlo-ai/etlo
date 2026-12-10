import { afterEach, describe, expect, test } from 'bun:test'
import { normalizeStream, type StreamSchema } from '@etlo/connector-sdk'
import { DuckDB } from '../db/duckdb.ts'
import { cleanup, onCleanup, onceForAllTests } from '../testing/harness.ts'
import { appendRowsAsChunks } from './chunk-append.ts'
import { createdOrAlteredTables, landRebuiltInTablesMode, swapRebuiltTables } from './duckdb-rebuild.ts'
import { builtInMode, savedState } from './duckdb-state-store.ts'
import { LandedTables } from './landed-table.ts'

afterEach(cleanup)

const sharedDb = onceForAllTests(async () => {
  const db = await DuckDB.open(':memory:')
  onCleanup(() => db.close())
  return db
})

const BASE_SCHEMA: StreamSchema = {
  name: 'orders',
  primaryKey: ['id'],
  syncMode: 'incremental',
  columns: { id: 'BIGINT', total: 'DOUBLE' },
}

describe('duckdb-rebuild', () => {
  test('createdOrAlteredTables detects brand-new tables and newly added columns while skipping unchanged tables', () => {
    const layout = normalizeStream(BASE_SCHEMA)
    const landed = LandedTables.build({ layout, namespace: 'rb' }, 'merge')

    expect(createdOrAlteredTables(landed, undefined)).toHaveLength(1)

    const matchingLive = new Map([
      ['orders', new Map(landed.own.liveColumnNames.map((name) => [name, 'VARCHAR']))],
    ])
    expect(createdOrAlteredTables(landed, matchingLive)).toHaveLength(0)

    const missingCol = new Map([['orders', new Map([['id', 'BIGINT']])]])
    expect(createdOrAlteredTables(landed, missingCol)).toHaveLength(1)
  })

  test('swapRebuiltTables drops old live tables, records mode/key, skips live creation for overwrite, and applies staged + state for merge', async () => {
    const db = await sharedDb()
    const layout = normalizeStream(BASE_SCHEMA)
    const landed = LandedTables.build({ layout, namespace: 'rb_swap' }, 'merge')

    await db.write(async (conn) => {
      await conn.run('create schema if not exists rb_swap')
      await conn.run(landed.own.createStage)
      await appendRowsAsChunks(
        conn,
        landed.own.stageTableName,
        landed.own.columns,
        true,
        [
          { id: 1, total: 10 },
          { id: 2, total: 20 },
        ],
        (i) => i,
      )

      let applied = 0
      await swapRebuiltTables(conn, {
        namespace: 'rb_swap',
        landed,
        mode: 'merge',
        undeclared: new Map(),
        staged: 2,
        cursorColumn: undefined,
        rebuildState: { cursor: 'c2' },
        applyStaged: async (c) => {
          applied += 1
          await c.run(
            `insert into ${landed.own.liveSql} (id, total, _synced_at) select id, total, now() from ${landed.own.stageSql}`,
          )
        },
      })

      expect(applied).toBe(1)
      expect(await builtInMode(conn, 'rb_swap', 'orders', 'overwrite')).toBe('merge')
      expect(await builtInMode(conn, 'rb_swap', 'orders', 'merge')).toBeUndefined()
      expect(await savedState(conn, 'rb_swap', 'orders')).toEqual({ state: { cursor: 'c2' } })
      const count = (
        await conn.runAndReadAll(`select count(*)::int as n from ${landed.own.liveSql}`)
      ).getRowObjectsJson()
      expect(count).toEqual([{ n: 2 }])

      let overwriteApplied = 0
      await swapRebuiltTables(conn, {
        namespace: 'rb_swap',
        landed,
        mode: 'overwrite',
        undeclared: new Map(),
        staged: 2,
        cursorColumn: undefined,
        rebuildState: { cursor: 'ignored' },
        applyStaged: async () => {
          overwriteApplied += 1
        },
      })
      expect(overwriteApplied).toBe(0)
      expect(await builtInMode(conn, 'rb_swap', 'orders', 'merge')).toBe('overwrite')
      expect(await builtInMode(conn, 'rb_swap', 'orders', 'overwrite')).toBeUndefined()
      expect(await savedState(conn, 'rb_swap', 'orders')).toBeNull()
    })
  })

  test('landRebuiltInTablesMode handles overwrite, snapshot reconcile with seen table, incremental without seen table, and zero-staged altered reporting', async () => {
    const db = await sharedDb()
    const layout = normalizeStream(BASE_SCHEMA)
    const stream = { layout, namespace: 'rb_tables' }

    await db.write(async (conn) => {
      await conn.run('create schema if not exists rb_tables')
      const current = LandedTables.build(stream, 'overwrite')
      await conn.run(current.own.createStage)

      const overwriteOut = await landRebuiltInTablesMode(conn, {
        namespace: 'rb_tables',
        stream,
        current,
        tablesMode: 'overwrite',
        read: 'snapshot',
        staged: 0,
        rebuildState: undefined,
        applyStaged: async () => {
          throw new Error('overwrite should not call applyStaged')
        },
      })
      expect(overwriteOut.mode).toBe('overwrite')
      expect(overwriteOut.seenCreated).toBe(false)
      expect(overwriteOut.touched).toEqual([])

      let seenFlags: boolean[] = []
      const mergeSnap = await landRebuiltInTablesMode(conn, {
        namespace: 'rb_tables',
        stream,
        current,
        tablesMode: 'merge',
        read: 'snapshot',
        staged: 1,
        rebuildState: { cursor: 'snap1' },
        applyStaged: async (_c, _t, _m, seenCreated) => {
          seenFlags.push(seenCreated)
        },
      })
      expect(mergeSnap.seenCreated).toBe(true)
      expect(mergeSnap.touched).toBe('all')
      expect(seenFlags).toEqual([true])
      expect(await savedState(conn, 'rb_tables', 'orders')).toEqual({ state: { cursor: 'snap1' } })

      seenFlags = []
      const mergeInc = await landRebuiltInTablesMode(conn, {
        namespace: 'rb_tables',
        stream,
        current,
        tablesMode: 'merge',
        read: 'incremental',
        staged: 0,
        rebuildState: undefined,
        applyStaged: async (_c, _t, _m, seenCreated) => {
          seenFlags.push(seenCreated)
        },
      })
      expect(mergeInc.seenCreated).toBe(false)
      expect(seenFlags).toEqual([])
      expect(mergeInc.touched).toEqual([])

      const histSnap = await landRebuiltInTablesMode(conn, {
        namespace: 'rb_tables',
        stream,
        current,
        tablesMode: 'append_history',
        read: 'snapshot',
        staged: 1,
        rebuildState: undefined,
        applyStaged: async (_c, _t, _m, seenCreated) => {
          seenFlags.push(seenCreated)
        },
      })
      expect(histSnap.seenCreated).toBe(true)
      expect(seenFlags).toEqual([true])
    })
  })
})
