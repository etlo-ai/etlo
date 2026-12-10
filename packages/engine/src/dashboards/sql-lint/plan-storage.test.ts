import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { DuckDB } from '../../db/duckdb.ts'
import type { SqlAstStatement } from '../../db/sql-ast.ts'
import type { TableStorageClustering } from '../../db/warehouse-storage.ts'
import type { WidgetDef } from '../../shared/types.ts'
import { AGGREGATE_FNS } from '../../shared/sql-aggregates.ts'
import { buildCatalogIndex, collectSelectContexts, type CatalogIndex, type SqlLintWarning } from './ast.ts'
import { checkPhysicalPlanRules } from './plan-rules.ts'
import {
  checkJoinFanout,
  checkMissingDeletedFilter,
  checkNonSargableTimeWhere,
  checkRowNumberDedup,
  checkUtcTimestampBucket,
  checkWideSelectStar,
} from './rules.ts'
import { checkOrderByDisablesClustering, checkUnclusteredRangeFilter } from './storage-rules.ts'
import {
  checkMissingClock,
  checkSlowJoinPlan,
  checkUnboundedChartRows,
  checkUnboundedTable,
} from './widget-rules.ts'

let db: DuckDB
let cat: CatalogIndex
let storage: Map<string, TableStorageClustering>

function codes(ws: readonly SqlLintWarning[]) {
  return ws.map((w) => w.code)
}

async function parse(sql: string): Promise<SqlAstStatement[]> {
  const res = await db.parseSqlAst(sql)
  if (res.kind !== 'parsed') throw new Error(res.message)
  return res.statements
}

async function explain(sql: string) {
  return await db.explainJson(sql, 5_000)
}

async function utc(sql: string) {
  return codes(checkUtcTimestampBucket(await parse(sql), cat, 'America/New_York', 'm'))
}

async function sarg(sql: string) {
  return codes(checkNonSargableTimeWhere(await parse(sql), cat, 'm', await explain(sql)))
}

async function dedup(sql: string) {
  return codes(checkRowNumberDedup(await parse(sql), cat, 'm', await explain(sql)))
}

async function plan(sql: string) {
  return codes(checkPhysicalPlanRules(await explain(sql), await parse(sql), cat, 'm'))
}

async function clust(sql: string) {
  return codes(checkUnclusteredRangeFilter(await explain(sql), await parse(sql), cat, storage, 'm'))
}

beforeAll(async () => {
  db = await DuckDB.open(':memory:')
  await db.defineLocalTime('America/New_York' as never)
  await db.write(async (conn) => {
    await conn.run(`
      create schema raw;
      create table raw.events as
        select i::bigint as id, (i % 1000)::int as customer_id, (i % 10)::varchar as cat,
               timestamp '2025-01-01 00:00:00' + interval ((i * 7919) % 250000) minute as created_at,
               timestamp '2025-01-01 00:00:00' + interval (i) second as updated_at,
               date '2025-01-01' + interval (i // 1000) day as order_date,
               (i * 1.5)::double as amount, 'val_' || (i % 50)::varchar as label
        from range(250000) t(i);
      create table raw.clustered as
        select i::bigint as id, timestamp '2025-01-01 00:00:00' + interval (i) minute as created_at
        from range(250000) t(i) order by created_at;
      create table raw.customers as
        select i::varchar as id, timestamp '2025-01-01 00:00:00' + interval (i) hour as eff_at,
               'c_' || i::varchar as name
        from range(60000) t(i);
      create table raw.soft_a (id int, _deleted boolean);
      create table raw.soft_b (id int, a_id int, _deleted boolean);
      create table raw.small_dim (id int, label varchar);
      create table raw.wide (c1 int,c2 int,c3 int,c4 int,c5 int,c6 int,c7 int,c8 int,c9 int,c10 int,c11 int,c12 int);
      create table raw.big as
        select (i % 50000)::int as user_id, (i % 5)::varchar as seg,
               (i % 1000)::double as amount, 'val_' || (i % 50)::varchar as label
        from range(2000000) t(i);
      create view raw.huge as select (i%50000)::int user_id,(i%5)::varchar seg,(i%1000)::double amount from range(12000000) t(i);
    `)
  })
  cat = buildCatalogIndex([
    {
      table: 'raw.events',
      rows: 250_000,
      columns: [
        'id BIGINT',
        'customer_id INTEGER',
        'cat VARCHAR',
        'created_at TIMESTAMP',
        'updated_at TIMESTAMP',
        'order_date DATE',
        'amount DOUBLE',
        'label VARCHAR',
      ],
    },
    { table: 'raw.clustered', rows: 250_000, columns: ['id BIGINT', 'created_at TIMESTAMP'] },
    { table: 'raw.customers', rows: 60_000, columns: ['id VARCHAR', 'eff_at TIMESTAMP', 'name VARCHAR'] },
    { table: 'raw.soft_a', rows: 100, columns: ['id INTEGER', '_deleted BOOLEAN'] },
    { table: 'raw.soft_b', rows: 200, columns: ['id INTEGER', 'a_id INTEGER', '_deleted BOOLEAN'] },
    { table: 'raw.small_dim', rows: 10, columns: ['id INTEGER', 'label VARCHAR'] },
    { table: 'raw.wide', rows: 100, columns: Array.from({ length: 12 }, (_, i) => `c${i + 1} INTEGER`) },
    {
      table: 'raw.big',
      rows: 2_000_000,
      columns: ['user_id INT', 'seg VARCHAR', 'amount DOUBLE', 'label VARCHAR'],
    },
  ])
  storage = await db.storageClustering(['raw.events', 'raw.clustered'])
})

afterAll(async () => {
  if (db) await db.close()
})

describe('AST upgrades', () => {
  test('spaced/quoted columns, multi-word types, CTE/subquery aliases, STAR modifiers, SETOP, JOIN ON, CASE, AGGREGATE_FNS', async () => {
    const info = buildCatalogIndex([
      {
        table: 'raw.q',
        rows: 10,
        columns: [
          '"Order Date" TIMESTAMP WITH TIME ZONE',
          'Ship Date DATE',
          'Unit Price DOUBLE PRECISION',
          'Total Amount DECIMAL(18, 2)',
          'Meta STRUCT(a INT, b VARCHAR)[]',
        ],
      },
    ]).byFullName.get('raw.q')
    expect(info?.columnTypes.get('order date')).toBe('TIMESTAMP')
    expect(info?.columnTypes.get('ship date')).toBe('DATE')
    expect(info?.columnTypes.get('unit price')).toBe('OTHER')
    expect(info?.columnTypes.get('total amount')).toBe('OTHER')
    expect(info?.columnTypes.get('meta')).toBe('OTHER')

    for (const sql of [
      "with c(a, ts) as (select 1, created_at from raw.events) select date_trunc('day', ts) from c",
      "select date_trunc('day', ts) from (select 1, created_at from raw.events) s(a, ts)",
      "with loc as (select * rename (updated_at as upd) from raw.events) select date_trunc('day', upd) from loc",
      "with u as (select created_at from raw.events union all select created_at from raw.events union all select created_at from raw.events) select date_trunc('day', created_at) from u",
      "select date_trunc('day', case when amount > 0 then created_at else updated_at end) from raw.events",
    ]) {
      expect(await utc(sql)).toEqual(['utc-timestamp-bucket'])
    }
    expect(
      await utc(
        "with loc as (select * replace (local_time(created_at) as created_at) from raw.events) select date_trunc('day', created_at) from loc",
      ),
    ).toEqual([])

    const joinOn = await parse(
      'select a.id from raw.soft_a a join raw.small_dim d on a.id = (select max(b.id) from raw.soft_b b) where not a._deleted',
    )
    expect(collectSelectContexts(joinOn, cat).length).toBeGreaterThanOrEqual(2)
    expect(codes(checkMissingDeletedFilter(joinOn, cat, 'w'))).toEqual(['missing-deleted-filter'])
    expect(
      AGGREGATE_FNS.has('approx_count_distinct') &&
        AGGREGATE_FNS.has('kahan_sum') &&
        AGGREGATE_FNS.has('corr'),
    ).toBe(true)
  })
})

describe('Core rule upgrades and myth-busted non-FPs', () => {
  test('missing-deleted-filter checks per soft-deleted relation in WHERE/ON only', async () => {
    expect(
      codes(checkMissingDeletedFilter(await parse('select id, _deleted from raw.soft_a'), cat, 'm')),
    ).toEqual(['missing-deleted-filter'])
    const half = checkMissingDeletedFilter(
      await parse(
        'select a.id, b.id from raw.soft_a a join raw.soft_b b on b.a_id = a.id where not a._deleted',
      ),
      cat,
      'm',
    )
    expect(codes(half)).toEqual(['missing-deleted-filter'])
    expect(half[0]?.message).toContain('raw.soft_b')
    expect(half[0]?.message).not.toContain('raw.soft_a')
    expect(
      checkMissingDeletedFilter(
        await parse(
          'select a.id, b.id from raw.soft_a a left join raw.soft_b b on b.a_id = a.id and not b._deleted where not a._deleted',
        ),
        cat,
        'm',
      ),
    ).toEqual([])
  })

  test('utc-timestamp-bucket catches reversed strftime, CAST::date, new fns, timezone(UTC) and skips UTC-invariant calls', async () => {
    for (const sql of [
      "select strftime('%Y-%m', created_at) from raw.events",
      'select cast(created_at as date) from raw.events',
      'select created_at::date from raw.events',
      'select year(created_at) from raw.events',
      "select time_bucket(interval '1 day', created_at) from raw.events",
      "select date_bin(interval '1 hour', created_at, timestamp '2025-01-01') from raw.events",
      "select date_trunc('day', timezone('UTC', created_at)) from raw.events",
    ]) {
      expect(await utc(sql)).toEqual(['utc-timestamp-bucket'])
    }
    for (const sql of [
      'select extract(epoch from created_at) from raw.events',
      "select date_part('epoch', created_at) from raw.events",
      "select date_trunc('second', created_at) from raw.events",
      "select date_trunc('millisecond', created_at) from raw.events",
      "select date_trunc('microsecond', created_at) from raw.events",
    ]) {
      expect(await utc(sql)).toEqual([])
    }
  })

  test('non-sargable-time-where stays silent on DuckDB-folded date_trunc/COALESCE and catches proven zonemap killers', async () => {
    for (const sql of [
      "select id from raw.events where date_trunc('day', created_at) >= timestamp '2025-01-02 00:00:00'",
      "select id from raw.events where date_trunc('month', order_date) = date '2025-02-01'",
      "select id from raw.events where coalesce(created_at, timestamp '2025-01-01 00:00:00') >= timestamp '2025-01-02 00:00:00'",
    ]) {
      expect(await sarg(sql)).toEqual([])
    }
    for (const sql of [
      "select id from raw.events where strftime(order_date, '%Y-%m') = '2025-01'",
      "select id from raw.events where local_time(created_at) >= timestamp '2025-01-02 00:00:00'",
      "select id from raw.events where created_at + interval '1 day' >= timestamp '2025-01-02 00:00:00'",
      "select id from raw.events where order_date - interval '1 day' >= date '2025-01-02'",
      'select id from raw.events where extract(month from created_at) = 1',
      'select id from raw.events where extract(year from created_at) = 2025 and extract(month from created_at) = 1',
      "select id from raw.events where cast(order_date as varchar) like '2025-01%'",
      "select id from raw.events where created_at >= timestamp '2025-01-02 00:00:00' or customer_id = 1",
    ]) {
      expect(await sarg(sql)).toEqual(['non-sargable-time-where'])
    }
  })

  test('wide-select-star catches CTE chains & 3-branch UNION ALL; join-fanout handles GROUP BY ALL & INNER dim-to-fact', async () => {
    expect(
      codes(checkWideSelectStar(await parse('with b as (select * from raw.wide) select * from b'), cat, 'm')),
    ).toEqual(['wide-select-star'])
    expect(
      checkWideSelectStar(
        await parse('with b as (select * exclude (c1, c2) from raw.wide) select * from b'),
        cat,
        'm',
      ),
    ).toEqual([])
    expect(
      codes(
        checkWideSelectStar(
          await parse(
            'select * from raw.wide union all select * from raw.wide union all select * from raw.wide',
          ),
          cat,
          'm',
        ),
      ),
    ).toEqual(['wide-select-star'])

    expect(
      checkJoinFanout(
        await parse(
          'select d.id, count(*) from raw.small_dim d join raw.events e on e.customer_id = d.id group by all',
        ),
        cat,
        250_000,
        'm',
      ),
    ).toEqual([])
    const inner = await parse(
      'select d.label, e.amount from raw.small_dim d inner join raw.events e on e.customer_id = d.id',
    )
    expect(checkJoinFanout(inner, cat, 250_000, 'm')).toEqual([])
    expect(codes(checkJoinFanout(inner, cat, 300_000, 'm'))).toEqual(['join-fanout'])
  })

  test('row-number-dedup stays silent on single-key DuckDB 2.0 late-mat and warns on multi-key, RANK/DENSE_RANK, and post-JOIN dedup', async () => {
    expect(
      await dedup(
        'select customer_id, amount from raw.events qualify row_number() over (partition by customer_id order by created_at desc) = 1',
      ),
    ).toEqual([])
    for (const sql of [
      'select customer_id, amount from raw.events qualify row_number() over (partition by customer_id order by created_at desc, id desc) = 1',
      'select customer_id, amount from raw.events qualify rank() over (partition by customer_id order by created_at desc) = 1',
      'select customer_id, amount from raw.events qualify dense_rank() over (partition by customer_id order by created_at desc) <= 1',
      'select e.customer_id, c.name, e.amount from raw.events e join raw.customers c on e.customer_id::varchar = c.id qualify row_number() over (partition by e.customer_id order by e.created_at desc) = 1',
    ]) {
      expect(await dedup(sql)).toEqual(['row-number-dedup'])
    }
    expect(
      await dedup(
        'with a as (select id, row_number() over (partition by id order by created_at desc) as rn from raw.events), b as (select id, id as rn from raw.small_dim) select a.id from a join b on a.id = b.id where b.rn = 1',
      ),
    ).toEqual([])
  })
})

describe('Widget rule upgrades', () => {
  test('slow-join-plan ignores IE_JOIN, gates by 10^7 pairs, and skips expanded single-row branches', () => {
    const mk = (name: string, c0: string, c1: string, rightOp = 'SEQ_SCAN') =>
      JSON.stringify([
        {
          name,
          children: [
            { name: 'SEQ_SCAN', extra_info: { 'Estimated Cardinality': c0 }, children: [] },
            { name: rightOp, extra_info: { 'Estimated Cardinality': c1 }, children: [] },
          ],
        },
      ])
    expect(checkSlowJoinPlan(JSON.stringify([{ name: 'IE_JOIN', children: [] }]), [], 'w')).toEqual([])
    expect(checkSlowJoinPlan(mk('CROSS_PRODUCT', '100', '200'), [], 'w')).toEqual([])
    expect(codes(checkSlowJoinPlan(mk('NESTED_LOOP_JOIN', '5000', '5000'), [], 'w'))).toEqual([
      'slow-join-plan',
    ])
    expect(checkSlowJoinPlan(mk('CROSS_PRODUCT', '50000', '1', 'TOP_N'), [], 'w')).toEqual([])
    expect(checkSlowJoinPlan(mk('CROSS_PRODUCT', '50000', '1', 'STREAMING_LIMIT'), [], 'w')).toEqual([])
  })

  test('missing-clock, unbounded-table low-card GROUP BY, and unbounded-chart-rows', async () => {
    const kpi: WidgetDef = { id: 'w1', title: 'W', type: 'kpi' }
    const nowStmts = await parse(
      "select count(*) from raw.events where created_at >= now() - interval '1 day'",
    )
    expect(checkMissingClock(nowStmts, cat, { ...kpi, completePeriodsOnly: true }, 'w')).toEqual([])
    for (const sql of [
      'select count(*) from raw.events where created_at <= get_current_timestamp()',
      'select count(*) from raw.events where created_at <= transaction_timestamp()',
      'select count(*) from raw.events where created_at <= localtimestamp',
      "select count(*) from raw.events where order_date >= date 'today'",
      "select count(*) from raw.events where order_date >= date 'yesterday'",
    ]) {
      expect(codes(checkMissingClock(await parse(sql), cat, kpi, 'w'))).toEqual(['missing-clock'])
    }
    expect(
      checkMissingClock(
        await parse(
          'with d as (select order_date as current_date from raw.events) select current_date from d',
        ),
        cat,
        kpi,
        'w',
      ),
    ).toEqual([])

    const lowCard = 'select cat, count(*) as n from raw.events group by cat'
    expect(
      checkUnboundedTable(
        await parse(lowCard),
        cat,
        { id: 't', title: 'T', type: 'table' },
        'w',
        await explain(lowCard),
      ),
    ).toEqual([])
    const scatter: WidgetDef = { id: 's', title: 'S', type: 'scatter' }
    expect(
      codes(checkUnboundedChartRows(await parse('select id, amount from raw.events'), cat, scatter, 'w')),
    ).toEqual(['unbounded-chart-rows'])
    expect(
      checkUnboundedChartRows(
        await parse('select cat, sum(amount) from raw.events group by cat'),
        cat,
        scatter,
        'w',
      ),
    ).toEqual([])
    expect(
      checkUnboundedChartRows(await parse('select id, amount from raw.events limit 500'), cat, scatter, 'w'),
    ).toEqual([])
  })
})

describe('Physical plan and storage rules (DuckDB 2.0.1)', () => {
  test('physical plan rules and myth-busted non-FPs', async () => {
    const rx = 'complex-regex-filter'
    const approx = 'approx-aggregate-candidate'
    const cases: [string, string, boolean][] = [
      [
        'select customer_id, count(*) from (select * from raw.events order by created_at desc) group by 1',
        'unnecessary-subquery-order',
        true,
      ],
      ['select id, created_at from raw.events order by created_at desc', 'unnecessary-subquery-order', false],
      ['select id from raw.events union select id from raw.clustered', 'union-distinct', true],
      ['select id from raw.events union all select id from raw.clustered', 'union-distinct', false],
      [
        'select e.id, c.name from raw.events e join raw.customers c on e.customer_id = c.id',
        'join-key-cast',
        true,
      ],
      [
        'select e.id, arg_max(c.name, c.eff_at) from raw.events e join raw.customers c on e.created_at >= c.eff_at group by e.id',
        'asof-join-candidate',
        true,
      ],
      [
        'select e.id, c.name from raw.events e asof left join raw.customers c on e.created_at >= c.eff_at',
        'asof-join-candidate',
        false,
      ],
      [
        'select distinct e.id from raw.events e join raw.customers c on e.customer_id::varchar = c.id',
        'semi-join-candidate',
        true,
      ],
      [
        'select e.id from raw.events e left join raw.customers c on e.customer_id::varchar = c.id where c.id is null',
        'semi-join-candidate',
        false,
      ],
      ['select count(distinct user_id) from raw.big', approx, false],
      ['select count(distinct user_id) from raw.huge', approx, true],
      ['select median(amount) from raw.huge', approx, true],
      [
        'select seg,count(distinct user_id),quantile_cont(amount,0.5) from raw.huge group by seg',
        approx,
        true,
      ],
      ['select seg,quantile_cont(amount,0.5) from raw.huge group by seg', approx, false],
      ["select user_id from raw.big where regexp_matches(label, '.*val_1.*')", rx, true],
      ["select user_id from raw.big where label ~ 'val_1|val_2'", rx, true],
      ["select user_id from raw.big where label like '%val_1%'", rx, false],
      ["select user_id from raw.big where label ~ 'val_1'", rx, false],
    ]
    for (const [sql, code, expected] of cases) expect((await plan(sql)).includes(code)).toBe(expected)
  })

  test('order-by-disables-clustering and unclustered-range-filter', async () => {
    const bad = await parse('select id, created_at, amount from raw.events order by id desc')
    expect(codes(checkOrderByDisablesClustering(bad, cat, 250_000, 'm'))).toEqual([
      'order-by-disables-clustering',
    ])
    expect(checkOrderByDisablesClustering(bad, cat, 50_000, 'm')).toEqual([])
    expect(
      checkOrderByDisablesClustering(
        await parse('select id, created_at from raw.events order by created_at'),
        cat,
        250_000,
        'm',
      ),
    ).toEqual([])
    expect(
      checkOrderByDisablesClustering(
        await parse('select created_at, id from raw.events order by 1'),
        cat,
        250_000,
        'm',
      ),
    ).toEqual([])

    expect(
      await clust("select id from raw.events where created_at >= timestamp '2025-01-02 00:00:00'"),
    ).toEqual(['unclustered-range-filter'])
    expect(
      await clust("select id from raw.clustered where created_at >= timestamp '2025-01-02 00:00:00'"),
    ).toEqual([])
  })
})
