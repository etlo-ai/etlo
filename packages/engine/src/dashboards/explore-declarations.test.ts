import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef, DashboardFilter } from '../shared/types.ts'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'

afterEach(cleanup)

const PERIOD_GRAIN_FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
  { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US', 'APAC'] },
]

async function ordersEngine() {
  const engine = await openTestEngine()
  await engine.saveModel(
    owner,
    'orders',
    `select * from (values
      (1, timestamp '2026-03-05 10:00:00', 300, 'pro', 'EMEA', 'web', 'paid', 'us'),
      (2, timestamp '2026-01-12 09:00:00', 100, 'starter', 'US', 'direct', 'paid', 'us'),
      (3, timestamp '2026-02-20 14:00:00', 250, 'enterprise', 'APAC', 'partner', 'refunded', 'de'),
      (4, timestamp '2026-02-10 08:00:00', 150, 'pro', 'US', 'web', 'paid', 'us'),
      (5, timestamp '2026-01-25 16:00:00', 200, 'enterprise', 'EMEA', null, 'paid', 'de'),
      (6, timestamp '2026-03-18 11:00:00', 400, 'starter', 'EMEA', 'web', 'paid', 'fr')
    ) as t(id, created_at, amount, plan, region, channel, status, country)`,
  )
  return engine
}

describe('widget rows CTE composition and breakdown results', () => {
  test('preserves ORDER BY across every widget type when composing rows as a CTE', async () => {
    const engine = await ordersEngine()
    await engine.saveModel(
      owner,
      'many_orders',
      `select
        i as id,
        timestamp '2026-01-01 00:00:00' + interval ((500 - i) % 12) month as created_at,
        ((i * 37) % 100) + 1 as amount,
        case i % 3 when 0 then 'pro' when 1 then 'starter' else 'enterprise' end as plan,
        case i % 4 when 0 then 'EMEA' when 1 then 'US' when 2 then 'APAC' else 'LATAM' end as region,
        case i % 3 when 0 then 'signup' when 1 then 'trial' else 'paid' end as stage,
        case i % 3 when 0 then 1 when 1 then 2 else 3 end as step_order
      from range(1, 501) t(i)`,
    )

    const baseRows = 'select id, created_at, amount, plan, region, stage, step_order from models.many_orders'
    const dashboard: DashboardDef = {
      id: 'ordering',
      title: 'Ordering',
      filters: PERIOD_GRAIN_FILTERS,
      blocks: [
        w('bar_time', 'bar', {
          rows: baseRows,
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from rows group by 1 order by 1 asc',
          x: 'bucket',
          y: 'revenue',
        }),
        w('line_breakdown', 'line', {
          rows: baseRows,
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1 asc, 2 asc',
          x: 'bucket',
          y: 'revenue',
          series: 'split',
          breakdowns: [{ column: 'plan' }, { column: 'region' }],
          breakdown: 'plan',
        }),
        w('area_cte', 'area', {
          rows: baseRows,
          sql: 'with monthly as (select {{grain: created_at}} as bucket, sum(amount) as revenue from rows group by 1) select bucket, revenue from monthly order by bucket desc',
          x: 'bucket',
          y: 'revenue',
        }),
        w('pie_sorted', 'pie', {
          rows: baseRows,
          sql: 'select region, sum(amount) as revenue from rows group by 1 order by revenue desc, region asc',
          x: 'region',
          y: 'revenue',
        }),
        w('funnel_steps', 'funnel', {
          rows: baseRows,
          sql: 'select stage, count(*) as deals from rows group by stage, step_order order by step_order asc',
          x: 'stage',
          y: 'deals',
        }),
        w('waterfall_steps', 'waterfall', {
          rows: baseRows,
          sql: 'select stage, sum(amount) as delta from rows group by stage, step_order order by step_order desc',
          x: 'stage',
          y: 'delta',
        }),
        w('pivot_sorted', 'pivot', {
          rows: baseRows,
          sql: 'select region, plan, sum(amount) as revenue from rows group by 1, 2 order by region desc, plan asc',
          x: 'region',
          series: 'plan',
          y: 'revenue',
        }),
        w('table_top', 'table', {
          rows: baseRows,
          sql: 'select id, amount from rows order by amount desc, id asc limit 5',
        }),
        w('kpi_sparkline', 'kpi', {
          rows: baseRows,
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as value from rows group by 1 order by 1 asc',
        }),
      ],
    }

    const saved = await engine.saveDashboard(owner, dashboard)
    expect(saved.result.saved).toBe(true)
    const view = await engine.dashboard(owner, 'ordering')
    const byId = (id: string) => view.widgets.find((widget) => widget.id === id)!

    for (const widget of view.widgets) expect(widget.error).toBeNull()

    const barBuckets = byId('bar_time').result!.rows.map((r) => String(r.bucket))
    expect(barBuckets).toEqual([...barBuckets].sort())

    const linePairs = byId('line_breakdown').result!.rows.map((r) => `${String(r.bucket)}|${String(r.split)}`)
    expect(linePairs).toEqual([...linePairs].sort())

    const areaBuckets = byId('area_cte').result!.rows.map((r) => String(r.bucket))
    expect(areaBuckets).toEqual([...areaBuckets].sort().reverse())

    const pieRevs = byId('pie_sorted').result!.rows.map((r) => Number(r.revenue))
    expect(pieRevs).toEqual([...pieRevs].sort((a, b) => b - a))

    expect(byId('funnel_steps').result!.rows.map((r) => r.stage)).toEqual(['signup', 'trial', 'paid'])
    expect(byId('waterfall_steps').result!.rows.map((r) => r.stage)).toEqual(['paid', 'trial', 'signup'])

    const pivotKeys = byId('pivot_sorted').result!.rows.map((r) => `${String(r.region)}|${String(r.plan)}`)
    expect(pivotKeys).toEqual(
      [...pivotKeys].sort((a, b) => {
        const [ar, ap] = a.split('|')
        const [br, bp] = b.split('|')
        return br!.localeCompare(ar!) || ap!.localeCompare(bp!)
      }),
    )

    const tableRows = byId('table_top').result!.rows
    expect(tableRows).toHaveLength(5)
    const tableAmounts = tableRows.map((r) => Number(r.amount))
    expect(tableAmounts).toEqual([...tableAmounts].sort((a, b) => b - a))

    const kpiBuckets = byId('kpi_sparkline').result!.rows.map((r) => String(r.bucket))
    expect(kpiBuckets).toEqual([...kpiBuckets].sort())
  })

  test('reports active breakdown or null on fresh and cached widget results', async () => {
    const engine = await ordersEngine()
    const rows =
      'select id, created_at, amount, plan, region, channel from models.orders where {{period: created_at}} [[and region in {{region}}]]'
    const sql =
      'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1, 2'

    const saved = await engine.saveDashboard(owner, {
      id: 'sales_breakdown',
      title: 'Sales Breakdown',
      filters: PERIOD_GRAIN_FILTERS,
      blocks: [
        w('with_default', 'bar', {
          rows,
          sql,
          x: 'bucket',
          y: 'revenue',
          series: 'split',
          breakdowns: [{ column: 'plan' }, { column: 'region' }, { column: 'channel', label: 'Channel' }],
          breakdown: 'plan',
        }),
        w('no_default', 'bar', {
          rows,
          sql,
          x: 'bucket',
          y: 'revenue',
          series: 'split',
          breakdowns: [{ column: 'plan' }, { column: 'region' }],
        }),
        w('plain', 'kpi', {
          sql: 'select sum(amount) as value from models.orders',
        }),
      ],
    })
    expect(saved.result.saved).toBe(true)

    const first = await engine.dashboard(owner, 'sales_breakdown')
    const withDefault = first.widgets.find((widget) => widget.id === 'with_default')!
    const noDefault = first.widgets.find((widget) => widget.id === 'no_default')!
    const plain = first.widgets.find((widget) => widget.id === 'plain')!

    expect(withDefault.breakdown).toBe('plan')
    expect(new Set(withDefault.result!.rows.map((r) => r.split))).toEqual(
      new Set(['pro', 'starter', 'enterprise']),
    )

    expect(noDefault.breakdown).toBeNull()
    expect(noDefault.result!.rows).toHaveLength(3)
    expect(noDefault.result!.rows.every((r) => r.split === null)).toBe(true)

    expect(plain.breakdown).toBeNull()

    const second = await engine.dashboard(owner, 'sales_breakdown')
    expect(second.widgets.find((widget) => widget.id === 'with_default')).toMatchObject({
      cached: true,
      breakdown: 'plan',
    })
    expect(second.widgets.find((widget) => widget.id === 'no_default')).toMatchObject({
      cached: true,
      breakdown: null,
    })
  })

  test('traces table dependencies, cache invalidation, delete guards and lineage through widget rows', async () => {
    const engine = await ordersEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'traced',
      title: 'Traced',
      filters: PERIOD_GRAIN_FILTERS,
      blocks: [
        w('rev', 'bar', {
          rows: 'select id, created_at, amount, plan from models.orders where {{period: created_at}}',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1',
          x: 'bucket',
          y: 'revenue',
          series: 'split',
          breakdowns: [{ column: 'plan' }],
          breakdown: 'plan',
        }),
      ],
    })
    expect(saved.result.saved).toBe(true)

    const view = await engine.dashboard(owner, 'traced')
    expect(view.tables).toContain('models.orders')
    expect(view.widgets[0]!.dependencies).toContain('models.orders')
    const totalBefore = view.widgets[0]!.result!.rows.reduce((sum, row) => sum + Number(row.revenue), 0)
    expect(totalBefore).toBe(1400)

    const cached = await engine.dashboard(owner, 'traced')
    expect(cached.widgets[0]!.cached).toBe(true)

    await expect(engine.deleteModel(owner, 'orders')).rejects.toThrow(/dashboard traced/)

    const lineage = await engine.lineage(owner, 'models.orders')
    expect(lineage.downstream.widgets).toEqual(
      expect.arrayContaining([expect.objectContaining({ dashboardId: 'traced', widgetId: 'rev' })]),
    )

    await engine.saveModel(
      owner,
      'orders',
      `select * from (values
        (1, timestamp '2026-03-05 10:00:00', 999, 'pro', 'EMEA', 'web', 'paid', 'us')
      ) as t(id, created_at, amount, plan, region, channel, status, country)`,
    )
    const afterRebuild = await engine.dashboard(owner, 'traced')
    expect(afterRebuild.widgets[0]!.result!.rows).toHaveLength(1)
    expect(afterRebuild.widgets[0]!.result!.rows[0]!.revenue).toBe(999)
  })
})
