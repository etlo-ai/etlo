import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef, DashboardFilter, WidgetDef } from '../shared/types.ts'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'

afterEach(cleanup)

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
]

async function ordersEngine() {
  const engine = await openTestEngine({ blank: true })
  await engine.saveModel(
    owner,
    'orders',
    `select * from (values
      (1, timestamp '2026-01-10 10:00:00', 100, 'pro', 'EMEA', null, 'us'),
      (2, timestamp '2026-02-15 10:00:00', 200, 'starter', 'US', 'web', 'de'),
      (3, timestamp '2026-03-20 10:00:00', 300, 'enterprise', 'APAC', 'partner', 'fr')
    ) as t(id, created_at, amount, plan, region, channel, country)`,
  )
  return engine
}

async function saveWidget(
  engine: Awaited<ReturnType<typeof ordersEngine>>,
  widget: WidgetDef,
  filters: DashboardFilter[] = FILTERS,
) {
  const dashboard: DashboardDef = { id: 'check', title: 'Check', filters, blocks: [widget] }
  return engine.saveDashboard(owner, dashboard)
}

function errorOf(saved: Awaited<ReturnType<typeof saveWidget>>): string {
  expect(saved.result.saved).toBe(false)
  if (saved.result.saved) throw new Error('expected save to fail')
  return saved.result.errors.map((e) => e.error).join('\n')
}

describe('save checks for breakdown declarations', () => {
  test('refuses breakdown not in breakdowns, empty list, duplicates, over 12 entries, and non-plain identifiers', async () => {
    const engine = await ordersEngine()
    const baseSql =
      'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from models.orders group by all order by 1'

    const missingDefault = await saveWidget(
      engine,
      w('a', 'bar', {
        sql: baseSql,
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'plan' }],
        breakdown: 'region',
      }),
    )
    expect(errorOf(missingDefault)).toMatch(/not in breakdowns/i)

    const emptyList = await saveWidget(
      engine,
      w('a', 'bar', { sql: baseSql, x: 'bucket', y: 'revenue', series: 'split', breakdowns: [] }),
    )
    expect(errorOf(emptyList)).toMatch(/empty/i)

    const duplicate = await saveWidget(
      engine,
      w('a', 'bar', {
        sql: baseSql,
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'plan' }, { column: 'Plan' }],
      }),
    )
    expect(errorOf(duplicate)).toMatch(/more than once/i)

    const thirteen = Array.from({ length: 13 }, (_, i) => ({ column: `col_${i}` }))
    const tooMany = await saveWidget(
      engine,
      w('a', 'bar', { sql: baseSql, x: 'bucket', y: 'revenue', series: 'split', breakdowns: thirteen }),
    )
    expect(errorOf(tooMany)).toMatch(/12/)

    for (const bad of ['orders.plan', 'upper(plan)', '"plan"', 'plan; drop table x', '1plan', '']) {
      const result = await saveWidget(
        engine,
        w('a', 'bar', {
          sql: baseSql,
          x: 'bucket',
          y: 'revenue',
          series: 'split',
          breakdowns: [{ column: bad }],
        }),
      )
      expect(errorOf(result)).toMatch(/plain column name/i)
    }
  })

  test('refuses mismatches between breakdowns, {{breakdown}} and series, and filter named breakdown', async () => {
    const engine = await ordersEngine()
    const noPlaceholder = await saveWidget(
      engine,
      w('a', 'bar', {
        sql: 'select {{grain: created_at}} as bucket, plan as split, sum(amount) as revenue from models.orders group by all',
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'plan' }],
      }),
    )
    expect(errorOf(noPlaceholder)).toContain('{{breakdown}}')

    const noList = await saveWidget(
      engine,
      w('a', 'bar', {
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from models.orders group by all',
        x: 'bucket',
        y: 'revenue',
        series: 'split',
      }),
    )
    expect(errorOf(noList)).toMatch(/breakdowns list/i)

    const noSeries = await saveWidget(
      engine,
      w('a', 'bar', {
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from models.orders group by all',
        x: 'bucket',
        y: 'revenue',
        breakdowns: [{ column: 'plan' }],
      }),
    )
    expect(errorOf(noSeries)).toMatch(/series/i)

    const withBreakdownFilter: DashboardFilter[] = [
      ...FILTERS,
      { id: 'breakdown', label: 'Breakdown', type: 'select', options: ['pro', 'starter'], default: 'pro' },
    ]
    const conflict = await saveWidget(
      engine,
      w('a', 'bar', {
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from models.orders group by all',
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'plan' }],
      }),
      withBreakdownFilter,
    )
    expect(errorOf(conflict)).toMatch(/rename.*filter/i)

    const legacyFilterWidget = await saveWidget(
      engine,
      w('legacy', 'kpi', {
        sql: 'select sum(amount) as value from models.orders where plan = {{breakdown}}',
      }),
      withBreakdownFilter,
    )
    expect(legacyFilterWidget.result.saved).toBe(true)
  })

  test('refuses when any declared breakdown fails to run, while allowing high-cardinality breakdowns', async () => {
    const engine = await ordersEngine()
    const badBreakdown = await saveWidget(
      engine,
      w('a', 'bar', {
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from models.orders group by all order by 1',
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'plan' }, { column: 'missing_column' }],
        breakdown: 'plan',
      }),
    )
    expect(errorOf(badBreakdown)).toContain('missing_column')

    await engine.saveModel(
      owner,
      'many_customers',
      `select i as id, timestamp '2026-01-01 00:00:00' as created_at, i * 10 as amount, 'cust_' || i as customer, 'pro' as plan
       from range(1, 21) t(i)`,
    )
    const highCard = await saveWidget(
      engine,
      w('hc', 'bar', {
        rows: 'select id, created_at, amount, plan, customer from models.many_customers',
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1',
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'plan' }, { column: 'customer' }],
        breakdown: 'plan',
      }),
    )
    expect(highCard.result.saved).toBe(true)
  })
})

describe('save checks for widget rows', () => {
  test('refuses rows that is not one SELECT or is unused by the query', async () => {
    const engine = await ordersEngine()

    const multi = await saveWidget(
      engine,
      w('a', 'kpi', {
        rows: 'select amount from models.orders; select 1 as amount',
        sql: 'select sum(amount) as value from rows',
      }),
    )
    expect(errorOf(multi)).toMatch(/one select|one statement/i)

    const nonSelect = await saveWidget(
      engine,
      w('a', 'kpi', {
        rows: 'drop table models.orders',
        sql: 'select sum(amount) as value from rows',
      }),
    )
    expect(errorOf(nonSelect)).toMatch(/select/i)

    const unused = await saveWidget(
      engine,
      w('a', 'kpi', {
        rows: 'select id, amount from models.orders',
        sql: 'select sum(amount) as value from models.orders',
      }),
    )
    expect(errorOf(unused)).toMatch(/read.*rows|from rows/i)

    const shadowed = await saveWidget(
      engine,
      w('a', 'kpi', {
        rows: 'select id, amount from models.orders',
        sql: 'with rows as (select 1 as amount) select sum(amount) as value from rows',
      }),
    )
    expect(errorOf(shadowed)).toMatch(/read.*rows|from rows/i)
  })

  test('accepts a query that reads a comparison relation, and refuses it where the rows read no period', async () => {
    const engine = await ordersEngine()
    const sql =
      'select (select sum(amount) from rows) as value, (select sum(amount) from previous_rows) as previous'

    const readsPeriod = await saveWidget(
      engine,
      w('a', 'kpi', { rows: 'select id, amount from models.orders where {{period: created_at}}', sql }),
    )
    expect(readsPeriod.result.saved).toBe(true)

    const noPeriod = await saveWidget(
      engine,
      w('a', 'kpi', { rows: 'select id, amount from models.orders', sql }),
    )
    expect(errorOf(noPeriod)).toContain(
      'sql reads previous_rows, but rows reads no period, so there is no comparison period',
    )
  })

  test('refuses when a breakdown, grain, or non-bucket/non-breakdown grouping column is missing from rows', async () => {
    const engine = await ordersEngine()

    const missingBreakdownCol = await saveWidget(
      engine,
      w('a', 'bar', {
        rows: 'select id, created_at, amount, plan from models.orders',
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all',
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'plan' }, { column: 'region' }],
        breakdown: 'plan',
      }),
    )
    expect(errorOf(missingBreakdownCol)).toContain('region')

    const missingGrainCol = await saveWidget(
      engine,
      w('a', 'bar', {
        rows: 'select id, amount, region from models.orders',
        sql: 'select {{grain: o.created_at}} as bucket, sum(r.amount) as revenue from rows r join models.orders o on o.id = r.id group by 1',
        x: 'bucket',
        y: 'revenue',
      }),
    )
    expect(errorOf(missingGrainCol)).toContain('created_at')

    const missingCategoryX = await saveWidget(
      engine,
      w('a', 'bar', {
        rows: 'select id, amount, region from models.orders',
        sql: 'select upper(region) as label, sum(amount) as revenue from rows group by 1',
        x: 'label',
        y: 'revenue',
      }),
    )
    expect(errorOf(missingCategoryX)).toContain('label')

    const missingAuthoredSeries = await saveWidget(
      engine,
      w('a', 'pivot', {
        rows: 'select id, region, amount from models.orders',
        sql: "select region, 'all' as segment, sum(amount) as revenue from rows group by 1, 2",
        x: 'region',
        series: 'segment',
        y: 'revenue',
      }),
    )
    expect(errorOf(missingAuthoredSeries)).toContain('segment')
  })

  test('refuses a chart that states rows and names no x, which would have no rows behind any point', async () => {
    const engine = await ordersEngine()
    const noX = await saveWidget(
      engine,
      w('a', 'bar', {
        rows: 'select id, amount, region from models.orders',
        sql: 'select region, sum(amount) as revenue from rows group by 1 order by 1',
        y: 'revenue',
      }),
    )
    expect(errorOf(noX)).toBe(
      'rows is declared, but the widget names no x, so a point has no rows behind it; set x to the column the chart groups by',
    )
  })

  test('refuses when the first non-null/non-zero point cannot be narrowed back to rows', async () => {
    const engine = await ordersEngine()

    const transformedX = await saveWidget(
      engine,
      w('a', 'bar', {
        rows: 'select id, country, amount from models.orders',
        sql: 'select upper(country) as country, sum(amount) as revenue from rows group by 1 order by 1',
        x: 'country',
        y: 'revenue',
      }),
    )
    expect(errorOf(transformedX)).toMatch(/no rows|matches no rows|narrow/i)

    const transformedBreakdown = await saveWidget(
      engine,
      w('a', 'bar', {
        rows: 'select id, created_at, country, amount from models.orders',
        sql: 'select {{grain: created_at}} as bucket, upper({{breakdown}}) as split, sum(amount) as revenue from rows group by all order by 1',
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'country' }],
      }),
    )
    expect(errorOf(transformedBreakdown)).toMatch(/no rows|matches no rows|narrow/i)

    const shiftedBucket = await saveWidget(
      engine,
      w('a', 'line', {
        rows: 'select id, created_at, amount from models.orders',
        sql: 'select {{grain: created_at}} + interval 1 day as bucket, sum(amount) as revenue from rows group by 1 order by 1',
        x: 'bucket',
        y: 'revenue',
      }),
    )
    expect(errorOf(shiftedBucket)).toMatch(/no rows|matches no rows|narrow/i)
  })

  test('accepts null breakdown values, empty data, ratio widgets without rows, and plain dashboards', async () => {
    const engine = await ordersEngine()

    const withNulls = await saveWidget(
      engine,
      w('by_channel', 'bar', {
        rows: 'select id, created_at, amount, channel, plan from models.orders where {{period: created_at}}',
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1, 2 nulls first',
        x: 'bucket',
        y: 'revenue',
        series: 'split',
        breakdowns: [{ column: 'channel' }, { column: 'plan' }],
        breakdown: 'channel',
      }),
    )
    expect(withNulls.result.saved).toBe(true)

    const emptyRows = await saveWidget(
      engine,
      w('empty', 'bar', {
        rows: 'select id, created_at, amount, region from models.orders where 1 = 0',
        sql: 'select region, sum(amount) as revenue from rows group by 1',
        x: 'region',
        y: 'revenue',
      }),
    )
    expect(emptyRows.result.saved).toBe(true)

    const ratioNoRows = await saveWidget(
      engine,
      w('ratio', 'bar', {
        sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, count(*) * 1.0 / nullif(sum(amount), 0) as ratio from models.orders group by all order by 1',
        x: 'bucket',
        y: 'ratio',
        series: 'split',
        breakdowns: [{ column: 'plan' }, { column: 'region' }],
      }),
    )
    expect(ratioNoRows.result.saved).toBe(true)

    const plain = await saveWidget(
      engine,
      w('plain', 'bar', {
        sql: 'select region, sum(amount) as revenue from models.orders group by 1 order by 1',
        x: 'region',
        y: 'revenue',
      }),
    )
    expect(plain.result.saved).toBe(true)
  })

  test('checks cached widgets on re-save, boolean grouping columns, KPI sparklines, and draft problems', async () => {
    const engine = await ordersEngine()
    const valid = w('rev', 'bar', {
      rows: 'select id, created_at, amount, plan, country from models.orders',
      sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1',
      x: 'bucket',
      y: 'revenue',
      series: 'split',
      breakdowns: [{ column: 'plan' }],
      breakdown: 'plan',
    })
    expect((await saveWidget(engine, valid)).result.saved).toBe(true)

    const addedBadBreakdown = await saveWidget(engine, {
      ...valid,
      breakdowns: [{ column: 'plan' }, { column: 'no_such_col' }],
    })
    expect(errorOf(addedBadBreakdown)).toContain('no_such_col')

    const kpiShifted = await saveWidget(
      engine,
      w('k', 'kpi', {
        rows: 'select id, created_at, amount from models.orders',
        sql: 'select {{grain: created_at}} + interval 1 day as bucket, sum(amount) as value from rows group by 1 order by 1',
      }),
    )
    expect(errorOf(kpiShifted)).toMatch(/no rows|matches no rows|narrow/i)

    await engine.saveModel(
      owner,
      'flags',
      `select * from (values (1, true, 100), (2, false, 50)) as t(id, is_paid, amount)`,
    )
    const boolGrouped = await saveWidget(
      engine,
      w('paid', 'bar', {
        rows: 'select id, is_paid, amount from models.flags',
        sql: 'select is_paid, sum(amount) as total from rows group by 1 order by 1',
        x: 'is_paid',
        y: 'total',
      }),
    )
    expect(boolGrouped.result.saved).toBe(true)

    const edited = await engine.editDashboardDraft(owner, 'check', {
      kind: 'update',
      id: 'paid',
      set: {
        rows: 'select id, country, amount from models.orders',
        sql: 'select upper(country) as country, sum(amount) as revenue from rows group by 1',
        x: 'country',
        y: 'revenue',
      },
    })
    expect(edited.applied).toBe(false)
    if (!edited.applied) {
      expect(edited.errors[0]!.error).toMatch(/no rows|matches no rows|narrow/i)
    }
  })

  test('probes the bucket predicate and grain column for a 1-row {{grain}} KPI at save time', async () => {
    const engine = await openTestEngine({ blank: true, clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'one_month_orders',
      `select * from (values
        (1, timestamp '2026-02-10 10:00:00', 100),
        (2, timestamp '2026-02-20 14:00:00', 250)
      ) as t(id, created_at, amount)`,
    )
    const rows = 'select id, created_at, amount from models.one_month_orders where {{period: created_at}}'

    const validSingleRowKpi = await saveWidget(
      engine,
      w('valid_kpi', 'kpi', {
        rows,
        completePeriodsOnly: true,
        sql: 'select {{grain: created_at}} as bucket, sum(amount) as value from rows group by 1 order by 1',
      }),
    )
    expect(validSingleRowKpi.result.saved).toBe(true)

    const shiftedSingleRowKpi = await saveWidget(
      engine,
      w('shifted_kpi', 'kpi', {
        rows,
        completePeriodsOnly: true,
        sql: 'select {{grain: created_at}} + interval 1 day as bucket, sum(amount) as value from rows group by 1 order by 1',
      }),
    )
    expect(errorOf(shiftedSingleRowKpi)).toMatch(/matches no rows in "rows"/i)

    const missingGrainKpi = await saveWidget(
      engine,
      w('missing_grain_kpi', 'kpi', {
        rows: 'select id, amount from models.one_month_orders',
        sql: 'select {{grain: o.created_at}} as bucket, sum(r.amount) as value from rows r join models.one_month_orders o on o.id = r.id group by 1 order by 1',
      }),
    )
    expect(errorOf(missingGrainKpi)).toContain('created_at')
  })
})
