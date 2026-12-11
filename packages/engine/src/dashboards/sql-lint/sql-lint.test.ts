import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef } from '../../shared/types.ts'
import {
  cleanup,
  duckdbOf,
  onceForAllTests,
  openTestEngine,
  owner,
  writeProjectTimezone,
} from '../../testing/harness.ts'
import type { SqlLintWarning } from './index.ts'
import { checkSlowJoinPlan } from './widget-rules.ts'

afterEach(cleanup)

function codes(warnings: readonly SqlLintWarning[]) {
  return warnings.map((warning) => warning.code)
}

async function seedWarehouse() {
  const engine = await openTestEngine({ blank: true, projectTimezone: 'America/New_York' })
  const db = duckdbOf(engine)
  await db.write(async (conn) => {
    await conn.run(`
      create schema raw;
      create table raw.orders (
        id integer,
        customer_id integer,
        created_at timestamp,
        order_date date,
        amount double
      );
      insert into raw.orders
        select i, (i % 10) + 1, timestamp '2025-01-01 00:00:00' + interval (i) hour,
               date '2025-01-01' + interval (i) day, i * 10.0
        from range(1, 61) t(i);

      create table raw.soft_items (
        id integer,
        order_id integer,
        updated_at timestamp,
        _deleted boolean
      );
      insert into raw.soft_items
        select i, (i % 60) + 1, timestamp '2025-01-01 00:00:00' + interval (i) hour, i % 5 = 0
        from range(1, 121) t(i);

      create table raw.soft_items__current (
        id integer,
        order_id integer,
        _deleted boolean
      );
      insert into raw.soft_items__current values (1, 1, false), (2, 2, false);

      create table raw.wide_events (
        c1 int, c2 int, c3 int, c4 int, c5 int, c6 int,
        c7 int, c8 int, c9 int, c10 int, c11 int, c12 int
      );
      insert into raw.wide_events values (1,2,3,4,5,6,7,8,9,10,11,12);

      create table raw.narrow_events (id int, val int);
      insert into raw.narrow_events values (1, 10), (2, 20);

      create table raw.rates (
        id int,
        effective_at timestamp,
        expires_at timestamp,
        rate double
      );
      insert into raw.rates
        select i, timestamp '2025-01-01 00:00:00' + interval (i) hour,
               timestamp '2025-01-01 00:00:00' + interval (i + 5) hour, 1.0 + i * 0.01
        from range(1, 201) t(i);
    `)
  })
  await engine.saveModel(
    owner,
    'orders',
    'select id, customer_id, created_at, order_date, amount from raw.orders',
  )
  await engine.saveModel(owner, 'soft_items', 'select id, order_id, updated_at, _deleted from raw.soft_items')
  await engine.saveModel(
    owner,
    'soft_items__current',
    'select id, order_id, _deleted from raw.soft_items__current',
  )
  await engine.saveModel(
    owner,
    'wide_events',
    'select c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12 from raw.wide_events',
  )
  await engine.saveModel(owner, 'narrow_events', 'select id, val from raw.narrow_events')
  await engine.saveModel(owner, 'rates', 'select id, effective_at, expires_at, rate from raw.rates')
  return engine
}

const sharedWarehouse = onceForAllTests(seedWarehouse)

describe('missing-deleted-filter', () => {
  test('warns when a table carries _deleted and query never references _deleted', async () => {
    const engine = await sharedWarehouse()
    const warnings = await engine.lintModelSql(owner, {
      name: 'all_items',
      sql: 'select id, order_id from models.soft_items',
      builtRows: 120,
    })
    expect(codes(warnings)).toContain('missing-deleted-filter')
    const hit = warnings.find((w) => w.code === 'missing-deleted-filter')
    expect(hit?.where).toBe('models.all_items')
    expect(hit?.fix).toContain('_deleted')
  })

  test('stays silent when query filters _deleted, reads a normal live table, or reads <table>__current', async () => {
    const engine = await sharedWarehouse()
    const filtered = await engine.lintModelSql(owner, {
      name: 'live_items',
      sql: 'select id, order_id from models.soft_items where not _deleted',
      builtRows: 96,
    })
    const liveTable = await engine.lintModelSql(owner, {
      name: 'orders_copy',
      sql: 'select id, amount from models.orders',
      builtRows: 60,
    })
    const currentView = await engine.lintModelSql(owner, {
      name: 'current_items',
      sql: 'select id, order_id from models.soft_items__current',
      builtRows: 2,
    })
    expect(codes(filtered)).not.toContain('missing-deleted-filter')
    expect(codes(liveTable)).not.toContain('missing-deleted-filter')
    expect(codes(currentView)).not.toContain('missing-deleted-filter')
  })
})

describe('utc-timestamp-bucket', () => {
  test('warns on raw TIMESTAMP bucketing/extraction when project timezone is not UTC', async () => {
    const engine = await sharedWarehouse()
    for (const sql of [
      "select date_trunc('day', created_at) as d, count(*) as n from models.orders group by 1",
      'select hour(created_at) as h, count(*) as n from models.orders group by 1',
      'select dayname(created_at) as d, count(*) as n from models.orders group by 1',
      'select dayofweek(created_at) as d, count(*) as n from models.orders group by 1',
      'select extract(hour from created_at) as h, count(*) as n from models.orders group by 1',
      "select date_part('day', created_at) as d, count(*) as n from models.orders group by 1",
      "select strftime(created_at, '%Y-%m') as m, count(*) as n from models.orders group by 1",
    ]) {
      const warnings = await engine.lintModelSql(owner, { name: 'bucketed', sql, builtRows: 10 })
      expect(codes(warnings)).toContain('utc-timestamp-bucket')
    }
  })

  test('stays silent for local_time(...), DATE columns, UTC timezone, and {{grain}}/{{period}} placeholders', async () => {
    const engine = await seedWarehouse()
    const localized = await engine.lintModelSql(owner, {
      name: 'local_days',
      sql: "select date_trunc('day', local_time(created_at)) as d, count(*) as n from models.orders group by 1",
      builtRows: 10,
    })
    const dateCol = await engine.lintModelSql(owner, {
      name: 'date_days',
      sql: "select date_trunc('month', order_date) as m, strftime(order_date, '%Y-%m') as label, count(*) as n from models.orders group by 1, 2",
      builtRows: 10,
    })
    const localizedCte = await engine.lintModelSql(owner, {
      name: 'cte_local',
      sql: "with x as (select local_time(created_at) as ts from models.orders) select date_trunc('day', ts) as d from x",
      builtRows: 60,
    })
    const dashboard: DashboardDef = {
      id: 'd1',
      title: 'D1',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day' },
      ],
      blocks: [
        {
          id: 'series',
          title: 'Orders',
          type: 'line',
          sql: 'select {{grain: created_at}} as bucket, count(*) as n from models.orders where {{period: created_at}} group by 1 order by 1',
        },
      ],
    }
    const widgetWarnings = await engine.lintDashboard(owner, dashboard)
    expect(codes(localized)).not.toContain('utc-timestamp-bucket')
    expect(codes(dateCol)).not.toContain('utc-timestamp-bucket')
    expect(codes(localizedCte)).not.toContain('utc-timestamp-bucket')
    expect(codes(widgetWarnings)).not.toContain('utc-timestamp-bucket')

    await writeProjectTimezone(engine.root, 'UTC')
    const inUtc = await engine.lintModelSql(owner, {
      name: 'utc_days',
      sql: "select date_trunc('day', created_at) as d, count(*) as n from models.orders group by 1",
      builtRows: 10,
    })
    expect(codes(inUtc)).not.toContain('utc-timestamp-bucket')
  })
})

describe('non-sargable-time-where', () => {
  test('warns when WHERE transforms a TIMESTAMP column with CAST/::date/strftime/local_time', async () => {
    const engine = await sharedWarehouse()
    for (const sql of [
      "select id from models.orders where cast(created_at as date) >= '2025-01-01'",
      "select id from models.orders where created_at::date = '2025-01-05'",
      "select id from models.orders where strftime(created_at, '%Y-%m-%d') >= '2025-01-01'",
      "select id from models.orders where local_time(created_at) >= timestamp '2025-01-01 00:00:00'",
      "select id from models.orders where cast(created_at as date) between '2025-01-01' and '2025-01-10'",
    ]) {
      const warnings = await engine.lintModelSql(owner, { name: 'filtered', sql, builtRows: 10 })
      expect(codes(warnings)).toContain('non-sargable-time-where')
    }
  })

  test('stays silent on sargable bounds, DuckDB-folded date_trunc, local_day_start, and DATE columns', async () => {
    const engine = await sharedWarehouse()
    for (const sql of [
      "select id from models.orders where created_at >= timestamp '2025-01-01 00:00:00'",
      "select id from models.orders where created_at >= local_day_start(created_at, '2025-01-01')",
      "select id from models.orders where order_date >= date '2025-01-01'",
      "select id from models.orders where created_at >= date_trunc('day', now())",
      "select id from models.orders where date_trunc('day', created_at) >= timestamp '2025-01-01 00:00:00'",
    ]) {
      const warnings = await engine.lintModelSql(owner, { name: 'sargable', sql, builtRows: 10 })
      expect(codes(warnings)).not.toContain('non-sargable-time-where')
    }
  })
})

describe('wide-select-star', () => {
  test('warns on SELECT * over a table with >= 12 columns and stays silent on narrow or explicit selects', async () => {
    const engine = await sharedWarehouse()
    const wide = await engine.lintModelSql(owner, {
      name: 'all_wide',
      sql: 'select * from models.wide_events',
      builtRows: 1,
    })
    const narrow = await engine.lintModelSql(owner, {
      name: 'all_narrow',
      sql: 'select * from models.narrow_events',
      builtRows: 2,
    })
    const explicit = await engine.lintModelSql(owner, {
      name: 'picked_wide',
      sql: 'select c1, c2 from models.wide_events',
      builtRows: 1,
    })
    const cteStar = await engine.lintModelSql(owner, {
      name: 'cte_wide',
      sql: 'with slim as (select c1, c2 from models.wide_events) select * from slim',
      builtRows: 1,
    })
    expect(codes(wide)).toContain('wide-select-star')
    expect(codes(narrow)).not.toContain('wide-select-star')
    expect(codes(explicit)).not.toContain('wide-select-star')
    expect(codes(cteStar)).not.toContain('wide-select-star')
  })
})

describe('join-fanout', () => {
  test('warns when unaggregated JOIN produces more rows than driving left table', async () => {
    const engine = await sharedWarehouse()
    const fanned = await engine.lintModelSql(owner, {
      name: 'orders_with_items',
      sql: 'select o.id, i.id as item_id from models.orders o left join models.soft_items i on i.order_id = o.id and not i._deleted',
      builtRows: 96,
    })
    expect(codes(fanned)).toContain('join-fanout')
  })

  test('stays silent when row count does not grow or query has GROUP BY', async () => {
    const engine = await sharedWarehouse()
    const oneToOne = await engine.lintModelSql(owner, {
      name: 'orders_exact',
      sql: 'select o.id, r.rate from models.orders o left join models.rates r on r.id = o.id',
      builtRows: 60,
    })
    const grouped = await engine.lintModelSql(owner, {
      name: 'orders_grouped',
      sql: 'select o.id, count(i.id) as n from models.orders o left join models.soft_items i on i.order_id = o.id and not i._deleted group by 1',
      builtRows: 60,
    })
    expect(codes(oneToOne)).not.toContain('join-fanout')
    expect(codes(grouped)).not.toContain('join-fanout')
  })
})

describe('slow-join-plan', () => {
  test('warns on large quadratic joins (>= 10^7 pairs) and stays silent on small joins, HASH_JOIN, ASOF, IE_JOIN, and scalar CROSS JOIN', async () => {
    const engine = await sharedWarehouse()
    const largeCross = await engine.lintModelSql(owner, {
      name: 'large_cross',
      sql: 'select a.i, b.i as j from range(4000) a(i) cross join range(4000) b(i)',
      builtRows: 16_000_000,
    })
    const smallCross = await engine.lintModelSql(owner, {
      name: 'small_cross',
      sql: 'select o.id, r.id as rid from models.orders o cross join models.rates r',
      builtRows: 12_000,
    })
    const hash = await engine.lintModelSql(owner, {
      name: 'hash_join',
      sql: 'select o.id, r.rate from models.orders o join models.rates r on o.id = r.id',
      builtRows: 60,
    })
    const asof = await engine.lintModelSql(owner, {
      name: 'asof_join',
      sql: 'select o.id, r.rate from models.orders o asof left join models.rates r on o.created_at >= r.effective_at',
      builtRows: 60,
    })
    const asofDerived = await engine.lintModelSql(owner, {
      name: 'asof_derived_join',
      sql: 'select e.id, r.rate from models.narrow_events e asof left join (select id, max(rate) as rate from models.rates where id <= 5 group by 1) r on e.id >= r.id',
      builtRows: 2,
    })
    const scalarCross = await engine.lintModelSql(owner, {
      name: 'share_of_total',
      sql: 'with tot as (select sum(amount) as total from models.orders) select o.id, o.amount / tot.total as share from models.orders o cross join tot',
      builtRows: 60,
    })
    const scalarCteCross = await engine.lintModelSql(owner, {
      name: 'share_of_total_mat',
      sql: 'with tot as materialized (select sum(amount) as total from models.orders) select o.id, o.amount / tot.total as share from models.orders o cross join tot union all select o.id, o.amount / tot.total as share from models.orders o cross join tot',
      builtRows: 120,
    })
    expect(codes(largeCross)).toContain('slow-join-plan')
    expect(codes(smallCross)).not.toContain('slow-join-plan')
    expect(codes(hash)).not.toContain('slow-join-plan')
    expect(codes(asof)).not.toContain('slow-join-plan')
    expect(codes(asofDerived)).not.toContain('slow-join-plan')
    expect(codes(scalarCross)).not.toContain('slow-join-plan')
    expect(codes(scalarCteCross)).not.toContain('slow-join-plan')

    const largeBnlj = JSON.stringify([
      {
        name: 'BLOCKWISE_NL_JOIN',
        children: [
          { name: 'SEQ_SCAN', extra_info: { 'Estimated Cardinality': '5000' }, children: [] },
          { name: 'SEQ_SCAN', extra_info: { 'Estimated Cardinality': '5000' }, children: [] },
        ],
      },
    ])
    const bnljWarnings = checkSlowJoinPlan(largeBnlj, [], 'models.bnlj')
    expect(codes(bnljWarnings)).toEqual(['slow-join-plan'])
    expect(bnljWarnings[0]?.fix).toContain('ASOF JOIN')

    const iePlan = JSON.stringify([
      {
        name: 'IE_JOIN',
        children: [
          { name: 'SEQ_SCAN', extra_info: { 'Estimated Cardinality': '5000' }, children: [] },
          { name: 'SEQ_SCAN', extra_info: { 'Estimated Cardinality': '5000' }, children: [] },
        ],
      },
    ])
    expect(checkSlowJoinPlan(iePlan, [], 'models.ie_range')).toEqual([])
  })
})

describe('row-number-dedup', () => {
  test('warns on multi-key ROW_NUMBER() = 1, RANK() = 1, and post-JOIN dedup; stays silent on single-key late-mat, top-N, and arg_max_null', async () => {
    const engine = await sharedWarehouse()
    const multiKeyQualify = await engine.lintModelSql(owner, {
      name: 'latest_q_multi',
      sql: 'select customer_id, amount from models.orders qualify row_number() over (partition by customer_id order by created_at desc, id desc) = 1',
      builtRows: 10,
    })
    const rankQualify = await engine.lintModelSql(owner, {
      name: 'latest_rank',
      sql: 'select customer_id, amount from models.orders qualify rank() over (partition by customer_id order by created_at desc) = 1',
      builtRows: 10,
    })
    const multiKeyCte = await engine.lintModelSql(owner, {
      name: 'latest_cte',
      sql: 'with r as (select customer_id, amount, row_number() over (partition by customer_id order by created_at desc, id desc) as rn from models.orders) select customer_id, amount from r where rn = 1',
      builtRows: 10,
    })
    const multiKeySub = await engine.lintModelSql(owner, {
      name: 'latest_sub',
      sql: 'select customer_id, amount from (select customer_id, amount, row_number() over (partition by customer_id order by created_at asc, id asc) as rn from models.orders) s where 1 = s.rn',
      builtRows: 10,
    })
    const postJoin = await engine.lintModelSql(owner, {
      name: 'latest_post_join',
      sql: 'select o.customer_id, o.amount, r.rate from models.orders o join models.rates r on r.id = o.id qualify row_number() over (partition by o.customer_id order by o.created_at desc) = 1',
      builtRows: 10,
    })
    const singleKeyLateMat = await engine.lintModelSql(owner, {
      name: 'latest_single',
      sql: 'select customer_id, amount from models.orders qualify row_number() over (partition by customer_id order by created_at desc) = 1',
      builtRows: 10,
    })
    const top3 = await engine.lintModelSql(owner, {
      name: 'top3',
      sql: 'select customer_id, amount from models.orders qualify row_number() over (partition by customer_id order by amount desc) <= 3',
      builtRows: 30,
    })
    const argMax = await engine.lintModelSql(owner, {
      name: 'latest_fast',
      sql: 'select customer_id, arg_max_null(amount, created_at) as latest_amount from models.orders group by 1',
      builtRows: 10,
    })
    expect(codes(multiKeyQualify)).toContain('row-number-dedup')
    expect(codes(rankQualify)).toContain('row-number-dedup')
    expect(codes(multiKeyCte)).toContain('row-number-dedup')
    expect(codes(multiKeySub)).toContain('row-number-dedup')
    expect(codes(postJoin)).toContain('row-number-dedup')
    expect(codes(singleKeyLateMat)).not.toContain('row-number-dedup')
    expect(codes(top3)).not.toContain('row-number-dedup')
    expect(codes(argMax)).not.toContain('row-number-dedup')
  })

  test('unbounded-chart-rows uses the DuckDB plan so wrapped and CTE grouped queries stay silent while raw joins warn', async () => {
    const engine = await openTestEngine({ blank: true })
    await duckdbOf(engine).write(async (conn) => {
      await conn.run(
        `create schema raw;
         create table raw.big as
         select i::bigint as id, 'c' || (i % 10)::varchar as cat, (i % 100)::double as amount
         from range(6000) t(i);`,
      )
    })
    await engine.saveModel(owner, 'big', 'select id, cat, amount from raw.big')
    const warnings = await engine.lintDashboard(owner, {
      id: 'charts',
      title: 'Charts',
      filters: [],
      blocks: [
        {
          id: 'wrapped',
          title: 'Wrapped',
          type: 'scatter',
          sql: 'select * from (select cat, sum(amount) as rev from models.big group by all) order by cat',
        },
        {
          id: 'cte_grouped',
          title: 'CTE',
          type: 'bar',
          sql: 'with a as (select cat, sum(amount) as rev from models.big group by all) select * from a order by rev desc',
        },
        {
          id: 'raw_scan',
          title: 'Raw',
          type: 'scatter',
          sql: 'select id, amount from models.big',
        },
        {
          id: 'raw_join_agg',
          title: 'Raw join',
          type: 'scatter',
          sql: 'with a as (select cat, sum(amount) as rev from models.big group by cat) select b.id, a.rev from models.big b join a using (cat)',
        },
      ],
    })
    const chartWarns = warnings
      .filter((w) => w.code === 'unbounded-chart-rows')
      .map((w) => w.where)
      .sort()
    expect(chartWarns).toEqual(['widget:raw_join_agg', 'widget:raw_scan'])
  })
})
