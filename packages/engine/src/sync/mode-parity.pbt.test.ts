import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { normalizeStream, type ColumnType } from '@etlo/connector-sdk'
import fc from 'fast-check'
import { DuckDB } from '../db/duckdb.ts'
import type { WriteMode } from '../shared/types.ts'
import { resetDuckDbSync } from '../testing/sync-reset.ts'
import { DuckDBDestination } from './duckdb-destination.ts'
import { compileRecordTyper } from './typing.ts'

type EventOp =
  | { kind: 'upsert'; id: number; title: string | null; amount: number | null }
  | { kind: 'delete'; id: number; title: string | null; amount: number | null }

interface ExpectedRow {
  id: number
  title: string | null
  amount: number | null
  deleted: boolean
}

const BASE_LAYOUT = normalizeStream({
  name: 'items',
  primaryKey: ['id'],
  syncMode: 'incremental',
  columns: {
    id: 'BIGINT',
    title: 'VARCHAR',
    amount: 'BIGINT',
  },
})

const EVOLVED_LAYOUT = normalizeStream({
  name: 'items',
  primaryKey: ['id'],
  syncMode: 'incremental',
  columns: {
    id: 'BIGINT',
    title: 'VARCHAR',
    amount: 'BIGINT',
    note: 'VARCHAR',
  },
})

function toRecord(op: EventOp): Record<string, unknown> {
  if (op.kind === 'delete') {
    return { id: op.id, title: op.title, amount: op.amount, _deleted: true }
  }
  return { id: op.id, title: op.title, amount: op.amount }
}

async function runBatch(
  db: DuckDB,
  layout: ReturnType<typeof normalizeStream>,
  records: Record<string, unknown>[],
  options: { mode: WriteMode; deletes: 'remove' | 'mark'; fullRead?: boolean },
) {
  const dest = new DuckDBDestination(db, {})
  const cols = Object.entries(layout.table.columns) as [string, ColumnType][]
  const typer = compileRecordTyper(cols, layout.table.primaryKey ?? [])
  const typed = records.map((record) => {
    const out = typer(record).record
    if (record._deleted === true) out._deleted = true
    return out
  })
  const writer = await dest.openStream(layout, {
    namespace: 'parity',
    mode: options.mode,
    deletes: options.deletes,
    fullRead: options.fullRead ?? options.mode === 'overwrite',
    onShapeChange: 'keep-the-table',
    scheduledSnapshots: { everyDays: 'never', readBy: 'the connector' },
  })
  if (typed.length > 0) await writer.write(typed)
  await dest.commitSource('parity', [writer], null)
  await writer.complete()
}

function normalizeRows(rows: Record<string, unknown>[]) {
  return rows
    .map((row) => ({
      id: Number(row.id),
      title: row.title === null ? null : String(row.title),
      amount: row.amount === null ? null : Number(row.amount),
    }))
    .sort((a, b) => a.id - b.id)
}

const arbOp: fc.Arbitrary<EventOp> = fc.oneof(
  {
    weight: 7,
    arbitrary: fc.record({
      kind: fc.constant('upsert' as const),
      id: fc.integer({ min: 1, max: 6 }),
      title: fc.constantFrom('alpha', 'beta', "o'reilly", '', null),
      amount: fc.oneof(fc.integer({ min: -10, max: 50 }), fc.constant(null)),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('delete' as const),
      id: fc.integer({ min: 1, max: 6 }),
      title: fc.constantFrom('alpha', 'beta', null),
      amount: fc.oneof(fc.integer({ min: 0, max: 10 }), fc.constant(null)),
    }),
  },
)

const arbBatches = fc.array(fc.array(arbOp, { minLength: 1, maxLength: 6 }), {
  minLength: 2,
  maxLength: 4,
})

describe('cross-mode write-mode parity matrix PBT', () => {
  let dbMark: DuckDB
  let dbRemove: DuckDB
  let dbHistory: DuckDB
  let dbOverwrite: DuckDB
  let dbAppend: DuckDB

  beforeAll(async () => {
    ;[dbMark, dbRemove, dbHistory, dbOverwrite, dbAppend] = await Promise.all([
      DuckDB.open(':memory:'),
      DuckDB.open(':memory:'),
      DuckDB.open(':memory:'),
      DuckDB.open(':memory:'),
      DuckDB.open(':memory:'),
    ])
  })

  afterAll(async () => {
    await Promise.all([
      dbMark.close(),
      dbRemove.close(),
      dbHistory.close(),
      dbOverwrite.close(),
      dbAppend.close(),
    ])
  })

  test('merge (mark), merge (remove), and append_history agree on live rows and version invariants', async () => {
    await fc.assert(
      fc.asyncProperty(arbBatches, async (batches) => {
        await Promise.all([
          resetDuckDbSync(dbMark, ['parity']),
          resetDuckDbSync(dbRemove, ['parity']),
          resetDuckDbSync(dbHistory, ['parity']),
        ])
        const expected = new Map<number, ExpectedRow>()
        let prevHistoryCount = 0

        for (const batch of batches) {
          for (const op of batch) {
            expected.set(op.id, {
              id: op.id,
              title: op.title,
              amount: op.amount,
              deleted: op.kind === 'delete',
            })
          }
          const recs = batch.map(toRecord)
          await Promise.all([
            runBatch(dbMark, BASE_LAYOUT, recs, { mode: 'merge', deletes: 'mark' }),
            runBatch(dbRemove, BASE_LAYOUT, recs, { mode: 'merge', deletes: 'remove' }),
            runBatch(dbHistory, BASE_LAYOUT, recs, { mode: 'append_history', deletes: 'mark' }),
          ])

          const expectedLive = [...expected.values()]
            .filter((row) => !row.deleted)
            .map(({ id, title, amount }) => ({ id, title, amount }))
            .sort((a, b) => a.id - b.id)

          const markLive = normalizeRows(
            await dbMark.rows('select id, title, amount from parity.items where not _deleted'),
          )
          const removeLive = normalizeRows(await dbRemove.rows('select id, title, amount from parity.items'))
          const historyCurrent = normalizeRows(
            await dbHistory.rows('select id, title, amount from parity.items__current'),
          )

          expect(markLive).toEqual(expectedLive)
          expect(removeLive).toEqual(expectedLive)
          expect(historyCurrent).toEqual(expectedLive)

          const activeDupes = await dbHistory.rows<{ cnt: number }>(
            'select count(*)::int as cnt from parity.items where _active group by id having count(*) > 1',
          )
          expect(activeDupes).toHaveLength(0)

          const inconsistent = await dbHistory.rows<{ cnt: number }>(
            'select count(*)::int as cnt from parity.items where (_valid_to is null) != _active',
          )
          expect(inconsistent[0]!.cnt).toBe(0)

          const gaps = await dbHistory.rows<{ cnt: number }>(
            `select count(*)::int as cnt from parity.items c
             where _valid_to is not null and not exists (
               select 1 from parity.items n where n.id = c.id and n._valid_from = c._valid_to
             )`,
          )
          expect(gaps[0]!.cnt).toBe(0)

          const [countRow] = await dbHistory.rows<{ cnt: number }>(
            'select count(*)::int as cnt from parity.items',
          )
          expect(countRow!.cnt).toBeGreaterThanOrEqual(prevHistoryCount)
          prevHistoryCount = countRow!.cnt
        }
      }),
      { numRuns: 12 },
    )
  })

  test('overwrite and append satisfy snapshot replacement and monotonic accumulation invariants', async () => {
    const arbUpsertBatches = fc.array(
      fc.array(
        fc.record({
          kind: fc.constant('upsert' as const),
          id: fc.integer({ min: 1, max: 6 }),
          title: fc.constantFrom('a', 'b', null),
          amount: fc.oneof(fc.integer({ min: 1, max: 20 }), fc.constant(null)),
        }),
        { minLength: 1, maxLength: 5 },
      ),
      { minLength: 2, maxLength: 4 },
    )
    await fc.assert(
      fc.asyncProperty(arbUpsertBatches, async (batches) => {
        await Promise.all([resetDuckDbSync(dbOverwrite, ['parity']), resetDuckDbSync(dbAppend, ['parity'])])
        let cumulativeAppend = 0
        for (const batch of batches) {
          const recs = batch.map(toRecord)
          await Promise.all([
            runBatch(dbOverwrite, BASE_LAYOUT, recs, { mode: 'overwrite', deletes: 'remove' }),
            runBatch(dbAppend, BASE_LAYOUT, recs, { mode: 'append', deletes: 'remove' }),
          ])

          const latest = new Map<number, { id: number; title: string | null; amount: number | null }>()
          for (const op of batch) latest.set(op.id, { id: op.id, title: op.title, amount: op.amount })
          const expectedOverwrite = [...latest.values()].sort((a, b) => a.id - b.id)

          const gotOverwrite = normalizeRows(
            await dbOverwrite.rows('select id, title, amount from parity.items'),
          )
          expect(gotOverwrite).toEqual(expectedOverwrite)

          cumulativeAppend += batch.length
          const [appendCount] = await dbAppend.rows<{ cnt: number }>(
            'select count(*)::int as cnt from parity.items',
          )
          expect(appendCount!.cnt).toBe(cumulativeAppend)
        }
      }),
      { numRuns: 12 },
    )
  })

  test('schema-drift column addition succeeds across all 5 write modes', async () => {
    const cases: { db: DuckDB; mode: WriteMode; deletes: 'remove' | 'mark' }[] = [
      { db: dbMark, mode: 'merge', deletes: 'mark' },
      { db: dbRemove, mode: 'merge', deletes: 'remove' },
      { db: dbOverwrite, mode: 'overwrite', deletes: 'remove' },
      { db: dbAppend, mode: 'append', deletes: 'remove' },
      { db: dbHistory, mode: 'append_history', deletes: 'mark' },
    ]
    for (const cfg of cases) {
      await resetDuckDbSync(cfg.db, ['parity'])
      await runBatch(cfg.db, BASE_LAYOUT, [{ id: 1, title: 'v1', amount: 10 }], cfg)
      await runBatch(
        cfg.db,
        EVOLVED_LAYOUT,
        [
          { id: 1, title: 'v1', amount: 10, note: 'added' },
          { id: 2, title: 'v2', amount: 20, note: 'fresh' },
        ],
        cfg,
      )
      const tableName = cfg.mode === 'append_history' ? 'parity.items__current' : 'parity.items'
      const rows = await cfg.db.rows<{ id: bigint; note: string | null }>(
        `select id, note from ${tableName} order by id, note`,
      )
      expect(rows.some((row) => Number(row.id) === 2 && row.note === 'fresh')).toBe(true)
    }
  })

  test('switching between merge, append_history, and overwrite keeps live rows and __current view consistent', async () => {
    await resetDuckDbSync(dbMark, ['parity'])
    await runBatch(dbMark, BASE_LAYOUT, [{ id: 1, title: 'v1', amount: 10 }], {
      mode: 'merge',
      deletes: 'mark',
    })
    await runBatch(
      dbMark,
      BASE_LAYOUT,
      [
        { id: 1, title: 'v2', amount: 20 },
        { id: 2, title: 'two', amount: 30 },
      ],
      { mode: 'append_history', deletes: 'mark', fullRead: true },
    )
    const afterHistory = normalizeRows(
      await dbMark.rows('select id, title, amount from parity.items__current'),
    )
    expect(afterHistory).toEqual([
      { id: 1, title: 'v2', amount: 20 },
      { id: 2, title: 'two', amount: 30 },
    ])
    await runBatch(dbMark, BASE_LAYOUT, [{ id: 2, title: 'two-overwritten', amount: 99 }], {
      mode: 'overwrite',
      deletes: 'remove',
      fullRead: true,
    })
    const afterOverwrite = normalizeRows(await dbMark.rows('select id, title, amount from parity.items'))
    expect(afterOverwrite).toEqual([{ id: 2, title: 'two-overwritten', amount: 99 }])
  })

  test.failing(
    'append_history preserves prior non-key column values on a key-only tombstone like merge (mark)',
    async () => {
      await resetDuckDbSync(dbHistory, ['parity'])
      await runBatch(dbHistory, BASE_LAYOUT, [{ id: 1, title: 'KeepMe', amount: 42 }], {
        mode: 'append_history',
        deletes: 'mark',
      })
      await runBatch(dbHistory, BASE_LAYOUT, [{ id: 1, _deleted: true }], {
        mode: 'append_history',
        deletes: 'mark',
      })
      const [deletedVersion] = await dbHistory.rows<{ title: string | null; amount: bigint | null }>(
        'select title, amount from parity.items where _active and _deleted',
      )
      expect(deletedVersion?.title).toBe('KeepMe')
      expect(Number(deletedVersion?.amount)).toBe(42)
    },
  )
})
