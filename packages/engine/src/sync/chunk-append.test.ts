import { afterEach, describe, expect, test } from 'bun:test'
import {
  buildColumnBatchFromStrings,
  normalizeStream,
  type ColumnType,
  type StreamSchema,
} from '@etlo/connector-sdk'
import { DuckDB } from '../db/duckdb.ts'
import { cleanup, onCleanup, onceForAllTests } from '../testing/harness.ts'
import {
  adaptiveFlushRows,
  appendColumnBatches,
  appendRowsAsChunks,
  StageAppender,
  StageAppenderPool,
} from './chunk-append.ts'
import {
  compileColumnBatchTyper,
  sliceColumnBatch,
  typeColumnBatch,
  type ColumnBatch,
} from './column-batch.ts'
import type { TypedRecord } from './destination.ts'
import { LandedTables } from './landed-table.ts'
import { appendStored, storedText, storedValue } from './stored-value.ts'
import { typeValue } from './typing.ts'
import { typeWireColumnBatch } from './wire-column-batch.ts'

afterEach(cleanup)

const sharedDb = onceForAllTests(async () => {
  const db = await DuckDB.open(':memory:')
  onCleanup(() => db.close())
  return db
})

const ALL_TYPE_CASES: [ColumnType, unknown][] = [
  ['VARCHAR', 'Crash'],
  ['VARCHAR', ''],
  ['VARCHAR', 'naïve ☃'],
  ['JSON', { labels: ['bug', 'p1'], count: 2 }],
  ['JSON', [1, 'two', null]],
  ['BIGINT', 7],
  ['BIGINT', -3],
  ['BIGINT', -0],
  ['BIGINT', -2_147_483_648],
  ['BIGINT', 2_147_483_647],
  ['BIGINT', 2_147_483_648],
  ['BIGINT', -2_147_483_649],
  ['BIGINT', 9_007_199_254_740_991],
  ['BIGINT', 9_007_199_254_740_993n],
  ['BIGINT', 9_223_372_036_854_775_807n],
  ['BIGINT', -9_223_372_036_854_775_808n],
  ['DOUBLE', 0.1],
  ['DOUBLE', -2.5e300],
  ['DOUBLE', Infinity],
  ['DOUBLE', -Infinity],
  ['DOUBLE', Number.NaN],
  ['BOOLEAN', true],
  ['BOOLEAN', false],
  ['TIMESTAMP', '2026-01-01T23:30:00.123456Z'],
  ['TIMESTAMP', '2026-01-01T23:30:00-05:00'],
  ['TIMESTAMP', '1969-12-31T23:59:59Z'],
  ['DATE', '2026-02-28'],
  ['DATE', '1969-12-31'],
  ['DECIMAL(4,2)', '-99.99'],
  ['DECIMAL(4,2)', '0.5'],
  ['DECIMAL(9,2)', '-1234567.89'],
  ['DECIMAL(18,4)', '98765432109876.5432'],
  ['DECIMAL(38,9)', '-12345678901234567890123456789.123456789'],
  ['DECIMAL(38,9)', '12345678901234567890123456789.123456789'],
  ['UUID', '00000000-0000-0000-0000-000000000000'],
  ['UUID', '550e8400-e29b-41d4-a716-446655440000'],
  ['UUID', 'ffffffff-ffff-ffff-ffff-ffffffffffff'],
  ['BLOB', new Uint8Array([0, 92, 120, 255])],
  ['BLOB', new Uint8Array([])],
  ['TIME', '00:00:00'],
  ['TIME', '23:59:59.999999'],
  ['TIME', '24:00:00'],
]

describe('chunk append and stored value round-trips', () => {
  test.each(ALL_TYPE_CASES)(
    'appendRowsAsChunks, appendColumnBatches, and appendStored round-trip %s value %p identically to typeValue',
    async (type, raw) => {
      const { typed } = typeValue('v', raw, type, 'value')
      expect(typed).not.toBeNull()
      const schema: StreamSchema = {
        name: 'typed_roundtrip',
        primaryKey: [],
        syncMode: 'snapshot',
        columns: { v: type },
      }
      const layout = normalizeStream(schema)
      const landed = LandedTables.build({ layout, namespace: 'test' }, 'merge')
      const compiled = compileColumnBatchTyper(
        landed.own.columns,
        layout.table.primaryKey,
        layout.directFields!,
        (field) => layout.column(field),
      )
      const result = typeColumnBatch(compiled, [{ v: raw }], 0, 1, Infinity)
      expect(result).not.toBeNull()

      const db = await sharedDb()
      const [rowText, colText, storedScalarText] = await db.write(async (conn) => {
        await conn.run(`drop table if exists ${landed.own.stageSql}`)
        await conn.run(landed.own.createStage)
        await appendRowsAsChunks(
          conn,
          landed.own.stageTableName,
          landed.own.columns,
          true,
          [{ v: typed }],
          (i) => i,
        )
        const r1 = await conn.runAndReadAll(
          `select ${storedText('v', type)} as v from ${landed.own.stageSql}`,
        )
        const t1 = (r1.getRowObjectsJson() as [{ v: string }])[0].v

        await conn.run(`drop table if exists ${landed.own.stageSql}`)
        await conn.run(landed.own.createStage)
        await appendColumnBatches(conn, landed.own.stageTableName, true, [result!.batch], 0)
        const r2 = await conn.runAndReadAll(
          `select ${storedText('v', type)} as v from ${landed.own.stageSql}`,
        )
        const t2 = (r2.getRowObjectsJson() as [{ v: string }])[0].v

        await conn.run('drop table if exists stored_scalar')
        await conn.run(`create table stored_scalar (v ${type})`)
        const appender = await conn.createAppender('stored_scalar')
        appendStored(appender, type, typed)
        appender.endRow()
        appender.flushSync()
        appender.closeSync()
        const r3 = await conn.runAndReadAll(`select ${storedText('v', type)} as v from stored_scalar`)
        const t3 = (r3.getRowObjectsJson() as [{ v: string }])[0].v

        return [t1, t2, t3] as const
      })

      expect(typeValue('v', storedValue(rowText, type), type, 'value')).toEqual({ typed })
      expect(typeValue('v', storedValue(colText, type), type, 'value')).toEqual({ typed })
      expect(typeValue('v', storedValue(storedScalarText, type), type, 'value')).toEqual({ typed })
    },
  )

  test('NULL values across every column type land as SQL NULL via row, column, and scalar appender paths', async () => {
    const types: ColumnType[] = [
      'VARCHAR',
      'JSON',
      'BIGINT',
      'DOUBLE',
      'BOOLEAN',
      'TIMESTAMP',
      'DATE',
      'DECIMAL(4,2)',
      'DECIMAL(9,2)',
      'DECIMAL(18,4)',
      'DECIMAL(38,9)',
      'UUID',
      'BLOB',
      'TIME',
    ]
    const columns = Object.fromEntries(types.map((type, i) => [`c${i}`, type])) as Record<string, ColumnType>
    const schema: StreamSchema = { name: 'all_nulls', primaryKey: [], syncMode: 'snapshot', columns }
    const layout = normalizeStream(schema)
    const landed = LandedTables.build({ layout, namespace: 'test' }, 'merge')
    const compiled = compileColumnBatchTyper(
      landed.own.columns,
      layout.table.primaryKey,
      layout.directFields!,
      (field) => layout.column(field),
    )
    const nullRow: Record<string, unknown> = Object.fromEntries(types.map((_, i) => [`c${i}`, null]))
    const colBatch = typeColumnBatch(compiled, [nullRow], 0, 1, Infinity)!.batch

    const db = await sharedDb()
    const { rows, scalarNulls } = await db.write(async (conn) => {
      await conn.run(`drop table if exists ${landed.own.stageSql}`)
      await conn.run(landed.own.createStage)
      await appendRowsAsChunks(conn, landed.own.stageTableName, landed.own.columns, true, [nullRow], () => 0)
      await appendColumnBatches(conn, landed.own.stageTableName, true, [colBatch], 1)
      const select = types.map((type, i) => `${storedText(`c${i}`, type)} as c${i}`).join(', ')
      const reader = await conn.runAndReadAll(
        `select ${select}, _sync_errors, _synced_at, _deleted, _sync_seq::int as _sync_seq from ${landed.own.stageSql} order by _sync_seq`,
      )

      await conn.run('drop table if exists stored_nulls')
      await conn.run(`create table stored_nulls (${types.map((type, i) => `c${i} ${type}`).join(', ')})`)
      const appender = await conn.createAppender('stored_nulls')
      for (const type of types) appendStored(appender, type, null)
      appender.endRow()
      appender.flushSync()
      appender.closeSync()
      const scalarReader = await conn.runAndReadAll(`select ${select} from stored_nulls`)
      return { rows: reader.getRowObjectsJson(), scalarNulls: scalarReader.getRowObjectsJson()[0] }
    })

    expect(rows).toHaveLength(2)
    for (const [idx, row] of rows.entries()) {
      for (let i = 0; i < types.length; i++) expect(row[`c${i}`]).toBeNull()
      expect(row._sync_errors).toBeNull()
      expect(row._synced_at).toBeNull()
      expect(row._deleted).toBeNull()
      expect(row._sync_seq).toBe(idx)
    }
    expect(Object.values(scalarNulls ?? {})).toEqual(types.map(() => null))
  })

  test('appends across multiple 2048-row chunks preserving values, sparse misfits, tombstones, and seq', async () => {
    const schema: StreamSchema = {
      name: 'many_rows',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', label: 'VARCHAR', amount: 'DOUBLE', active: 'BOOLEAN' },
    }
    const layout = normalizeStream(schema)
    const landed = LandedTables.build({ layout, namespace: 'test' }, 'merge')
    const total = 4500
    const rawRows: Record<string, unknown>[] = Array.from({ length: total }, (_, i) => ({
      id: i + 1,
      label: i % 500 === 0 ? null : `row-${i}`,
      amount: i === 2047 || i === 2048 || i === 4499 ? 'bad' : i * 0.5,
      active: (i & 1) === 0,
      ...(i === 100 || i === 3000 ? { _deleted: true } : {}),
    }))
    const compiled = compileColumnBatchTyper(
      landed.own.columns,
      layout.table.primaryKey,
      layout.directFields!,
      (field) => layout.column(field),
    )
    const batches: ColumnBatch[] = []
    for (let off = 0; off < total; off += 2048) {
      const len = Math.min(2048, total - off)
      batches.push(typeColumnBatch(compiled, rawRows, off, len, Infinity)!.batch)
    }

    const db = await sharedDb()
    const summary = await db.write(async (conn) => {
      await conn.run(`drop table if exists ${landed.own.stageSql}`)
      await conn.run(landed.own.createStage)
      await appendColumnBatches(conn, landed.own.stageTableName, true, batches, 10)
      const counts = await conn.runAndReadAll(
        `select count(*)::int as n, min(_sync_seq)::int as min_seq, max(_sync_seq)::int as max_seq,
                count(_sync_errors)::int as errs, count(_deleted)::int as dels
         from ${landed.own.stageSql}`,
      )
      const boundary = await conn.runAndReadAll(
        `select id::int as id, label, amount, active, _sync_errors::varchar as errs, _deleted, _sync_seq::int as seq
         from ${landed.own.stageSql}
         where id in (1, 101, 2048, 2049, 3001, 4500)
         order by id`,
      )
      return { counts: counts.getRowObjectsJson()[0], boundary: boundary.getRowObjectsJson() }
    })

    expect(summary.counts).toEqual({ n: 4500, min_seq: 10, max_seq: 4509, errs: 3, dels: 2 })
    expect(summary.boundary).toEqual([
      { id: 1, label: null, amount: 0, active: true, errs: null, _deleted: null, seq: 10 },
      { id: 101, label: 'row-100', amount: 50, active: true, errs: null, _deleted: true, seq: 110 },
      {
        id: 2048,
        label: 'row-2047',
        amount: null,
        active: false,
        errs: JSON.stringify([{ column: 'amount', value: 'bad', error: 'DOUBLE: not a number' }]),
        _deleted: null,
        seq: 2057,
      },
      {
        id: 2049,
        label: 'row-2048',
        amount: null,
        active: true,
        errs: JSON.stringify([{ column: 'amount', value: 'bad', error: 'DOUBLE: not a number' }]),
        _deleted: null,
        seq: 2058,
      },
      { id: 3001, label: null, amount: 1500, active: true, errs: null, _deleted: true, seq: 3010 },
      {
        id: 4500,
        label: 'row-4499',
        amount: null,
        active: false,
        errs: JSON.stringify([{ column: 'amount', value: 'bad', error: 'DOUBLE: not a number' }]),
        _deleted: null,
        seq: 4509,
      },
    ])
  })

  test('appends child table rows without a _deleted column and preserves parent seq mapping', async () => {
    const schema: StreamSchema = {
      name: 'order',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', items: 'JSON' },
      jsonSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          items: {
            type: 'array',
            singular: 'item',
            items: { type: 'object', properties: { sku: { type: 'string' } } },
          },
        },
      },
    }
    const landed = LandedTables.build({ layout: normalizeStream(schema), namespace: 'test' }, 'merge')
    const [child] = landed.children
    expect(child).toBeDefined()
    const rows: TypedRecord[] = [
      { order_id: 1, sku: 'a' },
      { order_id: 1, sku: 'b' },
      { order_id: 2, sku: 'c' },
    ]
    const seqs = [5, 5, 6]

    const db = await sharedDb()
    const stored = await db.write(async (conn) => {
      await conn.run(`drop table if exists ${child!.stageSql}`)
      await conn.run(child!.createStage)
      await appendRowsAsChunks(conn, child!.stageTableName, child!.columns, false, rows, (i) => seqs[i]!)
      const reader = await conn.runAndReadAll(
        `select order_id::int as order_id, sku, _sync_seq::int as seq from ${child!.stageSql} order by _sync_seq, sku`,
      )
      return reader.getRowObjectsJson()
    })

    expect(stored).toEqual([
      { order_id: 1, sku: 'a', seq: 5 },
      { order_id: 1, sku: 'b', seq: 5 },
      { order_id: 2, sku: 'c', seq: 6 },
    ])
  })

  test('utf8 zero-string path round-trips inline/out-of-line boundaries, multi-byte UTF-8, nulls, slices, and reused appenders', async () => {
    const schema: StreamSchema = {
      name: 'utf8_boundaries',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', v: 'VARCHAR' },
    }
    const layout = normalizeStream(schema)
    const landed = LandedTables.build({ layout, namespace: 'test' }, 'merge')
    const compiled = compileColumnBatchTyper(
      landed.own.columns,
      layout.table.primaryKey,
      layout.directFields!,
      (field) => layout.column(field),
    )
    const values: (string | null)[] = [
      '',
      'a',
      '12345678901',
      '123456789012',
      '1234567890123',
      null,
      'naïve ☃',
      '🔥🔥🔥',
      '🔥🔥🔥a',
      'Grüße, "quoted"',
      '日本語テスト文字列',
      'x'.repeat(256),
      null,
    ]
    const wire = buildColumnBatchFromStrings(
      [
        { name: 'id', type: 'BIGINT', sourceIndex: 0 },
        { name: 'v', type: 'VARCHAR', sourceIndex: 1 },
      ],
      values.map((v, i) => [String(i + 1), v]),
      { emptyStringIsNull: false, exactDoubleIntegers: true },
    )
    const typed = typeWireColumnBatch(compiled, wire, 0, wire.rowCount, Infinity)
    expect(typed.batch.columns[1]!.kind).toBe('utf8')

    const firstHalf = sliceColumnBatch(typed.batch, 0, 6)
    const secondHalf = sliceColumnBatch(typed.batch, 6, values.length)

    const db = await sharedDb()
    const rows = await db.write(async (conn) => {
      await conn.run(`drop table if exists ${landed.own.stageSql}`)
      await conn.run(landed.own.createStage)
      const appender = await StageAppender.open(conn, landed.own.stageTableName, true)
      await appender.appendColumns([firstHalf], 0)
      await appender.appendColumns([secondHalf], firstHalf.rowCount)
      appender.flushAndClose()
      const reader = await conn.runAndReadAll(
        `select id::int as id, v, _sync_seq::int as seq from ${landed.own.stageSql} order by id`,
      )
      return reader.getRowObjectsJson() as { id: number; v: string | null; seq: number }[]
    })

    expect(rows).toEqual(values.map((v, i) => ({ id: i + 1, v, seq: i })))
  })

  test('adaptiveFlushRows preserves full row-group flushes for 1-2 syncs and scales down to floor at high concurrency', () => {
    expect(adaptiveFlushRows(1)).toBe(122_880)
    expect(adaptiveFlushRows(2)).toBe(122_880)
    expect(adaptiveFlushRows(4)).toBe(30_720)
    expect(adaptiveFlushRows(10)).toBe(12_288)
    expect(adaptiveFlushRows(20)).toBe(8_192)
    expect(adaptiveFlushRows(100)).toBe(8_192)
  })

  test('StageAppenderPool cleans up stale entries when switching connections and StageAppender unregisters on close', async () => {
    const schema: StreamSchema = {
      name: 'pool_cleanup',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT' },
    }
    const layout = normalizeStream(schema)
    const landed = LandedTables.build({ layout, namespace: 'test' }, 'merge')
    const db = await sharedDb()

    await db.write(async (conn) => {
      await conn.run(`drop table if exists ${landed.own.stageSql}`)
      await conn.run(landed.own.createStage)
      const pool = new StageAppenderPool()
      const first = await pool.forTable(conn, landed.own.stageTableName, true)
      expect(pool.hasOpen).toBe(true)
      expect(StageAppender.openCountFor(conn)).toBe(1)
      const same = await pool.forTable(conn, landed.own.stageTableName, true)
      expect(same).toBe(first)

      const fakeConn = {
        createAppender: async () => {
          throw new Error('cannot open on second conn')
        },
      } as unknown as Parameters<typeof pool.forTable>[0]
      await expect(pool.forTable(fakeConn, landed.own.stageTableName, true)).rejects.toThrow(
        'cannot open on second conn',
      )
      expect(first.closed).toBe(true)
      expect(pool.hasOpen).toBe(false)
      expect(StageAppender.openCountFor(conn)).toBe(0)
      expect(() => StageAppender.flushOpenFor(conn)).not.toThrow()
    })
  })
})
