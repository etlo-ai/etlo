import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner, viewer } from '../../testing/harness.ts'
import { exploreRowsRequestSchema } from './index.ts'

afterEach(cleanup)

const sortedNums = (rows: readonly Record<string, unknown>[], col: string) =>
  rows.map((r) => Number(r[col])).toSorted((a, b) => a - b)

describe('single-model metric time-series comparison rows-behind', () => {
  test('supports previous, year_ago, backing-model narrowings, and latest mode on single-model metric charts while refusing series and SQL time-series comparison', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'orders',
      `select * from (values
        (1, date '2025-02-05', 'EMEA', 'pro',     true,  50.0),
        (2, date '2025-02-18', 'US',   'starter', false, 70.0),
        (3, date '2026-01-10', 'EMEA', 'pro',     true,  100.0),
        (4, date '2026-01-22', 'EMEA', 'starter', false, 150.0),
        (5, date '2026-01-28', 'US',   'pro',     true,  200.0),
        (6, date '2026-02-08', 'EMEA', 'pro',     true,  300.0),
        (7, date '2026-02-19', 'US',   'starter', true,  400.0)
      ) t(id, created_at, region, tier, is_vip, amount)`,
      {
        timeColumn: 'created_at',
        dimensions: {
          region: { label: 'Region' },
          plan: { label: 'Plan', column: 'tier' },
        },
      },
    )
    await engine.saveModel(
      owner,
      'mrr_snaps',
      `select * from (values
        (11, date '2026-01-10', 'EMEA', 100.0),
        (12, date '2026-01-31', 'EMEA', 250.0),
        (13, date '2026-02-28', 'EMEA', 400.0)
      ) t(snap_id, snap_date, region, mrr)`,
      { timeColumn: 'snap_date', dimensions: { region: { label: 'Region' } } },
    )
    await engine.saveMetric(owner, {
      id: 'revenue',
      label: 'Revenue',
      model: 'orders',
      sql: 'sum(amount)',
      defaultPeriod: '2026-02-01..2026-02-28',
      defaultGrain: 'month',
    })
    await engine.saveMetric(owner, {
      id: 'ending_mrr',
      label: 'Ending MRR',
      model: 'mrr_snaps',
      sql: 'sum(mrr)',
      timeMode: 'latest',
      defaultPeriod: '2026-02-01..2026-02-28',
      defaultGrain: 'month',
    })
    await engine.saveDashboard(owner, {
      id: 'single_comp',
      title: 'Single Model Comparison',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-02-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
      ],
      blocks: [
        { id: 'rev_line', title: 'Revenue Over Time', type: 'line', metric: 'revenue' },
        { id: 'mrr_line', title: 'Ending MRR Over Time', type: 'line', metric: 'ending_mrr' },
        {
          id: 'sql_line',
          title: 'SQL Revenue Over Time',
          type: 'line',
          rows: 'select id, created_at, region, amount from models.orders where {{period: created_at}}',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as total from rows group by 1 order by 1',
          x: 'bucket',
          y: 'total',
        },
      ],
    })

    const prevRows = await engine.exploreRows(viewer, 'single_comp', {
      widgetId: 'rev_line',
      filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
      comparison: 'previous',
      narrowings: [{ column: 'is_vip', value: true }],
      point: { x: '2026-02-01 00:00:00', comparison: true },
    })
    expect(sortedNums(prevRows.rows, 'id')).toEqual([3, 5])

    const yoyRows = await engine.exploreRows(viewer, 'single_comp', {
      widgetId: 'rev_line',
      filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
      comparison: 'year_ago',
      narrowings: [{ column: 'region', value: 'EMEA' }],
      point: { x: '2026-02-01 00:00:00', comparison: true },
    })
    expect(sortedNums(yoyRows.rows, 'id')).toEqual([1])

    const latestPrev = await engine.exploreRows(viewer, 'single_comp', {
      widgetId: 'mrr_line',
      filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
      comparison: 'previous',
      point: { x: '2026-02-01 00:00:00', comparison: true },
    })
    expect(sortedNums(latestPrev.rows, 'snap_id')).toEqual([12])

    const standalonePrev = await engine.exploreMetricRows(viewer, 'revenue', {
      filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
      comparison: 'previous',
      narrowings: [{ column: 'is_vip', value: true }],
      point: { x: '2026-02-01 00:00:00', comparison: true },
    })
    expect(sortedNums(standalonePrev.rows, 'id')).toEqual([3, 5])

    await expect(
      engine.exploreRows(viewer, 'single_comp', {
        widgetId: 'rev_line',
        filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
        comparison: 'previous',
        point: { x: '2026-02-01 00:00:00', series: 'EMEA', comparison: true },
      }),
    ).rejects.toThrow(/series/i)

    await expect(
      engine.exploreRows(viewer, 'single_comp', {
        widgetId: 'rev_line',
        filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
        point: { x: '2026-02-01 00:00:00', comparison: true },
      }),
    ).rejects.toThrow(/pass comparison: "previous" or "year_ago"/i)

    await expect(
      engine.exploreRows(viewer, 'single_comp', {
        widgetId: 'sql_line',
        filters: { period: '2026-02-01..2026-02-28', grain: 'month' },
        comparison: 'previous',
        point: { x: '2026-02-01 00:00:00', comparison: true },
      }),
    ).rejects.toThrow(/only a KPI's comparison value has rows behind/i)
  })

  test('deduplicates single-model metric narrowings across dimension alias and physical column to the latest value', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-02-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'deals',
      `select * from (values
        (1, date '2026-01-10', 'EMEA', 1000.0),
        (2, date '2026-01-20', 'US',   2000.0),
        (3, date '2026-02-05', 'EMEA', 3000.0),
        (4, date '2026-02-10', 'US',   4000.0)
      ) t(id, closed_at, geo_region, amount)`,
      {
        timeColumn: 'closed_at',
        dimensions: { region: { label: 'Region', column: 'geo_region' } },
      },
    )
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount)',
      defaultPeriod: '2026-01-01..2026-02-28',
      defaultGrain: 'month',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'alias_narrow_dash',
      title: 'Alias Narrowing',
      blocks: [{ id: 'rev_line', title: 'Revenue', type: 'line', metric: 'won_revenue' }],
    })
    expect(saved.result.saved).toBe(true)

    const dimThenPhysical = await engine.explore(viewer, 'alias_narrow_dash', {
      widgetId: 'rev_line',
      narrowings: [
        { column: 'region', value: 'EMEA' },
        { column: 'geo_region', value: 'US' },
      ],
    })
    expect(dimThenPhysical.widget.error).toBeNull()
    expect(dimThenPhysical.narrowings).toHaveLength(1)
    expect(dimThenPhysical.widget.result?.rows.map((r) => Number(r.value))).toEqual([2000, 4000])

    const dimThenPhysicalRows = await engine.exploreRows(viewer, 'alias_narrow_dash', {
      widgetId: 'rev_line',
      narrowings: [
        { column: 'region', value: 'EMEA' },
        { column: 'geo_region', value: 'US' },
      ],
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(sortedNums(dimThenPhysicalRows.rows, 'id')).toEqual([2])

    const physicalThenDim = await engine.exploreRows(viewer, 'alias_narrow_dash', {
      widgetId: 'rev_line',
      narrowings: [
        { column: 'geo_region', value: 'US' },
        { column: 'region', value: 'EMEA' },
      ],
      point: { x: '2026-01-01 00:00:00' },
    })
    expect(sortedNums(physicalThenDim.rows, 'id')).toEqual([1])
  })

  test('returns rows for cumulative-pace comparison points past today on open periods and keeps non-pace comparisons clipped', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'orders',
      `select * from (values
        (1, date '2025-03-20', 'EMEA', 40.0),
        (2, date '2025-06-12', 'EMEA', 60.0),
        (3, date '2026-02-10', 'EMEA', 100.0),
        (4, date '2026-02-20', 'EMEA', 150.0),
        (5, date '2026-02-28', 'EMEA', 200.0),
        (6, date '2026-03-10', 'EMEA', 300.0)
      ) t(id, created_at, region, amount)`,
      { timeColumn: 'created_at', dimensions: { region: { label: 'Region' } } },
    )
    await engine.saveMetric(owner, {
      id: 'revenue',
      label: 'Revenue',
      model: 'orders',
      sql: 'sum(amount)',
      defaultPeriod: 'this_month',
      defaultGrain: 'day',
    })
    await engine.saveDashboard(owner, {
      id: 'pace_comp',
      title: 'Pace Comparison',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'this_month' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day', follows: 'period' },
      ],
      blocks: [{ id: 'rev_line', title: 'Revenue Over Time', type: 'line', metric: 'revenue' }],
    })

    expect(
      exploreRowsRequestSchema.parse({
        widgetId: 'rev_line',
        comparison: 'previous',
        calculation: { kind: 'cumulative' },
        point: { x: '2026-03-20 00:00:00', comparison: true },
      }).calculation,
    ).toEqual({ kind: 'cumulative' })
    expect(
      exploreRowsRequestSchema.parse({
        widgetId: 'rev_line',
        calculation: { kind: 'rolling', window: 7 },
      }).calculation,
    ).toEqual({ kind: 'rolling', window: 7 })
    expect(() =>
      exploreRowsRequestSchema.parse({ widgetId: 'rev_line', calculation: { kind: 'rolling', window: 0 } }),
    ).toThrow()

    const mar20 = await engine.exploreRows(viewer, 'pace_comp', {
      widgetId: 'rev_line',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-03-20 00:00:00', comparison: true },
    })
    expect(sortedNums(mar20.rows, 'id')).toEqual([4])

    const mar28 = await engine.exploreRows(viewer, 'pace_comp', {
      widgetId: 'rev_line',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-03-28 00:00:00', comparison: true },
    })
    expect(sortedNums(mar28.rows, 'id')).toEqual([5])

    const mar29 = await engine.exploreRows(viewer, 'pace_comp', {
      widgetId: 'rev_line',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-03-29 00:00:00', comparison: true },
    })
    expect(mar29.rows).toEqual([])

    const mar10 = await engine.exploreRows(viewer, 'pace_comp', {
      widgetId: 'rev_line',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-03-10 00:00:00', comparison: true },
    })
    expect(sortedNums(mar10.rows, 'id')).toEqual([3])

    const standaloneMar20 = await engine.exploreMetricRows(viewer, 'revenue', {
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-03-20 00:00:00', comparison: true },
    })
    expect(sortedNums(standaloneMar20.rows, 'id')).toEqual([4])

    const yoyMar20 = await engine.exploreRows(viewer, 'pace_comp', {
      widgetId: 'rev_line',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'year_ago',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-03-20 00:00:00', comparison: true },
    })
    expect(sortedNums(yoyMar20.rows, 'id')).toEqual([1])

    const ytdJun = await engine.exploreRows(viewer, 'pace_comp', {
      widgetId: 'rev_line',
      filters: { period: 'year_to_date', grain: 'month' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-06-01 00:00:00', comparison: true },
    })
    expect(sortedNums(ytdJun.rows, 'id')).toEqual([2])

    const clippedMar20 = await engine.exploreRows(viewer, 'pace_comp', {
      widgetId: 'rev_line',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      point: { x: '2026-03-20 00:00:00', comparison: true },
    })
    expect(clippedMar20.rows).toEqual([])

    const monthGrainCum = await engine.exploreRows(viewer, 'pace_comp', {
      widgetId: 'rev_line',
      filters: { period: 'this_month', grain: 'month' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-03-01 00:00:00', comparison: true },
    })
    expect(sortedNums(monthGrainCum.rows, 'id')).toEqual([3])
  })

  test('aligns extended pace-tail buckets when the comparison month is longer than the current month', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-02-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'orders',
      `select * from (values
        (1, date '2026-01-29', 110.0),
        (2, date '2026-01-31', 120.0),
        (3, date '2026-02-10', 200.0)
      ) t(id, created_at, amount)`,
      { timeColumn: 'created_at' },
    )
    await engine.saveMetric(owner, {
      id: 'revenue',
      label: 'Revenue',
      model: 'orders',
      sql: 'sum(amount)',
      defaultPeriod: 'this_month',
      defaultGrain: 'day',
    })
    await engine.saveDashboard(owner, {
      id: 'short_month_pace',
      title: 'Short Month Pace',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'this_month' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day', follows: 'period' },
      ],
      blocks: [{ id: 'rev_line', title: 'Revenue Over Time', type: 'line', metric: 'revenue' }],
    })

    const day29 = await engine.exploreRows(viewer, 'short_month_pace', {
      widgetId: 'rev_line',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-03-01 00:00:00', comparison: true },
    })
    expect(sortedNums(day29.rows, 'id')).toEqual([1])

    const day31 = await engine.exploreRows(viewer, 'short_month_pace', {
      widgetId: 'rev_line',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
      point: { x: '2026-03-03 00:00:00', comparison: true },
    })
    expect(sortedNums(day31.rows, 'id')).toEqual([2])
  })
})
