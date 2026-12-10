import { afterEach, describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { buildColumnBatchFromStrings, normalizeStream, type StreamSchema } from '@etlo/connector-sdk'
import { DuckDB } from '../db/duckdb.ts'
import { cleanup, onCleanup, onceForAllTests } from '../testing/harness.ts'
import { appendColumnBatches, appendRowsAsChunks } from './chunk-append.ts'
import { compileColumnBatchTyper } from './column-batch.ts'
import type { TypedRecord } from './destination.ts'
import { LandedTables } from './landed-table.ts'
import { typeWireColumnBatch } from './wire-column-batch.ts'

afterEach(cleanup)

const sharedDb = onceForAllTests(async () => {
  const db = await DuckDB.open(':memory:')
  onCleanup(() => db.close())
  return db
})

describe('DuckDB vector-fill multi-chunk differential PBT', () => {
  test('row and columnar vector fills match across >2048 rows with inline/long/UTF-8/null boundaries', async () => {
    const schema: StreamSchema = {
      name: 'pbt_multichunk',
      primaryKey: ['id'],
      syncMode: 'snapshot',
      columns: { id: 'BIGINT', label: 'VARCHAR', amount: 'DOUBLE', active: 'BOOLEAN' },
    }
    const layout = normalizeStream(schema)
    const landed = LandedTables.build({ layout, namespace: 'test' }, 'merge')
    const compiled = compileColumnBatchTyper(
      landed.own.columns,
      layout.table.primaryKey,
      layout.directFields!,
      (field) => layout.column(field),
    )

    const labelArb = fc.oneof(
      fc.constant(null),
      fc.string({ minLength: 0, maxLength: 12 }),
      fc.string({ minLength: 13, maxLength: 32 }),
      fc.constantFrom('', '123456789012', '1234567890123', 'naïve ☃', '🔥🔥🔥a', '日本語テスト'),
    )
    const rowArb = fc.record({
      label: labelArb,
      amount: fc.oneof(
        fc.constant(null),
        fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true }),
      ),
      active: fc.oneof(fc.constant(null), fc.boolean()),
    })

    const sampleRows = fc.sample(rowArb, { numRuns: 2_120, seed: 42 }).map((r) => ({
      ...r,
      amount: r.amount !== null && Object.is(r.amount, -0) ? 0 : r.amount,
    }))
    const typedRows: TypedRecord[] = sampleRows.map((r, i) => ({
      id: i + 1,
      label: r.label,
      amount: r.amount,
      active: r.active,
    }))
    const wire = buildColumnBatchFromStrings(
      [
        { name: 'id', type: 'BIGINT', sourceIndex: 0 },
        { name: 'label', type: 'VARCHAR', sourceIndex: 1 },
        { name: 'amount', type: 'DOUBLE', sourceIndex: 2 },
        { name: 'active', type: 'BOOLEAN', sourceIndex: 3 },
      ],
      sampleRows.map((r, i) => [
        String(i + 1),
        r.label,
        r.amount === null ? null : String(r.amount),
        r.active === null ? null : String(r.active),
      ]),
      { emptyStringIsNull: false, exactDoubleIntegers: true },
    )
    const typedBatch = typeWireColumnBatch(compiled, wire, 0, wire.rowCount, Infinity).batch

    const db = await sharedDb()
    const { fromRows, fromCols } = await db.write(async (conn) => {
      await conn.run(`drop table if exists ${landed.own.stageSql}`)
      await conn.run(landed.own.createStage)
      await appendRowsAsChunks(conn, landed.own.stageTableName, landed.own.columns, true, typedRows, (i) => i)
      const r1 = (
        await conn.runAndReadAll(
          `select id::int as id, label, amount, active, _sync_seq::int as seq from ${landed.own.stageSql} order by id`,
        )
      ).getRowObjectsJson()

      await conn.run(`drop table if exists ${landed.own.stageSql}`)
      await conn.run(landed.own.createStage)
      await appendColumnBatches(conn, landed.own.stageTableName, true, [typedBatch], 0)
      const r2 = (
        await conn.runAndReadAll(
          `select id::int as id, label, amount, active, _sync_seq::int as seq from ${landed.own.stageSql} order by id`,
        )
      ).getRowObjectsJson()
      return { fromRows: r1, fromCols: r2 }
    })

    expect(fromRows).toHaveLength(2_120)
    expect(fromCols).toEqual(fromRows)
    for (let i = 0; i < sampleRows.length; i += 1) {
      const actual = fromRows[i] as {
        id: number
        label: string | null
        amount: number | null
        active: boolean | null
        seq: number
      }
      const expected = sampleRows[i]!
      expect(actual.id).toBe(i + 1)
      expect(actual.seq).toBe(i)
      expect(actual.label).toBe(expected.label)
      expect(actual.active).toBe(expected.active)
      if (expected.amount === null) expect(actual.amount).toBeNull()
      else expect(actual.amount).toBeCloseTo(expected.amount, 9)
    }
  })
})
