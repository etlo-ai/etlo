import { parseDay } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef } from '../shared/types.ts'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'
import { timeSeriesEngine } from './explore-time-series-fixtures.ts'

afterEach(cleanup)

const d = (text: string) => parseDay(text)!

describe('explore rolling average and lookback', () => {
  test('applies leading lookback on bucket 1, averages present values without synthetic zeros, and preserves rawSeries', async () => {
    const engine = await timeSeriesEngine('2026-03-15T12:00:00Z')
    const rolling = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      calculation: { kind: 'rolling', window: 7 },
    })
    expect(rolling.widget.error).toBeNull()
    expect(rolling.sql).toContain('2026-02-23')
    expect(rolling.widget.result!.rows).toHaveLength(4)
    expect(rolling.widget.result!.rows.map((row) => row.revenue)).toEqual([40, 50, 55, 400 / 6])
    expect(rolling.rawSeries).toEqual([
      { bucket: d('2026-03-01'), value: 70 },
      { bucket: d('2026-03-02'), value: 80 },
      { bucket: d('2026-03-03'), value: null },
      { bucket: d('2026-03-04'), value: 100 },
    ])
  })

  test('combines rolling average with comparison lookback on both periods and falls back gracefully on all_time', async () => {
    const engine = await timeSeriesEngine('2026-03-15T12:00:00Z')
    const combined = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'rolling', window: 7 },
    })
    expect(combined.widget.error).toBeNull()
    expect(combined.sql).toContain('2026-02-23')
    expect(combined.comparisonSql).toContain('2026-02-19')
    expect(combined.comparisonData!.points[0]!.comparisonBucket).toBe(d('2026-02-25'))
    expect(combined.comparisonData!.points[0]!.comparisonValue).toBe((80 + 10 + 20 + 30) / 4)

    const allTimeRolling = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'all_time', grain: 'month' },
      calculation: { kind: 'rolling', window: 3 },
    })
    expect(allTimeRolling.widget.error).toBeNull()
    const janRow = allTimeRolling.widget.result!.rows.find((row) => String(row.bucket).startsWith('2026-01'))
    expect(janRow?.revenue).toBe((200 + 300 + 120) / 3)

    const weeklyRolling = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-15', grain: 'week' },
      calculation: { kind: 'rolling', window: 4 },
    })
    expect(weeklyRolling.widget.error).toBeNull()
    expect(weeklyRolling.sql).toContain('2026-02-02')

    const quarterlyRolling = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-01-01..2026-03-31', grain: 'quarter' },
      calculation: { kind: 'rolling', window: 4 },
    })
    expect(quarterlyRolling.widget.error).toBeNull()
    expect(quarterlyRolling.sql).toContain('2025-04-01')

    const breakdownRolling = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_rows',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      breakdown: 'region',
      calculation: { kind: 'rolling', window: 7 },
    })
    expect(breakdownRolling.widget.error).toBeNull()
    expect(breakdownRolling.rawSeries).toBeNull()
    const emeaMar1 = breakdownRolling.widget.result!.rows.find(
      (row) => row.bd === 'EMEA' && String(row.bucket).startsWith('2026-03-01'),
    )
    expect(emeaMar1?.revenue).toBe(40)
  })
})

describe('explore cumulative and running-preset pace tail', () => {
  test('carries running totals flat across empty buckets and works alongside a breakdown', async () => {
    const engine = await timeSeriesEngine('2026-03-15T12:00:00Z')
    const cum = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      calculation: { kind: 'cumulative' },
    })
    expect(cum.widget.error).toBeNull()
    expect(cum.widget.result!.rows.map((row) => row.revenue)).toEqual([70, 150, 150, 250])

    const withBreakdown = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_rows',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      breakdown: 'region',
      calculation: { kind: 'cumulative' },
    })
    expect(withBreakdown.widget.error).toBeNull()
    const emea = withBreakdown.widget
      .result!.rows.filter((row) => row.bd === 'EMEA')
      .map((row) => row.revenue)
    const us = withBreakdown.widget.result!.rows.filter((row) => row.bd === 'US').map((row) => row.revenue)
    expect(emea).toEqual([70, 70, 70, 170])
    expect(us).toEqual([0, 80, 80, 80])
  })

  test('extends running calendar presets through period end with full prior-period pace tail while keeping headline bounds to-date', async () => {
    const engine = await timeSeriesEngine('2026-03-15T12:00:00Z')
    const pace = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    expect(pace.widget.error).toBeNull()
    expect(pace.comparisonData!.period).toEqual({ first: d('2026-02-01'), last: d('2026-02-15') })
    expect(pace.comparisonData!.fullPeriod).toEqual({ first: d('2026-02-01'), last: d('2026-02-28') })
    expect(pace.widget.comparison).toEqual({ kind: 'previous', from: '2026-02-01', to: '2026-02-16' })
    expect(pace.comparisonData!.paceTarget).toBe(440)
    expect(pace.comparisonData!.points).toHaveLength(31)

    const mar15 = pace.comparisonData!.points[14]!
    expect(mar15.bucket).toBe(d('2026-03-15'))
    expect(mar15.paceTail).toBe(false)
    expect(pace.widget.result!.rows[14]!.revenue).toBe(750)
    expect(mar15.comparisonValue).toBe(150)

    const mar20 = pace.comparisonData!.points[19]!
    expect(mar20.bucket).toBe(d('2026-03-20'))
    expect(mar20.paceTail).toBe(true)
    expect(pace.widget.result!.rows[19]!.revenue).toBeNull()
    expect(mar20.comparisonBucket).toBe(d('2026-02-20'))
    expect(mar20.comparisonValue).toBe(230)
    expect(mar20.delta).toBeNull()

    const mar28 = pace.comparisonData!.points[27]!
    expect(mar28.comparisonBucket).toBe(d('2026-02-28'))
    expect(mar28.comparisonValue).toBe(440)

    const mar29 = pace.comparisonData!.points[28]!
    expect(mar29.comparisonBucket).toBeNull()
    expect(mar29.comparisonValue).toBeNull()

    const ytdPace = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'year_to_date', grain: 'month' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    expect(ytdPace.comparisonData!.period).toEqual({ first: d('2025-01-01'), last: d('2025-03-15') })
    expect(ytdPace.comparisonData!.fullPeriod).toEqual({ first: d('2025-01-01'), last: d('2025-12-31') })
    expect(ytdPace.comparisonData!.points).toHaveLength(12)
    expect(ytdPace.comparisonData!.points[2]!.paceTail).toBe(false)
    expect(ytdPace.comparisonData!.points[3]!.paceTail).toBe(true)
    expect(ytdPace.comparisonData!.paceTarget).toBe(810)

    const emptyMonthEngine = await timeSeriesEngine('2026-06-15T12:00:00Z')
    const emptyPace = await emptyMonthEngine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    expect(emptyPace.widget.error).toBeNull()
    expect(emptyPace.widget.result!.rows).toEqual([])
    expect(emptyPace.comparisonData).toEqual({
      kind: 'previous',
      period: { first: d('2026-05-01'), last: d('2026-05-15') },
      fullPeriod: { first: d('2026-05-01'), last: d('2026-05-31') },
      paceTarget: 0,
      points: [],
    })
  })

  test('completePeriodsOnly drops the open bucket from result, comparisonData and rawSeries in sync', async () => {
    const engine = await timeSeriesEngine('2026-03-15T12:00:00Z')
    const cut = await engine.explore(viewer, 'metrics', {
      widgetId: 'complete_only',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'rolling', window: 7 },
    })
    expect(cut.widget.error).toBeNull()
    expect(cut.widget.result!.rows).toHaveLength(14)
    expect(cut.comparisonData!.points).toHaveLength(14)
    expect(cut.rawSeries).toHaveLength(14)
    expect(cut.comparisonData!.points.at(-1)!.bucket).toBe(d('2026-03-14'))
  })

  test('computes sparse all_time rolling average by calendar bucket distance rather than array index (C5)', async () => {
    const engine = await openTestEngine({ blank: true, clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'sparse_events',
      `select * from (values
        (timestamp '2000-01-01 10:00:00', 1000),
        (timestamp '2020-01-01 10:00:00', 10),
        (timestamp '2020-01-04 10:00:00', 20)
      ) as t(created_at, amount)`,
    )
    const dashboard: DashboardDef = {
      id: 'sparse',
      title: 'Sparse',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day' },
      ],
      blocks: [
        {
          id: 'rev',
          title: 'Revenue',
          type: 'line',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as revenue from models.sparse_events where {{period: created_at}} group by 1 order by 1',
          x: 'bucket',
          y: 'revenue',
        },
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const rolled = await engine.explore(viewer, 'sparse', {
      widgetId: 'rev',
      filters: { period: 'all_time', grain: 'day' },
      calculation: { kind: 'rolling', window: 7 },
    })
    expect(rolled.widget.error).toBeNull()
    expect(rolled.widget.result!.rows.map((row) => row.revenue)).toEqual([1000, 10, 15])
  })

  test('surfaces an error instead of carrying a truncated cumulative total flat across missing tail buckets (C6)', async () => {
    const engine = await openTestEngine({ blank: true, clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'dense_multi',
      `select
        timestamp '2022-01-01 00:00:00' + interval (d) day as created_at,
        's' || s as series_name,
        10 as amount
      from range(0, 1100) t(d), range(1, 6) u(s)`,
    )
    const dashboard: DashboardDef = {
      id: 'truncated_calc',
      title: 'Truncated Calc',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2022-01-01..2025-01-04' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day' },
      ],
      blocks: [
        {
          id: 'multi',
          title: 'Multi',
          type: 'line',
          sql: 'select {{grain: created_at}} as bucket, series_name, sum(amount) as revenue from models.dense_multi where {{period: created_at}} group by 1, 2 order by 1, 2',
          x: 'bucket',
          y: 'revenue',
          series: 'series_name',
        },
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const cum = await engine.explore(viewer, 'truncated_calc', {
      widgetId: 'multi',
      filters: { period: '2022-01-01..2025-01-04', grain: 'day' },
      calculation: { kind: 'cumulative' },
    })
    expect(cum.widget.error).toMatch(/5,000 rows|truncated/i)
    expect(cum.widget.result).toBeNull()
  })

  test('refuses multi-series cumulative expansion when buckets times series exceeds MAX_WIDGET_ROWS', async () => {
    const engine = await openTestEngine({ blank: true, clock: () => new Date('2026-04-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'sparse_many_series',
      `select
        timestamp '2026-01-01 00:00:00' + interval (i % 100) day as created_at,
        's_' || cast(i as varchar) as series_name,
        10.0 as amount
      from range(0, 100) t(i)`,
    )
    const dashboard: DashboardDef = {
      id: 'wide_series_calc',
      title: 'Wide Series Calc',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-01-10' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'day' },
      ],
      blocks: [
        {
          id: 'multi',
          title: 'Multi',
          type: 'line',
          sql: 'select {{grain: created_at}} as bucket, series_name, sum(amount) as revenue from models.sparse_many_series where {{period: created_at}} group by 1, 2 order by 1, 2',
          x: 'bucket',
          y: 'revenue',
          series: 'series_name',
        },
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const cum = await engine.explore(viewer, 'wide_series_calc', {
      widgetId: 'multi',
      filters: { period: '2026-01-01..2026-04-10', grain: 'day' },
      calculation: { kind: 'cumulative' },
    })
    expect(cum.widget.error).toMatch(/5,000 rows/)
    expect(cum.widget.result).toBeNull()
  })
})
