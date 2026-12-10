import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef, DashboardFilter } from '../shared/types.ts'
import { cleanup, duckdbOf, openTestEngine, owner, viewer } from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'
import { buildOtherBreakdownPredicate, buildTopFiveBreakdownExpr } from './explore-ranking.ts'

afterEach(cleanup)

const FILTERS: DashboardFilter[] = [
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
      (1, timestamp '2026-01-10 10:00:00', 100, 'pro', 'EMEA', 'web', true),
      (2, timestamp '2026-01-20 10:00:00', 200, 'starter', 'US', 'direct', false),
      (3, timestamp '2026-02-10 10:00:00', 300, 'pro', 'EMEA', 'partner', true),
      (4, timestamp '2026-02-15 10:00:00', 400, 'enterprise', 'APAC', null, true),
      (5, timestamp '2026-03-05 10:00:00', 500, 'pro', 'US', 'web', false),
      (6, timestamp '2026-03-18 10:00:00', 600, 'starter', 'EMEA', 'null', true)
    ) as t(id, created_at, amount, plan, region, channel, is_vip)`,
  )
  return engine
}

describe('explore result route — declarations and breakdowns', () => {
  test('a plain widget with no declarations answers its result, empty breakdowns, no rows, drawable types and inlined sql', async () => {
    const engine = await ordersEngine()
    const dashboard: DashboardDef = {
      id: 'plain_explore',
      title: 'Plain Explore',
      filters: FILTERS,
      blocks: [
        w('by_region', 'bar', {
          sql: 'select region, sum(amount) as revenue from models.orders where {{period: created_at}} [[and region in {{region}}]] group by 1 order by 1',
          x: 'region',
          y: 'revenue',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const explored = await engine.explore(viewer, 'plain_explore', {
      widgetId: 'by_region',
      filters: { region: ['EMEA'] },
    })

    expect(explored.widget.error).toBeNull()
    expect(explored.widget.result!.rows).toEqual([{ region: 'EMEA', revenue: 1000 }])
    expect(explored.breakdowns).toEqual([])
    expect(explored.breakdown).toBeNull()
    expect(explored.hasRows).toBe(false)
    expect(explored.rowsColumns).toEqual([])
    expect(explored.narrowable).toEqual({
      x: null,
      series: null,
      kpi: null,
      rowsBehind: false,
      comparisonRows: null,
    })
    expect(explored.types).toContain('bar')
    expect(explored.types).toContain('pie')
    expect(explored.types).toContain('table')
    expect(explored.types).not.toContain('kpi')
    expect(explored.otherGrouped).toBe(false)
    expect(explored.sql).toContain("'EMEA'")
    expect(explored.sql).not.toContain('$p')
  })

  test('switches among declared breakdowns, supports explicit none, and refuses columns outside the list', async () => {
    const engine = await ordersEngine()
    const dashboard: DashboardDef = {
      id: 'bd_explore',
      title: 'Breakdown Explore',
      filters: FILTERS,
      blocks: [
        w('rev', 'bar', {
          rows: 'select id, created_at, amount, plan, region, channel from models.orders where {{period: created_at}} [[and region in {{region}}]]',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as series_val, sum(amount) as revenue from rows group by all order by 1, 2',
          x: 'bucket',
          y: 'revenue',
          series: 'series_val',
          breakdowns: [{ column: 'plan' }, { column: 'region' }, { column: 'channel', label: 'Channel' }],
          breakdown: 'plan',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const defaulted = await engine.explore(viewer, 'bd_explore', { widgetId: 'rev' })
    expect(defaulted.breakdowns).toEqual([
      { column: 'plan', label: 'plan' },
      { column: 'region', label: 'region' },
      { column: 'channel', label: 'Channel' },
    ])
    expect(defaulted.breakdown).toBe('plan')
    expect(defaulted.widget.breakdown).toBe('plan')
    expect(defaulted.hasRows).toBe(true)
    expect(defaulted.rowsColumns).toEqual(['id', 'created_at', 'amount', 'plan', 'region', 'channel'])
    expect(defaulted.narrowable).toEqual({
      x: { kind: 'bucket', column: 'created_at' },
      series: { kind: 'breakdown', column: 'plan' },
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    })
    expect(new Set(defaulted.widget.result!.rows.map((r) => r.series_val))).toEqual(
      new Set(['pro', 'starter', 'enterprise']),
    )

    const byRegion = await engine.explore(viewer, 'bd_explore', {
      widgetId: 'rev',
      breakdown: 'region',
    })
    expect(byRegion.breakdown).toBe('region')
    expect(byRegion.narrowable.series).toEqual({ kind: 'breakdown', column: 'region' })
    expect(new Set(byRegion.widget.result!.rows.map((r) => r.series_val))).toEqual(
      new Set(['EMEA', 'US', 'APAC']),
    )

    const none = await engine.explore(viewer, 'bd_explore', {
      widgetId: 'rev',
      breakdown: null,
    })
    expect(none.breakdown).toBeNull()
    expect(none.widget.breakdown).toBeNull()
    expect(none.narrowable).toEqual({
      x: { kind: 'bucket', column: 'created_at' },
      series: null,
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    })
    expect(none.widget.result!.rows).toHaveLength(3)
    expect(none.widget.result!.rows.every((r) => r.series_val === null)).toBe(true)
    expect(none.types).toContain('pie')

    await expect(
      engine.explore(viewer, 'bd_explore', { widgetId: 'rev', breakdown: 'is_vip' }),
    ).rejects.toThrow(/not in breakdowns/i)
  })
})

describe('explore result route — five largest, Other and null breakdown values', () => {
  test('keeps five largest and computes Other with the widget aggregation so averages stay accurate', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'avg_orders',
      `select * from (values
        (1, timestamp '2026-01-10 00:00:00', 700, 'c1'),
        (2, timestamp '2026-01-10 00:00:00', 600, 'c2'),
        (3, timestamp '2026-01-10 00:00:00', 500, 'c3'),
        (4, timestamp '2026-01-10 00:00:00', 400, 'c4'),
        (5, timestamp '2026-01-10 00:00:00', 300, 'c5'),
        (6, timestamp '2026-01-10 00:00:00', 100, 'c6'),
        (7, timestamp '2026-01-10 00:00:00', 200, 'c7'),
        (8, timestamp '2026-01-10 00:00:00', 200, 'c7'),
        (9, timestamp '2026-01-10 00:00:00', 200, 'c7')
      ) as t(id, created_at, amount, channel)`,
    )
    const dashboard: DashboardDef = {
      id: 'avg_top5',
      title: 'Avg Top 5',
      filters: FILTERS,
      blocks: [
        w('avg_amt', 'bar', {
          rows: 'select id, created_at, amount, channel from models.avg_orders where {{period: created_at}}',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as ch, avg(amount) as avg_amount from rows group by all order by 1, 2',
          x: 'bucket',
          y: 'avg_amount',
          series: 'ch',
          breakdowns: [{ column: 'channel' }],
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const explored = await engine.explore(viewer, 'avg_top5', {
      widgetId: 'avg_amt',
      breakdown: 'channel',
    })

    expect(explored.widget.error).toBeNull()
    expect(explored.otherGrouped).toBe(true)
    const bySeries = new Map(explored.widget.result!.rows.map((r) => [String(r.ch), r.avg_amount]))
    expect([...bySeries.keys()].sort()).toEqual(['Other', 'c1', 'c2', 'c3', 'c4', 'c5'])
    expect(bySeries.get('Other')).toBe(175)
    expect(explored.sql).toContain("ELSE 'Other'")
    expect(explored.sql).not.toContain('$p')
  })

  test('ranks a rate by its whole-period rate where the sum of buckets would pick others', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'conversions',
      `select * from (values
        (timestamp '2026-01-10 00:00:00', 'A', 1, 1),
        (timestamp '2026-02-10 00:00:00', 'A', 1, 1),
        (timestamp '2026-03-10 00:00:00', 'A', 0, 100),
        (timestamp '2026-01-10 00:00:00', 'B', 50, 100),
        (timestamp '2026-02-10 00:00:00', 'B', 50, 100),
        (timestamp '2026-03-10 00:00:00', 'B', 50, 100),
        (timestamp '2026-01-10 00:00:00', 'C', 50, 100),
        (timestamp '2026-02-10 00:00:00', 'C', 50, 100),
        (timestamp '2026-03-10 00:00:00', 'C', 50, 100),
        (timestamp '2026-01-10 00:00:00', 'D', 50, 100),
        (timestamp '2026-02-10 00:00:00', 'D', 50, 100),
        (timestamp '2026-03-10 00:00:00', 'D', 50, 100),
        (timestamp '2026-01-10 00:00:00', 'E', 50, 100),
        (timestamp '2026-02-10 00:00:00', 'E', 50, 100),
        (timestamp '2026-03-10 00:00:00', 'E', 50, 100),
        (timestamp '2026-01-10 00:00:00', 'F', 50, 100),
        (timestamp '2026-02-10 00:00:00', 'F', 50, 100),
        (timestamp '2026-03-10 00:00:00', 'F', 50, 100)
      ) as t(created_at, plan, wins, tries)`,
    )
    const dashboard: DashboardDef = {
      id: 'rate_top5',
      title: 'Rate Top 5',
      filters: FILTERS,
      blocks: [
        w('conv', 'line', {
          rows: 'select created_at, plan, wins, tries from models.conversions where {{period: created_at}}',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as p, sum(wins) * 1.0 / sum(tries) as rate from rows group by all order by 1, 2',
          x: 'bucket',
          y: 'rate',
          series: 'p',
          breakdowns: [{ column: 'plan' }],
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const explored = await engine.explore(viewer, 'rate_top5', {
      widgetId: 'conv',
      breakdown: 'plan',
    })

    expect(explored.widget.error).toBeNull()
    expect(explored.otherGrouped).toBe(true)
    const seriesNames = [...new Set(explored.widget.result!.rows.map((r) => String(r.p)))].sort()
    expect(seriesNames).toEqual(['B', 'C', 'D', 'E', 'F', 'Other'])
    const otherMarch = explored.widget.result!.rows.find(
      (r) => r.p === 'Other' && String(r.bucket).startsWith('2026-03'),
    )
    expect(otherMarch?.rate).toBe(0)
  })

  test('breaks ties deterministically by sort order, handles cross-bucket growth rates, no-grain widgets and numeric breakdowns', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'ties_and_growth',
      `select * from (values
        (timestamp '2026-01-10 00:00:00', 'zulu', 100, 1, 'EMEA'),
        (timestamp '2026-01-10 00:00:00', 'alpha', 100, 2, 'EMEA'),
        (timestamp '2026-01-10 00:00:00', 'echo', 100, 3, 'EMEA'),
        (timestamp '2026-01-10 00:00:00', 'bravo', 100, 4, 'US'),
        (timestamp '2026-01-10 00:00:00', 'delta', 100, 5, 'US'),
        (timestamp '2026-01-10 00:00:00', 'charlie', 100, 6, 'US'),
        (timestamp '2026-01-10 00:00:00', 'foxtrot', 100, 7, 'APAC'),
        (timestamp '2026-02-10 00:00:00', 'zulu', 200, 1, 'EMEA'),
        (timestamp '2026-02-10 00:00:00', 'alpha', 180, 2, 'EMEA'),
        (timestamp '2026-02-10 00:00:00', 'echo', 160, 3, 'EMEA'),
        (timestamp '2026-02-10 00:00:00', 'bravo', 150, 4, 'US'),
        (timestamp '2026-02-10 00:00:00', 'delta', 140, 5, 'US'),
        (timestamp '2026-02-10 00:00:00', 'charlie', 120, 6, 'US'),
        (timestamp '2026-02-10 00:00:00', 'foxtrot', 110, 7, 'APAC')
      ) as t(created_at, code, amount, tier, region)`,
    )
    const dashboard: DashboardDef = {
      id: 'ranking_edges',
      title: 'Ranking Edges',
      filters: FILTERS,
      blocks: [
        w('tied', 'bar', {
          rows: "select created_at, code, amount, tier, region from models.ties_and_growth where created_at < timestamp '2026-02-01 00:00:00'",
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as c, sum(amount) as revenue from rows group by all order by 1, 2',
          x: 'bucket',
          y: 'revenue',
          series: 'c',
          breakdowns: [{ column: 'code' }, { column: 'tier' }],
        }),
        w('growth', 'line', {
          rows: 'select created_at, code, amount from models.ties_and_growth',
          sql: `with monthly as (
            select {{grain: created_at}} as bucket, {{breakdown}} as c, sum(amount) as rev
            from rows group by all
          )
          select bucket, c,
            (rev - lag(rev) over (partition by c order by bucket)) * 1.0
              / nullif(lag(rev) over (partition by c order by bucket), 0) as pct_growth
          from monthly order by 1, 2`,
          x: 'bucket',
          y: 'pct_growth',
          series: 'c',
          breakdowns: [{ column: 'code' }],
        }),
        w('no_grain', 'bar', {
          rows: 'select region, code, amount from models.ties_and_growth',
          sql: 'select region, {{breakdown}} as c, sum(amount) as revenue from rows group by 1, 2 order by 1, 2',
          x: 'region',
          y: 'revenue',
          series: 'c',
          breakdowns: [{ column: 'code' }],
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const tied = await engine.explore(viewer, 'ranking_edges', { widgetId: 'tied', breakdown: 'code' })
    expect(tied.widget.error).toBeNull()
    expect([...new Set(tied.widget.result!.rows.map((r) => String(r.c)))].sort()).toEqual([
      'Other',
      'alpha',
      'bravo',
      'charlie',
      'delta',
      'echo',
    ])

    const numericTier = await engine.explore(viewer, 'ranking_edges', { widgetId: 'tied', breakdown: 'tier' })
    expect(numericTier.widget.error).toBeNull()
    expect(numericTier.otherGrouped).toBe(true)
    expect([...new Set(numericTier.widget.result!.rows.map((r) => String(r.c)))].sort()).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      'Other',
    ])

    const growth = await engine.explore(viewer, 'ranking_edges', { widgetId: 'growth', breakdown: 'code' })
    expect(growth.widget.error).toBeNull()
    expect(growth.otherGrouped).toBe(true)
    expect([...new Set(growth.widget.result!.rows.map((r) => String(r.c)))].sort()).toEqual([
      'Other',
      'alpha',
      'bravo',
      'delta',
      'echo',
      'zulu',
    ])

    const noGrain = await engine.explore(viewer, 'ranking_edges', {
      widgetId: 'no_grain',
      breakdown: 'code',
    })
    expect(noGrain.widget.error).toBeNull()
    expect(noGrain.otherGrouped).toBe(true)
    expect([...new Set(noGrain.widget.result!.rows.map((r) => String(r.c)))].sort()).toEqual([
      'Other',
      'alpha',
      'bravo',
      'delta',
      'echo',
      'zulu',
    ])
  })

  test('ranks null breakdown values as their own series when in top five and groups them into Other when below top five, distinct from the text "null"', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'null_channels',
      `select * from (values
        (timestamp '2026-01-10 00:00:00', 'c1', 700),
        (timestamp '2026-01-10 00:00:00', 'c2', 600),
        (timestamp '2026-01-10 00:00:00', null, 500),
        (timestamp '2026-01-10 00:00:00', 'null', 400),
        (timestamp '2026-01-10 00:00:00', 'c3', 300),
        (timestamp '2026-01-10 00:00:00', 'c4', 200),
        (timestamp '2026-01-10 00:00:00', 'c5', 100)
      ) as t(created_at, channel, amount)`,
    )
    await engine.saveModel(
      owner,
      'small_null_channel',
      `select * from (values
        (timestamp '2026-01-10 00:00:00', 'c1', 700),
        (timestamp '2026-01-10 00:00:00', 'c2', 600),
        (timestamp '2026-01-10 00:00:00', 'c3', 500),
        (timestamp '2026-01-10 00:00:00', 'c4', 400),
        (timestamp '2026-01-10 00:00:00', 'c5', 300),
        (timestamp '2026-01-10 00:00:00', null, 150),
        (timestamp '2026-01-10 00:00:00', 'c6', 50)
      ) as t(created_at, channel, amount)`,
    )
    const dashboard: DashboardDef = {
      id: 'null_bd',
      title: 'Null Breakdown',
      filters: FILTERS,
      blocks: [
        w('null_in_top', 'bar', {
          rows: 'select created_at, channel, amount from models.null_channels',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as ch, sum(amount) as rev from rows group by all order by 1, 2',
          x: 'bucket',
          y: 'rev',
          series: 'ch',
          breakdowns: [{ column: 'channel' }],
        }),
        w('null_in_other', 'bar', {
          rows: 'select created_at, channel, amount from models.small_null_channel',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as ch, sum(amount) as rev from rows group by all order by 1, 2',
          x: 'bucket',
          y: 'rev',
          series: 'ch',
          breakdowns: [{ column: 'channel' }],
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const inTop = await engine.explore(viewer, 'null_bd', { widgetId: 'null_in_top', breakdown: 'channel' })
    expect(inTop.widget.error).toBeNull()
    expect(inTop.otherGrouped).toBe(true)
    const topRows = inTop.widget.result!.rows
    expect(topRows.find((r) => r.ch === null)?.rev).toBe(500)
    expect(topRows.find((r) => r.ch === 'null')?.rev).toBe(400)
    expect(topRows.find((r) => r.ch === 'Other')?.rev).toBe(300)
    expect(topRows).toHaveLength(6)

    const inOther = await engine.explore(viewer, 'null_bd', {
      widgetId: 'null_in_other',
      breakdown: 'channel',
    })
    expect(inOther.widget.error).toBeNull()
    expect(inOther.otherGrouped).toBe(true)
    const otherRows = inOther.widget.result!.rows
    expect(otherRows.some((r) => r.ch === null)).toBe(false)
    expect(otherRows.find((r) => r.ch === 'Other')?.rev).toBe(200)
    expect(otherRows).toHaveLength(6)

    const db = duckdbOf(engine)
    const runWithBound = (
      table: string,
      makeSql: (bind: (v: string | number | boolean) => string) => string,
    ) => {
      const params: Record<string, string | number | boolean> = {}
      let n = 0
      const sql = makeSql((v) => {
        const k = `p${++n}`
        params[k] = v
        return `$${k}`
      })
      return db.select(`select sum(amount) as s from ${table} where ${sql}`, 10, params)
    }
    const keptWithNull = ['c1', 'c2', null, 'null', 'c3']
    const viaCase = await runWithBound(
      'models.null_channels',
      (b) => `${buildTopFiveBreakdownExpr('channel', keptWithNull, b)} = 'Other'`,
    )
    const viaPred = await runWithBound('models.null_channels', (b) =>
      buildOtherBreakdownPredicate('channel', keptWithNull, b),
    )
    expect(viaPred.rows[0]!.s).toBe(viaCase.rows[0]!.s)
    expect(viaPred.rows[0]!.s).toBe(300)

    const keptNoNull = ['c1', 'c2', 'c3', 'c4', 'c5']
    const viaCaseNoNull = await runWithBound(
      'models.small_null_channel',
      (b) => `${buildTopFiveBreakdownExpr('channel', keptNoNull, b)} = 'Other'`,
    )
    const viaPredNoNull = await runWithBound('models.small_null_channel', (b) =>
      buildOtherBreakdownPredicate('channel', keptNoNull, b),
    )
    expect(viaPredNoNull.rows[0]!.s).toBe(viaCaseNoNull.rows[0]!.s)
    expect(viaPredNoNull.rows[0]!.s).toBe(200)
  })
})
