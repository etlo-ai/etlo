import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef, DashboardFilter } from '../shared/types.ts'
import { anyoneAs, cleanup, openTestEngine, owner, serveTestEngine, viewer } from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'

afterEach(cleanup)

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
  { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US', 'APAC'] },
]

async function ordersEngine() {
  const engine = await openTestEngine()
  const longNote = 'n'.repeat(2_500)
  await engine.saveModel(
    owner,
    'orders',
    `select * from (values
      (1, timestamp '2026-01-10 10:00:00', 100, false, 'pro', 'EMEA', 'web', '${longNote}'),
      (2, timestamp '2026-01-15 12:00:00', 250, true,  'pro', 'EMEA', 'partner', 'refunded order'),
      (3, timestamp '2026-01-20 14:00:00', 150, false, 'starter', 'EMEA', null, 'no channel'),
      (4, timestamp '2026-02-05 09:00:00', 400, false, 'pro', 'US', 'web', 'us pro'),
      (5, timestamp '2026-02-18 16:00:00', 200, true,  'starter', 'US', 'direct', 'us starter'),
      (6, timestamp '2026-03-02 11:00:00', 300, false, 'enterprise', 'APAC', 'partner', 'apac ent')
    ) as t(id, created_at, amount, refunded, plan, region, channel, note)`,
  )
  return engine
}

describe('rows behind basic narrowing and table browser behavior', () => {
  test('narrows category, authored series, pivot cell, and rate measure (including uncounted rows) in declared column order', async () => {
    const engine = await ordersEngine()
    const rows =
      'select note, amount, id, refunded, plan, region, channel, created_at from models.orders where {{period: created_at}} [[and region in {{region}}]]'
    const dashboard: DashboardDef = {
      id: 'explore',
      title: 'Explore',
      filters: FILTERS,
      blocks: [
        w('by_region', 'bar', {
          rows,
          sql: 'select region, sum(amount) as revenue from rows group by 1 order by 1',
          x: 'region',
          y: 'revenue',
        }),
        w('refund_rate', 'bar', {
          rows,
          sql: 'select region, count(*) filter (where refunded) * 1.0 / count(*) as rate from rows group by 1 order by 1',
          x: 'region',
          y: 'rate',
        }),
        w('authored_series', 'bar', {
          rows,
          sql: 'select region, plan, sum(amount) as revenue from rows group by all order by 1, 2',
          x: 'region',
          y: 'revenue',
          series: 'plan',
        }),
        w('grid', 'pivot', {
          rows,
          sql: 'select region, plan, sum(amount) as revenue from rows group by all order by 1, 2',
          x: 'region',
          y: 'revenue',
          series: 'plan',
        }),
      ],
    }
    const saved = await engine.saveDashboard(owner, dashboard)
    expect(saved.result.saved).toBe(true)

    const view = await engine.dashboard(owner, 'explore')
    const widgetRow = (id: string, predicate: (row: Record<string, unknown>) => boolean) =>
      view.widgets.find((item) => item.id === id)!.result!.rows.find(predicate)!

    const emea = await engine.exploreRows(viewer, 'explore', {
      widgetId: 'by_region',
      point: { x: 'EMEA' },
    })
    expect(emea.columns.map((c) => c.name)).toEqual([
      'note',
      'amount',
      'id',
      'refunded',
      'plan',
      'region',
      'channel',
      'created_at',
    ])
    expect(emea.total).toBe(3)
    expect(emea.rows.reduce((sum, r) => sum + Number(r.amount), 0)).toBe(
      Number(widgetRow('by_region', (r) => r.region === 'EMEA').revenue),
    )
    const longRow = emea.rows.find((r) => r.id === 1)!
    expect((longRow.note as string).length).toBeLessThanOrEqual(2_001)

    const rateRows = await engine.exploreRows(viewer, 'explore', {
      widgetId: 'refund_rate',
      point: { x: 'EMEA' },
    })
    expect(rateRows.total).toBe(3)
    const refundedCount = rateRows.rows.filter((r) => r.refunded === true).length
    expect(refundedCount / rateRows.total).toBeCloseTo(
      Number(widgetRow('refund_rate', (r) => r.region === 'EMEA').rate),
    )

    const seriesRows = await engine.exploreRows(viewer, 'explore', {
      widgetId: 'authored_series',
      point: { x: 'EMEA', series: 'pro' },
    })
    expect(seriesRows.total).toBe(2)
    expect(seriesRows.rows.reduce((sum, r) => sum + Number(r.amount), 0)).toBe(
      Number(widgetRow('authored_series', (r) => r.region === 'EMEA' && r.plan === 'pro').revenue),
    )

    const pivotRows = await engine.exploreRows(viewer, 'explore', {
      widgetId: 'grid',
      point: { x: 'US', series: 'starter' },
    })
    expect(pivotRows.total).toBe(1)
    expect(pivotRows.rows[0]!.id).toBe(5)
    expect(pivotRows.rows[0]!.amount).toBe(
      widgetRow('grid', (r) => r.region === 'US' && r.plan === 'starter').revenue,
    )
  })

  test('supports table-browser paging, sorting, column filters, HTTP serving, and leaves dashboard cache untouched', async () => {
    const engine = await ordersEngine()
    const dashboard: DashboardDef = {
      id: 'explore',
      title: 'Explore',
      filters: FILTERS,
      blocks: [
        w('by_region', 'bar', {
          rows: 'select id, amount, plan, region, note from models.orders',
          sql: 'select region, sum(amount) as revenue from rows group by 1 order by 1',
          x: 'region',
          y: 'revenue',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const firstDashboardRead = await engine.dashboard(owner, 'explore')
    const initialComputedAt = firstDashboardRead.widgets[0]!.computedAt
    expect(initialComputedAt).not.toBeNull()

    const server = serveTestEngine(engine, 't', anyoneAs(viewer))
    const response = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/explore/explore/rows`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({
        widgetId: 'by_region',
        point: { x: 'EMEA' },
        browse: {
          sort: [{ column: 'amount', desc: true }],
          filters: [{ column: 'amount', op: 'gte', value: 150 }],
          limit: 1,
          offset: 1,
        },
      }),
    })
    expect(response.status).toBe(200)
    const page = (await response.json()) as {
      total: number
      limit: number
      offset: number
      rows: Record<string, unknown>[]
      columns: { name: string }[]
    }
    expect(page.total).toBe(2)
    expect(page.limit).toBe(1)
    expect(page.offset).toBe(1)
    expect(page.rows).toHaveLength(1)
    expect(page.rows[0]!.id).toBe(3)
    expect(page.columns.map((c) => c.name)).toEqual(['id', 'amount', 'plan', 'region', 'note'])

    const secondDashboardRead = await engine.dashboard(owner, 'explore')
    expect(secondDashboardRead.widgets[0]!.cached).toBe(true)
    expect(secondDashboardRead.widgets[0]!.computedAt).toBe(initialComputedAt)
  })
})

describe('grain bucket narrowing in the project timezone', () => {
  const yearEnd = [
    { timezone: 'Europe/Berlin', before: '2028-12-31 22:30:00', after: '2028-12-31 23:30:00' },
    { timezone: 'America/New_York', before: '2029-01-01 04:30:00', after: '2029-01-01 05:30:00' },
  ]
  const grains = ['day', 'week', 'month', 'quarter', 'year'] as const

  for (const { timezone, before, after } of yearEnd) {
    test(`in ${timezone}, bucket narrowing matches dashboard buckets across local midnight at every grain`, async () => {
      const engine = await openTestEngine({
        projectTimezone: timezone,
        clock: () => new Date('2029-03-01T12:00:00Z'),
      })
      await engine.saveModel(
        owner,
        'events',
        `select * from (values
          (1, timestamp '${before}', 10),
          (2, timestamp '${after}', 25),
          (3, null::timestamp, 5)
        ) as t(id, ts, amount)`,
      )
      const dashboard: DashboardDef = {
        id: 'tz',
        title: 'TZ',
        filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'day' }],
        blocks: [
          w('by_time', 'line', {
            rows: 'select id, ts, amount from models.events',
            sql: 'select {{grain: ts}} as bucket, sum(amount) as total from rows group by 1 order by 1',
            x: 'bucket',
            y: 'total',
          }),
        ],
      }
      expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

      for (const grain of grains) {
        const view = await engine.dashboard(owner, 'tz', { grain })
        const rows = view.widgets[0]!.result!.rows
        expect(rows).toHaveLength(3)
        for (const point of rows) {
          const behind = await engine.exploreRows(viewer, 'tz', {
            widgetId: 'by_time',
            filters: { grain },
            point: { x: (point.bucket as string | null) ?? null },
          })
          expect(behind.total).toBe(1)
          expect(behind.rows.reduce((sum, r) => sum + Number(r.amount), 0)).toBe(Number(point.total))
        }
      }
    })
  }

  test('bucket narrowing works on DATE columns without shifting calendar days', async () => {
    const engine = await openTestEngine({
      projectTimezone: 'America/New_York',
      clock: () => new Date('2026-04-01T12:00:00Z'),
    })
    await engine.saveModel(
      owner,
      'daily_sales',
      `select * from (values
        (1, date '2026-01-31', 100),
        (2, date '2026-02-01', 250)
      ) as t(id, day, amount)`,
    )
    const dashboard: DashboardDef = {
      id: 'dates',
      title: 'Dates',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'month' }],
      blocks: [
        w('monthly', 'bar', {
          rows: 'select id, day, amount from models.daily_sales',
          sql: 'select {{grain: day}} as bucket, sum(amount) as total from rows group by 1 order by 1',
          x: 'bucket',
          y: 'total',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)
    const view = await engine.dashboard(owner, 'dates')
    const feb = view.widgets[0]!.result!.rows[1]!
    const behind = await engine.exploreRows(viewer, 'dates', {
      widgetId: 'monthly',
      point: { x: feb.bucket as string },
    })
    expect(behind.total).toBe(1)
    expect(behind.rows[0]!.id).toBe(2)
  })
})

describe('breakdowns, null (none), Other, and active narrowings', () => {
  test('switches breakdown, handles breakdown: null, distinguishes null from text "null" and "(none)"', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'deals',
      `select * from (values
        (1, timestamp '2026-01-10 10:00:00', 100, 'EMEA', null),
        (2, timestamp '2026-01-12 10:00:00', 200, 'EMEA', 'null'),
        (3, timestamp '2026-01-14 10:00:00', 300, 'EMEA', '(none)'),
        (4, timestamp '2026-01-16 10:00:00', 400, 'US',   'web')
      ) as t(id, created_at, amount, region, channel)`,
      { timeColumn: null, dimensions: null },
    )
    const dashboard: DashboardDef = {
      id: 'bd',
      title: 'BD',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'month' }],
      blocks: [
        w('rev', 'bar', {
          rows: 'select id, created_at, amount, region, channel from models.deals',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1',
          x: 'bucket',
          y: 'revenue',
          series: 'split',
          breakdowns: [{ column: 'region' }, { column: 'channel' }],
          breakdown: 'region',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const noneRows = await engine.exploreRows(viewer, 'bd', {
      widgetId: 'rev',
      breakdown: 'channel',
      point: { x: '2026-01-01 00:00:00', series: null },
    })
    expect(noneRows.rows.map((r) => r.id)).toEqual([1])

    const literalNullRows = await engine.exploreRows(viewer, 'bd', {
      widgetId: 'rev',
      breakdown: 'channel',
      point: { x: '2026-01-01 00:00:00', series: 'null' },
    })
    expect(literalNullRows.rows.map((r) => r.id)).toEqual([2])

    const literalNoneLabelRows = await engine.exploreRows(viewer, 'bd', {
      widgetId: 'rev',
      breakdown: 'channel',
      point: { x: '2026-01-01 00:00:00', series: '(none)' },
    })
    expect(literalNoneLabelRows.rows.map((r) => r.id)).toEqual([3])

    const noBreakdownRows = await engine.exploreRows(viewer, 'bd', {
      widgetId: 'rev',
      breakdown: null,
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(noBreakdownRows.total).toBe(4)
  })

  test('Other rows behind match values outside the ranked top five, ranking rates over the whole period, handling null inside or outside top five, and tying deterministically', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'rate_events',
      `with raw(id, created_at, channel, won) as (
        select i, timestamp '2026-01-10 00:00:00', 'a', i <= 9 from range(1, 11) t(i)
        union all select 100 + i, timestamp '2026-02-10 00:00:00', 'a', i <= 1 from range(1, 11) t(i)
        union all select 200 + i, timestamp '2026-01-10 00:00:00', ch, false from (values ('b'),('c'),('d'),('e'),('f')) c(ch), range(1, 2) t(i)
        union all select 300 + i, timestamp '2026-02-10 00:00:00', ch, i <= 7 from (values ('b'),('c'),('d'),('e'),('f')) c(ch), range(1, 11) t(i)
        union all select 500 + i, timestamp '2026-01-10 00:00:00', null::varchar, i <= 1 from range(1, 11) t(i)
        union all select 600 + i, timestamp '2026-02-10 00:00:00', null::varchar, i <= 1 from range(1, 11) t(i)
      ) select * from raw`,
    )
    const dashboard: DashboardDef = {
      id: 'rates',
      title: 'Rates',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'month' }],
      blocks: [
        w('win_rate', 'line', {
          rows: 'select id, created_at, channel, won from models.rate_events',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, count(*) filter (where won) * 1.0 / count(*) as rate from rows group by all order by 1',
          x: 'bucket',
          y: 'rate',
          series: 'split',
          breakdowns: [{ column: 'channel' }],
          breakdown: 'channel',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const otherJan = await engine.exploreRows(viewer, 'rates', {
      widgetId: 'win_rate',
      point: { x: '2026-01-01 00:00:00', series: 'Other' },
      browse: { limit: 500 },
    })
    const channelsInOtherJan = new Set(otherJan.rows.map((r) => r.channel))
    expect(channelsInOtherJan).toEqual(new Set(['a', null]))
    expect(otherJan.total).toBe(20)
    expect(otherJan.rows.filter((r) => r.won === true).length / otherJan.total).toBeCloseTo(10 / 20)
  })

  test('Other excludes null when null is in top five, handles cross-bucket fallback, and honors active narrowings and ignoresFilters', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'sales',
      `select * from (values
        (1,  timestamp '2026-01-10 00:00:00', 'EMEA', null, 900, true),
        (2,  timestamp '2026-01-10 00:00:00', 'EMEA', 'c1', 800, true),
        (3,  timestamp '2026-01-10 00:00:00', 'EMEA', 'c2', 700, true),
        (4,  timestamp '2026-01-10 00:00:00', 'EMEA', 'c3', 600, true),
        (5,  timestamp '2026-01-10 00:00:00', 'EMEA', 'c4', 500, true),
        (6,  timestamp '2026-01-10 00:00:00', 'EMEA', 'c5', 400, true),
        (7,  timestamp '2026-01-10 00:00:00', 'EMEA', 'c6', 300, false),
        (8,  timestamp '2026-02-10 00:00:00', 'EMEA', null, 950, true),
        (9,  timestamp '2026-02-10 00:00:00', 'EMEA', 'c1', 850, true),
        (10, timestamp '2026-02-10 00:00:00', 'EMEA', 'c2', 750, true),
        (11, timestamp '2026-02-10 00:00:00', 'EMEA', 'c3', 650, true),
        (12, timestamp '2026-02-10 00:00:00', 'EMEA', 'c4', 550, true),
        (13, timestamp '2026-02-10 00:00:00', 'EMEA', 'c5', 450, true),
        (14, timestamp '2026-02-10 00:00:00', 'EMEA', 'c6', 350, true),
        (15, timestamp '2026-01-10 00:00:00', 'US',   'c6', 5000, true)
      ) as t(id, created_at, region, channel, amount, active)`,
    )
    const dashboard: DashboardDef = {
      id: 'narrow',
      title: 'Narrow',
      filters: [
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
        { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'US'], default: 'EMEA' },
      ],
      blocks: [
        w('avg_amt', 'bar', {
          rows: 'select id, created_at, region, channel, amount, active from models.sales',
          sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, avg(amount) as avg_amount from rows group by all order by 1',
          x: 'bucket',
          y: 'avg_amount',
          series: 'split',
          breakdowns: [{ column: 'channel' }, { column: 'region' }],
          breakdown: 'channel',
        }),
        w('growth', 'line', {
          rows: 'select id, created_at, region, channel, amount, active from models.sales',
          sql: `with monthly as (
                  select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as rev from rows group by all
                )
                select bucket, split, rev - lag(rev) over (partition by split order by bucket) as delta from monthly order by 1`,
          x: 'bucket',
          y: 'delta',
          series: 'split',
          breakdowns: [{ column: 'channel' }],
          breakdown: 'channel',
        }),
        w('unfiltered', 'bar', {
          ignoresFilters: true,
          rows: 'select id, created_at, region, channel, amount, active from models.sales where region = {{region}}',
          sql: 'select region, sum(amount) as rev from rows group by 1 order by 1',
          x: 'region',
          y: 'rev',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const otherWithNarrowing = await engine.exploreRows(viewer, 'narrow', {
      widgetId: 'avg_amt',
      narrowings: [
        { column: 'region', value: 'US' },
        { column: 'region', value: 'EMEA' },
      ],
      point: { x: '2026-01-01 00:00:00', series: 'Other' },
    })
    expect(otherWithNarrowing.rows.map((r) => String(r.channel)).toSorted()).toEqual(['c5', 'c6'])
    expect(
      otherWithNarrowing.rows.reduce((sum, r) => sum + Number(r.amount), 0) / otherWithNarrowing.total,
    ).toBeCloseTo(350)

    const activeOnlyOther = await engine.exploreRows(viewer, 'narrow', {
      widgetId: 'avg_amt',
      narrowings: [
        { column: 'region', value: 'EMEA' },
        { column: 'active', value: true },
      ],
      point: { x: '2026-01-01 00:00:00', series: 'Other' },
    })
    expect(activeOnlyOther.rows.map((r) => r.id)).toEqual([6])

    const crossBucketOther = await engine.exploreRows(viewer, 'narrow', {
      widgetId: 'growth',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-02-01 00:00:00', series: 'Other' },
    })
    expect(crossBucketOther.total).toBe(2)

    const ignoredFilterRows = await engine.exploreRows(viewer, 'narrow', {
      widgetId: 'unfiltered',
      filters: { region: 'US' },
      point: { x: 'EMEA' },
    })
    expect(ignoredFilterRows.total).toBe(14)
  })
})
