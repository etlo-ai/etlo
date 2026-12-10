import { afterEach, describe, expect, test } from 'bun:test'
import { DuckDB } from '../db/duckdb.ts'
import { QueryRefused, readOnlySelect } from '../query/read-only-select.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import { verifyQueryRewriteWith, type QueryEquivalenceEnv } from './query-equivalence.ts'

const openDbs: DuckDB[] = []

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()
    if (db) await db.close()
  }
})

async function openFixtureDb() {
  const db = await DuckDB.open(':memory:')
  openDbs.push(db)
  await db.write(async (conn) => {
    await conn.run(`
      create schema raw;
      create table raw.events as
      select i::bigint as id,
             timestamp '2025-01-01 00:00:00' + interval (i) minute as created_at,
             'val_' || (i % 50)::varchar as category
      from range(250000) t(i)
      order by created_at;

      create table raw.pair_a (id int, label varchar);
      insert into raw.pair_a values (1, 'a'), (1, 'a');

      create table raw.pair_b (id int, label varchar);
      insert into raw.pair_b values (9, 'z'), (9, 'z');

      create table raw.mult_a (id int, label varchar);
      insert into raw.mult_a values (1, 'a'), (1, 'a'), (2, 'b');

      create table raw.mult_b (id int, label varchar);
      insert into raw.mult_b values (1, 'a'), (2, 'b'), (2, 'b');
    `)
  })
  return db
}

function envFor(db: DuckDB, mask: MaskSecrets = async (texts) => texts): QueryEquivalenceEnv {
  return {
    validateReadOnly: async (sql) => {
      if (sql === '') throw new QueryRefused('The SQL query is empty; provide a single SELECT query.')
      const [known, parsed] = await Promise.all([
        db.tables().then((tables) => tables.map((t) => `${t.schema}.${t.table}`)),
        db.parseSqlAst(sql),
      ])
      const checked = readOnlySelect(parsed, known)
      if (checked.kind === 'refused') throw new QueryRefused(checked.reason)
      try {
        await db.assertSelect(sql)
      } catch (error) {
        throw new QueryRefused(String(error), { cause: error })
      }
    },
    select: (sql, maxRows) => db.select(sql, maxRows),
    explainAnalyzeJson: (sql, timeoutMs) => db.explainAnalyzeJson(sql, timeoutMs),
    mask,
  }
}

describe('verifyQueryRewriteWith', () => {
  test('verifies equivalent reordered queries and reports speedup and rowGroupsSaved', async () => {
    const db = await openFixtureDb()
    const result = await verifyQueryRewriteWith(
      envFor(db),
      "select id, category from raw.events where strftime(created_at, '%Y-%m-%d') >= '2025-06-15' order by id desc",
      "select id, category from raw.events where created_at >= timestamp '2025-06-15 00:00:00' order by id asc",
      { benchmarkRuns: 2 },
    )

    expect(result.equivalent).toBe(true)
    if (!result.equivalent) return
    expect(result.exactChecked).toBe(true)
    expect(result.rowCount).toBeGreaterThan(0)
    expect(result.benchmark.kind).toBe('measured')
    if (result.benchmark.kind !== 'measured') return
    expect(result.benchmark.speedup).not.toBeNull()
    expect(result.benchmark.speedup ?? 0).toBeGreaterThan(0)
    expect(result.benchmark.rowGroupsSaved).toBeGreaterThan(0)
  })

  test('catches adversarial duplicate-pair swap where XOR alone cancels to zero', async () => {
    const db = await openFixtureDb()
    const result = await verifyQueryRewriteWith(
      envFor(db),
      'select id, label from raw.pair_a',
      'select id, label from raw.pair_b',
      { benchmarkRuns: 0 },
    )

    expect(result).toEqual({
      equivalent: false,
      reason: 'rows-differ',
      originalRows: 2,
      candidateRows: 2,
    })
  })

  test('catches adversarial multiplicity shift with identical distinct values and row count', async () => {
    const db = await openFixtureDb()
    const result = await verifyQueryRewriteWith(
      envFor(db),
      'select id, label from raw.mult_a',
      'select id, label from raw.mult_b',
      { benchmarkRuns: 0 },
    )

    expect(result).toEqual({
      equivalent: false,
      reason: 'rows-differ',
      originalRows: 3,
      candidateRows: 3,
    })
  })

  test('distinguishes NULL from empty string', async () => {
    const db = await openFixtureDb()
    const result = await verifyQueryRewriteWith(
      envFor(db),
      'select cast(null as varchar) as label',
      "select ''::varchar as label",
      { benchmarkRuns: 0 },
    )

    expect(result).toEqual({
      equivalent: false,
      reason: 'rows-differ',
      originalRows: 1,
      candidateRows: 1,
    })
  })

  test('detects schema mismatches in column names, counts, and kinds', async () => {
    const db = await openFixtureDb()
    const env = envFor(db)

    const nameDiff = await verifyQueryRewriteWith(
      env,
      'select id from raw.pair_a',
      'select id as item_id from raw.pair_a',
      { benchmarkRuns: 0 },
    )
    expect(nameDiff.equivalent).toBe(false)
    if (!nameDiff.equivalent) expect(nameDiff.reason).toBe('schema-mismatch')

    const kindDiff = await verifyQueryRewriteWith(
      env,
      'select id as val from raw.pair_a',
      'select label as val from raw.pair_a',
      { benchmarkRuns: 0 },
    )
    expect(kindDiff.equivalent).toBe(false)
    if (!kindDiff.equivalent) expect(kindDiff.reason).toBe('schema-mismatch')

    const countDiff = await verifyQueryRewriteWith(
      env,
      'select id from raw.pair_a',
      'select id, label from raw.pair_a',
      { benchmarkRuns: 0 },
    )
    expect(countDiff.equivalent).toBe(false)
    if (!countDiff.equivalent) expect(countDiff.reason).toBe('schema-mismatch')
  })

  test('refuses non-SELECT statements, multi-statements, internal schemas, and forbidden table functions', async () => {
    const db = await openFixtureDb()
    const env = envFor(db)
    const valid = 'select id from raw.pair_a'

    for (const bad of [
      'drop table raw.pair_a',
      'select id from raw.pair_a; select id from raw.pair_b',
      "select * from read_csv('secret.csv')",
      'select * from duckdb_tables()',
      'select * from _sync.stream_state',
      'select * from raw.unknown_table',
    ]) {
      await expect(verifyQueryRewriteWith(env, valid, bad, { benchmarkRuns: 0 })).rejects.toBeInstanceOf(
        QueryRefused,
      )
      await expect(verifyQueryRewriteWith(env, bad, valid, { benchmarkRuns: 0 })).rejects.toBeInstanceOf(
        QueryRefused,
      )
    }
  })

  test('accepts IEEE-754 DOUBLE summation drift while catching real numeric and special-value differences', async () => {
    const db = await openFixtureDb()
    const env = envFor(db)

    const ulpDrift = await verifyQueryRewriteWith(
      env,
      "select 'Support' as category, 23441::bigint as orders, 19745361.05::double as net_revenue",
      "select 'Support' as category, 23441::bigint as orders, 19745361.04999996::double as net_revenue",
      { benchmarkRuns: 0 },
    )
    expect(ulpDrift.equivalent).toBe(true)

    const specialMatch = await verifyQueryRewriteWith(
      env,
      "select k, v from (values (1, null::double), (2, 'nan'::double), (3, 'inf'::double), (4, '-inf'::double), (5, -0.0::double)) t(k, v)",
      "select k, v from (values (5, 0.0::double), (4, '-inf'::double), (3, 'inf'::double), (2, 'nan'::double), (1, null::double)) t(k, v)",
      { benchmarkRuns: 0 },
    )
    expect(specialMatch.equivalent).toBe(true)

    const oneCentOn100M = await verifyQueryRewriteWith(
      env,
      'select 100000000.00::double as rev',
      'select 100000000.01::double as rev',
      { benchmarkRuns: 0 },
    )
    expect(oneCentOn100M).toEqual({
      equivalent: false,
      reason: 'rows-differ',
      originalRows: 1,
      candidateRows: 1,
    })

    const nearZeroDiff = await verifyQueryRewriteWith(
      env,
      'select 0.0::double as rev',
      'select 1e-6::double as rev',
      { benchmarkRuns: 0 },
    )
    expect(nearZeroDiff.equivalent).toBe(false)

    const infSignDiff = await verifyQueryRewriteWith(
      env,
      "select 'inf'::double as v",
      "select '-inf'::double as v",
      { benchmarkRuns: 0 },
    )
    expect(infSignDiff.equivalent).toBe(false)

    const exactIntDiff = await verifyQueryRewriteWith(
      env,
      'select 1000000000000::bigint as n',
      'select 1000000000001::bigint as n',
      { benchmarkRuns: 0 },
    )
    expect(exactIntDiff.equivalent).toBe(false)
  })

  test('fails closed on profile redaction if mask throws', async () => {
    const db = await openFixtureDb()
    const failingEnv = envFor(db, async () => {
      throw new Error('mask failed')
    })

    const result = await verifyQueryRewriteWith(
      failingEnv,
      'select id, label from raw.pair_a',
      'select id, label from raw.pair_a order by id desc',
      { benchmarkRuns: 1 },
    )

    expect(result.equivalent).toBe(true)
    if (!result.equivalent) return
    expect(result.benchmark).toEqual({ kind: 'unavailable' })
  })
})
