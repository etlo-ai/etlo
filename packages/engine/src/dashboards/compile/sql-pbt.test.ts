import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { parseDay, UTC } from '@etlo/calendar'
import fc from 'fast-check'
import { DuckDB } from '../../db/duckdb.ts'
import { ident, literal, stripTrailingSemicolons } from '../../db/sql.ts'
import { extractModelColumnReads } from '../../models/column-lineage.ts'
import type { DashboardDef, DashboardFilter } from '../../shared/types.ts'

type TextCondition =
  | { op: 'is' | 'is_not' | 'contains' | 'does_not_contain' | 'starts_with'; value: string }
  | { op: 'is_empty' }
  | { op: 'is_not_empty' }

type NumberCondition =
  | { op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'; value: number }
  | { op: 'between'; min: number | null; max: number | null }
  | { op: 'is_empty' }
  | { op: 'is_not_empty' }
import { isEmptyFilterValue, normalizeFilterValue } from '../filter-values.ts'
import { compileFilters } from '../filters.ts'
import { lintAdHocSql, lintDashboard, type SqlLintEnv } from '../sql-lint/index.ts'
import { comparisonRelationsNamed } from './sql-compile.ts'

const TODAY = parseDay('2026-03-15')!

const TEXT_ROWS = [
  { id: 1, txt: 'Alpha' },
  { id: 2, txt: 'alpha_beta' },
  { id: 3, txt: '100% pure\\path' },
  { id: 4, txt: '' },
  { id: 5, txt: null },
  { id: 6, txt: `O'Reilly "quoted" -- /*` },
  { id: 7, txt: 'café 🚀 日本語' },
  { id: 8, txt: '%_\\' },
] as const

const NUM_ROWS = [
  { id: 1, num: 10 },
  { id: 2, num: 0 },
  { id: 3, num: -5.5 },
  { id: 4, num: 42 },
  { id: 5, num: null },
  { id: 6, num: 1e9 },
  { id: 7, num: -0 },
  { id: 8, num: 10 },
] as const

const LIN_COLUMNS = ['id', 'c1', 'c2', 'c3', 'c4', 'c5'] as const

function stableRowKey(row: Record<string, unknown>): string {
  const keys = Object.keys(row).sort()
  return JSON.stringify(
    keys.map((key) => {
      const value = row[key]
      if (typeof value === 'bigint') return [key, `${value}n`]
      if (value instanceof Date) return [key, value.toISOString()]
      return [key, value]
    }),
  )
}

function multisetEqual(a: Record<string, unknown>[], b: Record<string, unknown>[]): boolean {
  if (a.length !== b.length) return false
  const left = a.map(stableRowKey).sort()
  const right = b.map(stableRowKey).sort()
  return left.every((entry, idx) => entry === right[idx])
}

function matchesText(txt: string | null, cond: TextCondition): boolean {
  if (cond.op === 'is_empty') return txt === null
  if (cond.op === 'is_not_empty') return txt !== null
  if (cond.value === '') return true
  if (cond.op === 'is') return txt !== null && txt === cond.value
  if (cond.op === 'is_not') return txt === null || txt !== cond.value
  if (cond.op === 'contains') return txt !== null && txt.toLowerCase().includes(cond.value.toLowerCase())
  if (cond.op === 'does_not_contain') {
    return txt === null || !txt.toLowerCase().includes(cond.value.toLowerCase())
  }
  return txt !== null && txt.toLowerCase().startsWith(cond.value.toLowerCase())
}

function matchesNumber(num: number | null, cond: NumberCondition): boolean {
  if (cond.op === 'is_empty') return num === null
  if (cond.op === 'is_not_empty') return num !== null
  if (cond.op === 'between') {
    if (cond.min === null && cond.max === null) return true
    if (num === null) return false
    return (cond.min === null || num >= cond.min) && (cond.max === null || num <= cond.max)
  }
  if (cond.op === 'neq') return num === null || num !== cond.value
  if (num === null) return false
  if (cond.op === 'eq') return num === cond.value
  if (cond.op === 'gt') return num > cond.value
  if (cond.op === 'gte') return num >= cond.value
  if (cond.op === 'lt') return num < cond.value
  return num <= cond.value
}

function makeLintEnv(db: DuckDB): SqlLintEnv {
  return {
    parseSqlAst: (sql) => db.parseSqlAst(sql),
    explainPlanJson: async (sql) => {
      try {
        const res = await db.select(`EXPLAIN (FORMAT JSON) ${sql}`, 10)
        const first = res.rows[0]
        return typeof first?.explain_value === 'string' ? first.explain_value : null
      } catch {
        return null
      }
    },
    catalog: async () => [
      {
        table: 'shop.items',
        columns: ['id', 'txt', 'num', 'cat', 'ts'],
        rows: 8,
      },
    ],
    timezone: async () => UTC,
    mask: async (texts) => texts,
  }
}

describe('SQL compiler, filters, linter & column lineage PBT', () => {
  let db: DuckDB

  beforeAll(async () => {
    db = await DuckDB.open(':memory:')
    await db.write(async (conn) => {
      await conn.run(`
        CREATE SCHEMA IF NOT EXISTS shop;
        CREATE TABLE shop.items (id INT, txt VARCHAR, num DOUBLE, cat VARCHAR, ts TIMESTAMP);
        INSERT INTO shop.items VALUES
          (1, 'Alpha', 10.0, 'A', TIMESTAMP '2026-03-01 00:00:00'),
          (2, 'alpha_beta', 0.0, 'B', TIMESTAMP '2026-03-02 12:30:00'),
          (3, '100% pure\\path', -5.5, NULL, TIMESTAMP '2026-03-03 23:59:59'),
          (4, '', 42.0, '', TIMESTAMP '2026-03-04 08:00:00'),
          (5, NULL, NULL, 'null', TIMESTAMP '2026-03-05 15:00:00'),
          (6, 'O''Reilly "quoted" -- /*', 1e9, '(none)', TIMESTAMP '2026-03-06 00:00:00'),
          (7, 'café 🚀 日本語', -0.0, 'C', TIMESTAMP '2026-03-07 10:00:00'),
          (8, '%_\\', 10.0, 'A', TIMESTAMP '2026-03-08 10:00:00');
        CREATE TABLE shop.lin_src (id INT, c1 INT, c2 INT, c3 INT, c4 INT, c5 VARCHAR);
        INSERT INTO shop.lin_src VALUES (1, 10, 20, 30, 40, 'a'), (2, 11, 21, 31, 41, 'b');
      `)
    })
  })

  afterAll(async () => {
    await db.close()
  })

  test('ident() round-trips arbitrary non-NUL identifiers in DuckDB', async () => {
    const arbName = fc.oneof(
      fc.string({ minLength: 1, maxLength: 36 }).filter((s) => !s.includes('\0')),
      fc.constantFrom(
        'select',
        'a"b',
        'a""b',
        'a; DROP TABLE shop.items; --',
        'col/*c*/n',
        'col\n2',
        '🚀日本語',
        '{{f}}',
      ),
    )
    await fc.assert(
      fc.asyncProperty(arbName, async (name) => {
        const res = await db.select(`SELECT 1 AS ${ident(name)}`, 10)
        expect(res.columns[0]?.name).toBe(name)
      }),
      { numRuns: 100 },
    )
  })

  test('literal() round-trips arbitrary non-NUL strings in DuckDB', async () => {
    const arbValue = fc.oneof(
      fc.string({ minLength: 0, maxLength: 48 }).filter((s) => !s.includes('\0')),
      fc.constantFrom("O'Reilly", "''", '\\', 'a\nb', '🚀', '-- comment', '$$dollar$$'),
    )
    await fc.assert(
      fc.asyncProperty(arbValue, async (val) => {
        const res = await db.select(`SELECT ${literal(val)} AS v`, 10)
        expect(res.rows[0]?.v).toBe(val)
      }),
      { numRuns: 100 },
    )
  })

  test('text filter predicates match reference evaluation in DuckDB', async () => {
    const textFilter: DashboardFilter = { id: 'q', label: 'Text', type: 'text' }
    const arbCond: fc.Arbitrary<TextCondition> = fc.oneof(
      fc.record({
        op: fc.constantFrom(
          'is' as const,
          'is_not' as const,
          'contains' as const,
          'does_not_contain' as const,
          'starts_with' as const,
        ),
        value: fc.oneof(
          fc.constantFrom('Alpha', 'alpha', '%', '_', '\\', '%_\\', "O'Reilly", '🚀', 'café', '', '   '),
          fc.string({ minLength: 0, maxLength: 14 }).filter((s) => !s.includes('\0')),
        ),
      }),
      fc.record({ op: fc.constantFrom('is_empty' as const, 'is_not_empty' as const) }),
    )
    await fc.assert(
      fc.asyncProperty(arbCond, async (cond) => {
        const compiled = compileFilters(
          'SELECT id FROM shop.items WHERE true [[AND {{q: txt}}]] ORDER BY id',
          [textFilter],
          { q: cond },
          TODAY,
        )
        const res = await db.select(compiled.sql, 100, compiled.params)
        const got = res.rows.map((row) => Number(row.id))
        const expected = TEXT_ROWS.filter((row) => matchesText(row.txt, cond)).map((row) => row.id)
        expect(got).toEqual(expected)
      }),
      { numRuns: 80 },
    )
  })

  test('number filter predicates match reference evaluation in DuckDB', async () => {
    const numFilter: DashboardFilter = { id: 'n', label: 'Num', type: 'number' }
    const arbFin = fc.oneof(
      fc.constantFrom(0, -0, 10, -5.5, 42, 1e9, -1e9),
      fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true }),
    )
    const arbCond: fc.Arbitrary<NumberCondition> = fc.oneof(
      fc.record({
        op: fc.constantFrom(
          'eq' as const,
          'neq' as const,
          'gt' as const,
          'gte' as const,
          'lt' as const,
          'lte' as const,
        ),
        value: arbFin,
      }),
      fc
        .record({
          op: fc.constant('between' as const),
          min: fc.option(arbFin, { nil: null }),
          max: fc.option(arbFin, { nil: null }),
        })
        .filter((c) => c.min === null || c.max === null || c.min <= c.max),
      fc.record({ op: fc.constantFrom('is_empty' as const, 'is_not_empty' as const) }),
    )
    await fc.assert(
      fc.asyncProperty(arbCond, async (cond) => {
        const compiled = compileFilters(
          'SELECT id FROM shop.items WHERE true [[AND {{n: num}}]] ORDER BY id',
          [numFilter],
          { n: cond },
          TODAY,
        )
        const res = await db.select(compiled.sql, 100, compiled.params)
        const got = res.rows.map((row) => Number(row.id))
        const expected = NUM_ROWS.filter((row) => matchesNumber(row.num, cond)).map((row) => row.id)
        expect(got).toEqual(expected)
      }),
      { numRuns: 80 },
    )
  })

  test('multi-select filter normalize/isEmpty/compileFilters agree on optional blocks', () => {
    const filter: DashboardFilter = {
      id: 'cat',
      label: 'Category',
      type: 'select',
      multiple: true,
      options: ['A', 'B', '', 'null', '(none)'],
    }
    const arbRaw = fc.oneof(
      fc.constant(null),
      fc.constant(''),
      fc.constant([]),
      fc.constant(['']),
      fc.constant([null]),
      fc.constant({ exclude: [''] }),
      fc.array(fc.oneof(fc.constant(null), fc.constant(''), fc.string({ maxLength: 8 })), { maxLength: 4 }),
    )
    fc.assert(
      fc.property(arbRaw, (raw) => {
        let normalized: unknown
        try {
          normalized = normalizeFilterValue(filter, raw)
        } catch {
          return
        }
        const empty = isEmptyFilterValue(filter, normalized as any)
        const compiled = compileFilters(
          'SELECT id FROM shop.items WHERE true [[AND {{cat: cat}}]]',
          [filter],
          { cat: raw as any },
          TODAY,
        )
        expect(empty).toBe(!compiled.sql.includes('AND'))
      }),
      { numRuns: 200 },
    )
  })

  test('SQL linter never throws on arbitrary generated queries or widgets', async () => {
    const env = makeLintEnv(db)
    const arbSql = fc.oneof(
      fc.constantFrom(
        'SELECT * FROM shop.items',
        "SELECT id, date_trunc('day', ts) AS d FROM shop.items WHERE num > 0",
        'WITH c AS (SELECT id, txt FROM shop.items) SELECT count(*) FROM c',
        'SELECT id FROM shop.items WHERE true [[AND {{q: txt}}]]',
        'SELECT 1; SELECT 2',
        'NOT VALID SQL {{{',
        '',
        'SELECT -- comment\n 1 /* nested /* block */ */',
      ),
      fc.string({ minLength: 0, maxLength: 80 }).filter((s) => !s.includes('\0')),
    )
    await fc.assert(
      fc.asyncProperty(arbSql, async (sql) => {
        const adHoc = await lintAdHocSql(env, sql)
        expect(Array.isArray(adHoc)).toBe(true)
        const dashboard: DashboardDef = {
          id: 'pbt',
          title: 'PBT',
          filters: [{ id: 'q', label: 'Q', type: 'text' }],
          blocks: [{ id: 'w1', type: 'table', title: 'W', sql }],
        }
        const dashWarnings = await lintDashboard(env, dashboard)
        expect(Array.isArray(dashWarnings)).toBe(true)
      }),
      { numRuns: 40 },
    )
  })

  test('extractModelColumnReads is sound on non-recursive CTE and projection queries', async () => {
    const linCols = new Map<string, readonly string[]>([['shop.lin_src', LIN_COLUMNS]])
    const arbQuery = fc.tuple(
      fc.subarray(['c1', 'c2', 'c3', 'c4'], { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      fc.boolean(),
    )
    await fc.assert(
      fc.asyncProperty(arbQuery, async ([picked, useCte, filterId]) => {
        const whereClause = filterId ? 'WHERE id = 1' : ''
        const proj = picked.join(', ')
        const sql = useCte
          ? `WITH base AS (SELECT id, ${proj} FROM shop.lin_src ${whereClause}) SELECT ${proj} FROM base`
          : `SELECT ${proj} FROM shop.lin_src ${whereClause}`
        const baseRes = await db.select(sql, 100)
        const reads = await extractModelColumnReads(
          db,
          { name: 'm', sql, sidecar: { kind: 'none' } },
          ['shop.lin_src'],
          linCols,
        )
        if (reads.kind !== 'columns') return
        const readSet = reads.byTable.get('shop.lin_src') ?? new Set()
        for (const col of LIN_COLUMNS) {
          if (readSet.has(col)) continue
          const replacement = col === 'c5' ? `'mutated' AS ${col}` : `999999 AS ${col}`
          const exprs = LIN_COLUMNS.map((c) => (c === col ? replacement : c)).join(', ')
          await db.write((conn) =>
            conn.run(`CREATE OR REPLACE VIEW shop.lin_src_m AS SELECT ${exprs} FROM shop.lin_src`),
          )
          const mutRes = await db.select(sql.replaceAll('shop.lin_src', 'shop.lin_src_m'), 100)
          expect(multisetEqual(baseRes.rows, mutRes.rows)).toBe(true)
        }
      }),
      { numRuns: 25 },
    )
  })

  test.failing('stripTrailingSemicolons handles $$ dollar-quoted strings containing semicolons', async () => {
    const sql = `SELECT $$it's; --$$ AS v;`
    await db.select(sql, 10)
    const stripped = stripTrailingSemicolons(sql).trim()
    await db.select(`SELECT * FROM (\n${stripped}\n) AS _q`, 10)
  })

  test.failing('single-select normalizeFilterValue and compileFilters agree on [""]', () => {
    const filter: DashboardFilter = {
      id: 'cat',
      label: 'Category',
      type: 'select',
      multiple: false,
      options: ['A', 'B', ''],
    }
    const normalized = normalizeFilterValue(filter, [''])
    const empty = isEmptyFilterValue(filter, normalized)
    const compiled = compileFilters(
      'SELECT id FROM shop.items WHERE true [[AND {{cat: cat}}]]',
      [filter],
      { cat: [''] as any },
      TODAY,
    )
    expect(empty).toBe(!compiled.sql.includes('AND'))
  })

  test.failing('compileFilters ignores "-- in" inside SQL line comments before a bare placeholder', () => {
    const filter: DashboardFilter = { id: 'f', label: 'F', type: 'text' }
    const compiled = compileFilters(
      'SELECT id FROM shop.items WHERE txt = -- note in\n{{f}}',
      [filter],
      { f: 'Alpha' },
      TODAY,
    )
    expect(compiled.sql).not.toContain('($p1)')
  })

  test.failing('comparisonRelationsNamed ignores comparison names inside string literals', () => {
    expect(comparisonRelationsNamed(`SELECT 'previous_rows' AS label FROM rows`)).toEqual([])
  })

  test.failing('extractModelColumnReads tracks columns across 2+ hops in recursive CTEs', async () => {
    const linCols = new Map<string, readonly string[]>([['shop.lin_src', LIN_COLUMNS]])
    const sql = `
      WITH RECURSIVE r AS (
        SELECT 0 AS step, c1 AS a, c2 AS b, c3 AS c, c4 AS d FROM shop.lin_src WHERE id = 1
        UNION ALL
        SELECT step + 1, b, c, d, d + 1 FROM r WHERE step < 3
      )
      SELECT step, a FROM r
    `
    const reads = await extractModelColumnReads(
      db,
      { name: 'rec', sql, sidecar: { kind: 'none' } },
      ['shop.lin_src'],
      linCols,
    )
    expect(reads.kind).toBe('columns')
    if (reads.kind !== 'columns') return
    const readSet = reads.byTable.get('shop.lin_src') ?? new Set()
    expect(readSet.has('c3')).toBe(true)
    expect(readSet.has('c4')).toBe(true)
  })
})
