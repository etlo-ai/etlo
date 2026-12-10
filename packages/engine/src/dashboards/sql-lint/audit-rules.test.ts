import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { DuckDB } from '../../db/duckdb.ts'
import type { SqlAstStatement } from '../../db/sql-ast.ts'
import type { WarehouseTable } from '../../db/warehouse.ts'
import { buildWorkspaceGraph, type WorkspaceDefinitions } from '../../lineage/lineage-graph.ts'
import { buildCatalogIndex, type CatalogEntry, type CatalogIndex } from './ast.ts'
import { checkMissingTableReference, checkRedundantCountDistinct } from './extra-rules.ts'
import { checkUseExistingBaseModel } from './model-graph-rules.ts'
import { checkPhysicalPlanRules } from './plan-rules.ts'
import { lintAdHocSql, lintDashboard, lintModelSql, type SqlLintEnv, type SqlLintWarning } from './index.ts'

let db: DuckDB

function codes(warnings: readonly SqlLintWarning[]): string[] {
  return warnings.map((w) => w.code)
}

async function parse(sql: string): Promise<SqlAstStatement[]> {
  const res = await db.parseSqlAst(sql)
  if (res.kind !== 'parsed') throw new Error(res.message)
  return res.statements
}

function toTables(entries: readonly CatalogEntry[]): WarehouseTable[] {
  return entries.map((entry) => {
    const [schema = 'raw', table = entry.table] = entry.table.split('.')
    return {
      schema,
      table,
      rows: entry.rows ?? 0,
      columns: entry.columns.map((spec) => {
        const [name = spec, t = 'VARCHAR'] = spec.split(' ')
        const upper = t.toUpperCase()
        const kind = upper.startsWith('TIMESTAMP')
          ? 'timestamp'
          : upper === 'DATE'
            ? 'date'
            : upper.includes('INT') || upper.includes('DOUBLE')
              ? 'number'
              : 'string'
        return { name, type: upper, kind }
      }),
    }
  })
}

async function makeGraph(entries: readonly CatalogEntry[], defs: WorkspaceDefinitions) {
  return buildWorkspaceGraph(db, toTables(entries), defs)
}

async function astMap(pairs: readonly (readonly [string, string])[]) {
  const map = new Map<string, SqlAstStatement[]>()
  for (const [k, sql] of pairs) map.set(k, await parse(sql))
  return map
}

function makeEnv(
  entries: readonly CatalogEntry[],
  opts?: {
    graph?: Awaited<ReturnType<typeof makeGraph>> | null
    modelAsts?: ReadonlyMap<string, readonly SqlAstStatement[]>
    explainOverride?: (sql: string) => Promise<string | null>
  },
): SqlLintEnv {
  return {
    parseSqlAst: async (sql) => db.parseSqlAst(sql),
    explainPlanJson: async (sql) => {
      if (opts?.explainOverride) return opts.explainOverride(sql)
      try {
        return await db.explainJson(sql, 5_000)
      } catch {
        return null
      }
    },
    catalog: async () => entries,
    timezone: async () => 'UTC',
    mask: async (texts) => texts,
    projectGraph: async () => opts?.graph ?? null,
    modelAsts: async () => opts?.modelAsts ?? new Map(),
  }
}

beforeAll(async () => {
  db = await DuckDB.open(':memory:')
  await db.write(async (conn) => {
    await conn.run(`
      create schema csv_file;
      create schema demo;
      create schema if not exists models;
      create view csv_file.huge_orders as
        select
          (i % 50000)::int as customer_id,
          (i % 5)::varchar as region,
          date '2024-01-01' + interval ((i % 365)) day as order_date,
          (i % 1000)::double as amount
        from range(12000000) t(i);
      create view csv_file.orders as
        select
          i::bigint as order_id,
          (i % 50000)::int as customer_id,
          (i % 5)::varchar as region,
          date '2024-01-01' + interval ((i % 365)) day as order_date,
          (i % 1000)::double as amount
        from range(2000000) t(i);
      create table demo.deal (id int, stage varchar, amount double);
      create table demo."order" (id int, customer_id int, total double);
      create table demo.story (id int, title varchar);
    `)
  })
})

afterAll(async () => {
  if (db) await db.close()
})

describe('approx-aggregate-candidate precision fixes', () => {
  const entries: CatalogEntry[] = [
    {
      table: 'csv_file.huge_orders',
      rows: 12_000_000,
      columns: ['customer_id INTEGER', 'region VARCHAR', 'order_date DATE', 'amount DOUBLE'],
    },
    {
      table: 'csv_file.orders',
      rows: 2_000_000,
      columns: [
        'order_id BIGINT',
        'customer_id INTEGER',
        'region VARCHAR',
        'order_date DATE',
        'amount DOUBLE',
      ],
    },
  ]
  const cat: CatalogIndex = buildCatalogIndex(entries)

  test('never fires in lintModelSql, stays silent on 2M rows and pre-grouped 2x2M CTEs, fires at 10M+ on widgets/ad-hoc', async () => {
    const env = makeEnv(entries)
    const hugeCountSql =
      'select region, count(distinct customer_id) as n from csv_file.huge_orders group by 1'
    const hugeMedianSql = 'select median(amount) as m from csv_file.huge_orders'
    const twoMillionSql = 'select region, count(distinct customer_id) as n from csv_file.orders group by 1'

    expect(
      codes(await lintModelSql(env, { name: 'customer_rfm', sql: hugeCountSql, builtRows: 5 })),
    ).not.toContain('approx-aggregate-candidate')
    expect(
      codes(await lintModelSql(env, { name: 'median_model', sql: hugeMedianSql, builtRows: 1 })),
    ).not.toContain('approx-aggregate-candidate')

    expect(codes(await lintAdHocSql(env, hugeCountSql))).toContain('approx-aggregate-candidate')
    expect(codes(await lintAdHocSql(env, hugeMedianSql))).toContain('approx-aggregate-candidate')
    expect(
      codes(
        await lintDashboard(env, {
          id: 'd1',
          title: 'D1',
          filters: [],
          blocks: [{ id: 'w1', title: 'W1', type: 'table', sql: hugeCountSql }],
        }),
      ),
    ).toContain('approx-aggregate-candidate')

    expect(codes(await lintAdHocSql(env, twoMillionSql))).not.toContain('approx-aggregate-candidate')

    const twoScanSmallAggPlan = JSON.stringify([
      {
        name: 'PERFECT_HASH_GROUP_BY',
        extra_info: { Aggregates: 'count_star()', 'Estimated Cardinality': '120' },
        children: [
          {
            name: 'HASH_GROUP_BY',
            extra_info: { Aggregates: '', 'Estimated Cardinality': '50000' },
            children: [
              {
                name: 'HASH_JOIN',
                extra_info: { 'Estimated Cardinality': '50000' },
                children: [
                  {
                    name: 'HASH_GROUP_BY',
                    extra_info: { Aggregates: 'min(#1)', 'Estimated Cardinality': '50000' },
                    children: [
                      {
                        name: 'SEQ_SCAN',
                        extra_info: { Table: 'csv_file.huge_orders', 'Estimated Cardinality': '12000000' },
                        children: [],
                      },
                    ],
                  },
                  {
                    name: 'HASH_GROUP_BY',
                    extra_info: { Aggregates: '', 'Estimated Cardinality': '50000' },
                    children: [
                      {
                        name: 'SEQ_SCAN',
                        extra_info: { Table: 'csv_file.huge_orders', 'Estimated Cardinality': '12000000' },
                        children: [],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ])
    expect(
      codes(checkPhysicalPlanRules(twoScanSmallAggPlan, await parse(twoMillionSql), cat, 'w')),
    ).not.toContain('approx-aggregate-candidate')
  })
})

describe('redundant-count-distinct', () => {
  const cat = buildCatalogIndex([])

  async function run(sql: string) {
    return checkRedundantCountDistinct(await parse(sql), cat, 'm')
  }

  test('catches order_customer_cohorts pattern and single-CTE / subquery / DISTINCT variants', async () => {
    const cohortsUsing = `
      with firsts as (
        select customer_id, date_trunc('month', min(order_date)) as cohort_month
        from csv_file.orders
        group by 1
      ),
      activity as (
        select customer_id, date_trunc('month', order_date) as activity_month
        from csv_file.orders
        group by 1, 2
      )
      select f.cohort_month, a.activity_month, count(distinct a.customer_id) as active_customers
      from activity a
      join firsts f using (customer_id)
      group by 1, 2
    `
    const hit = await run(cohortsUsing)
    expect(codes(hit)).toEqual(['redundant-count-distinct'])
    expect(hit[0]?.message).toContain('a.customer_id')
    expect(hit[0]?.fix).toContain('COUNT(*)')

    for (const sql of [
      `with firsts as (select customer_id, min(order_date) as cohort_month from csv_file.orders group by all),
       activity as (select distinct customer_id, date_trunc('month', order_date) as activity_month from csv_file.orders)
       select f.cohort_month, a.activity_month, count(distinct a.customer_id)
       from firsts f join activity a on f.customer_id = a.customer_id
       group by f.cohort_month, a.activity_month`,
      `with g as (select customer_id, region, sum(amount) as s from csv_file.orders group by 1, 2)
       select region, count(distinct customer_id) from g group by region`,
      `select region, count(distinct s.customer_id)
       from (select customer_id, region from csv_file.orders group by 1, 2) s
       group by region`,
      `with u as (select customer_id from csv_file.orders group by 1)
       select count(distinct customer_id) from u`,
    ]) {
      expect(codes(await run(sql))).toEqual(['redundant-count-distinct'])
    }
  })

  test('stays silent when col is not guaranteed unique at the outer grain', async () => {
    for (const sql of [
      `select region, count(distinct customer_id) from csv_file.orders group by region`,
      `with g as (select customer_id, region, order_date from csv_file.orders group by 1, 2, 3)
       select region, count(distinct customer_id) from g group by region`,
      `with firsts as (select customer_id, region, min(order_date) as cohort_month from csv_file.orders group by 1, 2),
       activity as (select customer_id, date_trunc('month', order_date) as activity_month from csv_file.orders group by 1, 2)
       select f.cohort_month, a.activity_month, count(distinct a.customer_id)
       from activity a join firsts f using (customer_id)
       group by 1, 2`,
      `with a as (select customer_id, date_trunc('month', order_date) as activity_month from csv_file.orders group by 1, 2)
       select a.activity_month, count(distinct a.customer_id)
       from a join csv_file.orders o using (customer_id)
       group by 1`,
      `with g as (select customer_id, order_date from csv_file.orders group by 1, 2)
       select date_trunc('month', order_date) as m, count(distinct customer_id) from g group by 1`,
      `with g as (select customer_id, region from csv_file.orders group by 1, 2)
       select count(distinct customer_id) from g`,
    ]) {
      expect(await run(sql)).toEqual([])
    }
  })
})

describe('use-existing-base-model', () => {
  const cols = [
    'order_id BIGINT',
    'customer_id INTEGER',
    'region VARCHAR',
    'order_date DATE',
    'amount DOUBLE',
  ]
  const entries: CatalogEntry[] = [
    { table: 'csv_file.orders', rows: 2_000_000, columns: cols },
    { table: 'csv_file.tiny', rows: 500, columns: ['id INTEGER', 'val DOUBLE'] },
    { table: 'models.orders', rows: 1_950_000, columns: cols },
    { table: 'models.tiny_clean', rows: 500, columns: ['id INTEGER', 'val DOUBLE'] },
    {
      table: 'models.daily_orders',
      rows: 1_800,
      columns: ['day DATE', 'region VARCHAR', 'rev DOUBLE', 'n BIGINT'],
    },
  ]
  const catalog = buildCatalogIndex(entries)
  const baseSql =
    'select order_id, customer_id, region, order_date, amount from csv_file.orders where amount > 0'
  const tinySql = 'select id, val from csv_file.tiny'
  const rollupSql =
    "select date_trunc('day', order_date) as day, region, sum(amount) as rev, count(*) as n from csv_file.orders group by 1, 2"

  test('catches downstream model reading raw table when base model exists, skips self, tiny tables, rollups, and when use-existing-rollup fires', async () => {
    const graph = await makeGraph(entries, {
      models: [
        { name: 'orders', sql: baseSql },
        { name: 'tiny_clean', sql: tinySql },
        { name: 'daily_orders', sql: rollupSql },
      ],
      dashboards: [],
    })
    const modelAsts = await astMap([
      ['orders', baseSql],
      ['tiny_clean', tinySql],
      ['daily_orders', rollupSql],
    ])
    const rfmSql = 'select customer_id, count(*) as n, sum(amount) as spend from csv_file.orders group by 1'

    const hit = checkUseExistingBaseModel({
      statements: await parse(rfmSql),
      catalog,
      graph,
      modelAsts,
      where: 'models.customer_rfm',
      excludeModel: 'customer_rfm',
    })
    expect(codes(hit)).toEqual(['use-existing-base-model'])
    expect(hit[0]?.fix).toContain('models.orders')

    expect(
      checkUseExistingBaseModel({
        statements: await parse(baseSql),
        catalog,
        graph,
        modelAsts,
        where: 'models.orders',
        excludeModel: 'orders',
      }),
    ).toEqual([])

    expect(
      checkUseExistingBaseModel({
        statements: await parse('select id, val from csv_file.tiny'),
        catalog,
        graph,
        modelAsts,
        where: 'models.tiny_other',
        excludeModel: 'tiny_other',
      }),
    ).toEqual([])

    const rollupOnlyGraph = await makeGraph(entries, {
      models: [{ name: 'daily_orders', sql: rollupSql }],
      dashboards: [],
    })
    expect(
      checkUseExistingBaseModel({
        statements: await parse(rfmSql),
        catalog,
        graph: rollupOnlyGraph,
        modelAsts,
        where: 'models.customer_rfm',
        excludeModel: 'customer_rfm',
      }),
    ).toEqual([])

    const env = makeEnv(entries, { graph, modelAsts })
    const rollupQuery =
      "select date_trunc('month', order_date) as m, region, sum(amount) as rev from csv_file.orders group by 1, 2"
    const rollupWarnings = codes(await lintAdHocSql(env, rollupQuery))
    expect(rollupWarnings).toContain('use-existing-rollup')
    expect(rollupWarnings).not.toContain('use-existing-base-model')
  })
})

describe('missing-table-reference', () => {
  const entries: CatalogEntry[] = [
    { table: 'demo.deal', rows: 100, columns: ['id INTEGER', 'stage VARCHAR', 'amount DOUBLE'] },
    { table: 'demo.order', rows: 200, columns: ['id INTEGER', 'customer_id INTEGER', 'total DOUBLE'] },
    { table: 'demo.story', rows: 50, columns: ['id INTEGER', 'title VARCHAR'] },
    { table: 'models.orders', rows: 200, columns: ['id INTEGER'] },
  ]
  const cat = buildCatalogIndex(entries)

  test('catches missing schema and stale singular/plural or typo table refs, stays silent on valid tables and CTEs', async () => {
    const missingSchema = checkMissingTableReference(
      await parse('select * from mtg.printings'),
      cat,
      'models.cards',
    )
    expect(codes(missingSchema)).toEqual(['missing-table-reference'])
    expect(missingSchema[0]?.message).toContain('mtg.printings')
    expect(missingSchema[0]?.message).toContain('mtg')

    const pluralDeal = checkMissingTableReference(await parse('select * from demo.deals'), cat, 'w1')
    expect(codes(pluralDeal)).toEqual(['missing-table-reference'])
    expect(pluralDeal[0]?.fix).toContain('demo.deal')

    const pluralOrder = checkMissingTableReference(await parse('select * from demo.orders'), cat, 'w1')
    expect(codes(pluralOrder)).toEqual(['missing-table-reference'])
    expect(pluralOrder[0]?.fix).toContain('demo.order')

    const pluralStory = checkMissingTableReference(await parse('select * from demo.stories'), cat, 'w1')
    expect(codes(pluralStory)).toEqual(['missing-table-reference'])
    expect(pluralStory[0]?.fix).toContain('demo.story')

    const typo = checkMissingTableReference(await parse('select * from demo.deall'), cat, 'w1')
    expect(codes(typo)).toEqual(['missing-table-reference'])
    expect(typo[0]?.fix).toContain('demo.deal')

    for (const sql of [
      'select id from demo.deal',
      'with deals as (select id from demo.deal) select * from deals',
      'with recursive r as (select 1 as n union all select n + 1 from r where n < 3) select * from r',
      'select * from range(10)',
    ]) {
      expect(checkMissingTableReference(await parse(sql), cat, 'w1')).toEqual([])
    }
    expect(
      checkMissingTableReference(await parse('select * from mtg.printings'), buildCatalogIndex([]), 'w1'),
    ).toEqual([])

    const env = makeEnv(entries, { explainOverride: async () => null })
    const adHocMissing = await lintAdHocSql(env, 'select * from demo.deals')
    expect(codes(adHocMissing)).toContain('missing-table-reference')
    expect(adHocMissing.find((w) => w.code === 'missing-table-reference')?.fix).toContain('demo.deal')

    const modelMissing = await lintModelSql(env, {
      name: 'broken',
      sql: 'select * from mtg.printings',
      builtRows: 0,
    })
    expect(codes(modelMissing)).toContain('missing-table-reference')
  })

  test('unnecessary-subquery-order ignores root ORDER BY above a materialized CTE but flags ORDER BY inside the CTE', async () => {
    const outerOrder = `with c as (select customer_id, amount from csv_file.orders)
      select customer_id, sum(amount) from (select * from c union all select * from c) group by 1 order by 1`
    const innerOrder = `with c as (select customer_id, amount from csv_file.orders order by amount desc)
      select customer_id, sum(amount) from (select * from c union all select * from c) group by 1`
    const orderSensitiveAgg =
      'select customer_id, first(amount) from (select customer_id, amount from csv_file.orders order by amount desc) group by 1'
    const orderSensitiveCte = `with c as (select customer_id, amount from csv_file.orders order by amount desc)
      select customer_id, first(amount) from (select * from c union all select * from c) group by 1`
    const env = makeEnv([
      { table: 'csv_file.orders', rows: 1000, columns: ['customer_id INTEGER', 'amount DOUBLE'] },
    ])
    expect(codes(await lintAdHocSql(env, outerOrder))).not.toContain('unnecessary-subquery-order')
    expect(codes(await lintAdHocSql(env, innerOrder))).toContain('unnecessary-subquery-order')
    expect(codes(await lintAdHocSql(env, orderSensitiveAgg))).not.toContain('unnecessary-subquery-order')
    expect(codes(await lintAdHocSql(env, orderSensitiveCte))).not.toContain('unnecessary-subquery-order')
  })
})
