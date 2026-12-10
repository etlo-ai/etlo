import { parseDay } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, viewer } from '../testing/harness.ts'
import { timeSeriesEngine } from './explore-time-series-fixtures.ts'

afterEach(cleanup)

const d = (text: string) => parseDay(text)!

describe('explore comparison alignment', () => {
  test('aligns previous and year_ago by calendar offset without shifting sparse missing days, and respects filters and narrowings', async () => {
    const engine = await timeSeriesEngine('2026-03-15T12:00:00Z')

    const prev = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      comparison: 'previous',
    })
    expect(prev.widget.error).toBeNull()
    expect(prev.comparison).toBe('previous')
    expect(prev.comparisonSql).toContain('2026-02-25')
    expect(prev.comparisonSql).toContain('2026-03-01')
    expect(prev.comparisonData).not.toBeNull()
    expect(prev.comparisonData!.period).toEqual({ first: d('2026-02-25'), last: d('2026-02-28') })
    expect(prev.comparisonData!.points).toEqual([
      {
        bucket: d('2026-03-01'),
        comparisonBucket: d('2026-02-25'),
        comparisonValue: 30,
        delta: 40,
        deltaPercent: 40 / 30,
        paceTail: false,
      },
      {
        bucket: d('2026-03-02'),
        comparisonBucket: d('2026-02-26'),
        comparisonValue: 40,
        delta: 40,
        deltaPercent: 1,
        paceTail: false,
      },
      {
        bucket: d('2026-03-03'),
        comparisonBucket: d('2026-02-27'),
        comparisonValue: 50,
        delta: null,
        deltaPercent: null,
        paceTail: false,
      },
      {
        bucket: d('2026-03-04'),
        comparisonBucket: d('2026-02-28'),
        comparisonValue: 60,
        delta: 40,
        deltaPercent: 40 / 60,
        paceTail: false,
      },
    ])
    expect(prev.widget.result!.rows.map((row) => row.revenue)).toEqual([70, 80, null, 100])

    const yoy = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day', region: ['EMEA'] },
      comparison: 'year_ago',
    })
    expect(yoy.comparisonData!.period).toEqual({ first: d('2025-03-01'), last: d('2025-03-04') })
    expect(yoy.widget.result!.rows.map((row) => row.revenue)).toEqual([70, null, null, 100])
    expect(yoy.comparisonData!.points.map((point) => point.comparisonValue)).toEqual([50, null, null, null])

    const narrowed = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_rows',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      breakdown: null,
      narrowings: [{ column: 'region', value: 'US' }],
      comparison: 'previous',
    })
    expect(narrowed.widget.error).toBeNull()
    expect(narrowed.widget.result!.rows.map((row) => row.revenue)).toEqual([null, 80, null, null])
    expect(narrowed.comparisonData!.points.map((point) => point.comparisonValue)).toEqual([
      null,
      null,
      null,
      null,
    ])
  })

  test('aligns unequal calendar spans cleanly without duplicating or distorting dates', async () => {
    const engine = await timeSeriesEngine('2026-04-05T12:00:00Z')
    const marVsFeb = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'last_month', grain: 'day' },
      comparison: 'previous',
    })
    expect(marVsFeb.comparisonData!.points).toHaveLength(31)
    expect(marVsFeb.comparisonData!.points[0]!.bucket).toBe(d('2026-03-01'))
    expect(marVsFeb.comparisonData!.points[0]!.comparisonBucket).toBe(d('2026-02-01'))
    expect(marVsFeb.comparisonData!.points[27]!.bucket).toBe(d('2026-03-28'))
    expect(marVsFeb.comparisonData!.points[27]!.comparisonBucket).toBe(d('2026-02-28'))
    expect(marVsFeb.comparisonData!.points[28]!.bucket).toBe(d('2026-03-29'))
    expect(marVsFeb.comparisonData!.points[28]!.comparisonBucket).toBeNull()
    expect(marVsFeb.comparisonData!.points[30]!.bucket).toBe(d('2026-03-31'))
    expect(marVsFeb.comparisonData!.points[30]!.comparisonBucket).toBeNull()

    const novEngine = await timeSeriesEngine('2026-12-05T12:00:00Z')
    const novVsOct = await novEngine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'last_month', grain: 'day' },
      comparison: 'previous',
    })
    expect(novVsOct.comparisonData!.points).toHaveLength(30)
    expect(novVsOct.comparisonData!.points[0]!.bucket).toBe(d('2026-11-01'))
    expect(novVsOct.comparisonData!.points[0]!.comparisonBucket).toBe(d('2026-10-01'))
    expect(novVsOct.comparisonData!.points[4]!.comparisonValue).toBe(400)
    expect(novVsOct.widget.result!.rows[4]!.revenue).toBe(500)
    expect(novVsOct.comparisonData!.points[29]!.bucket).toBe(d('2026-11-30'))
    expect(novVsOct.comparisonData!.points[29]!.comparisonBucket).toBe(d('2026-10-30'))

    const novPace = await novEngine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-11-01..2026-11-30', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    expect(novPace.comparisonData!.paceTarget).toBeNull()

    const novThisMonthEngine = await timeSeriesEngine('2026-11-10T12:00:00Z')
    const novThisMonthPace = await novThisMonthEngine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'this_month', grain: 'day' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    expect(novThisMonthPace.comparisonData!.paceTarget).toBe(450)
    expect(novThisMonthPace.comparisonData!.points).toHaveLength(31)
    expect(novThisMonthPace.widget.result!.rows).toHaveLength(31)
    expect(novThisMonthPace.comparisonData!.points.at(-1)).toEqual({
      bucket: d('2026-12-01'),
      comparisonBucket: d('2026-10-31'),
      comparisonValue: 450,
      delta: null,
      deltaPercent: null,
      paceTail: true,
    })

    const novThisMonthByMonth = await novThisMonthEngine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'this_month', grain: 'month' },
      comparison: 'previous',
      calculation: { kind: 'cumulative' },
    })
    expect(novThisMonthByMonth.comparisonData!.paceTarget).toBeNull()
    expect(novThisMonthByMonth.comparisonData!.fullPeriod).toBeNull()
    expect(novThisMonthByMonth.comparisonData!.period).toEqual({
      first: d('2026-10-01'),
      last: d('2026-10-10'),
    })
    expect(novThisMonthByMonth.comparisonData!.points).toEqual([
      {
        bucket: d('2026-11-01'),
        comparisonBucket: d('2026-10-01'),
        comparisonValue: 400,
        delta: 100,
        deltaPercent: 0.25,
        paceTail: false,
      },
    ])
  })
})

describe('explore availability, guardrails and caching', () => {
  test('reports accurate availability metadata and rejects disallowed comparison or calculation requests', async () => {
    const engine = await timeSeriesEngine('2026-03-15T12:00:00Z')

    const kpi = await engine.explore(viewer, 'metrics', { widgetId: 'kpi_total' })
    expect(kpi.comparisonAvailability).toEqual({ status: 'ineligible' })
    expect(kpi.calculationAvailability).toEqual({
      cumulative: { status: 'ineligible' },
      rolling: { status: 'ineligible' },
    })

    const multiY = await engine.explore(viewer, 'metrics', { widgetId: 'multi_y' })
    expect(multiY.comparisonAvailability).toEqual({ status: 'ineligible' })
    expect(multiY.calculationAvailability.cumulative).toEqual({ status: 'available' })
    await expect(
      engine.explore(viewer, 'metrics', { widgetId: 'multi_y', comparison: 'previous' }),
    ).rejects.toThrow(/single-series/i)

    const alreadyCompared = await engine.explore(viewer, 'metrics', { widgetId: 'already_compared' })
    expect(alreadyCompared.comparisonAvailability).toEqual({ status: 'ineligible' })
    await expect(
      engine.explore(viewer, 'metrics', { widgetId: 'already_compared', comparison: 'previous' }),
    ).rejects.toThrow(/already/i)

    const activeBreakdown = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_rows',
      breakdown: 'region',
    })
    expect(activeBreakdown.comparisonAvailability).toEqual({
      status: 'disabled',
      reason: 'active_breakdown',
    })
    await expect(
      engine.explore(viewer, 'metrics', {
        widgetId: 'rev_rows',
        breakdown: 'region',
        comparison: 'previous',
      }),
    ).rejects.toThrow(/breakdown/i)

    const allTime = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'all_time', grain: 'day' },
    })
    expect(allTime.comparisonAvailability).toEqual({
      status: 'disabled',
      reason: 'unbounded_period',
    })
    await expect(
      engine.explore(viewer, 'metrics', {
        widgetId: 'rev_standalone',
        filters: { period: 'all_time', grain: 'day' },
        comparison: 'previous',
      }),
    ).rejects.toThrow(/pick a bounded period first/i)

    const pct = await engine.explore(viewer, 'metrics', { widgetId: 'rate_pct' })
    expect(pct.calculationAvailability.cumulative).toEqual({
      status: 'disabled',
      reason: 'percent_format',
    })
    await expect(
      engine.explore(viewer, 'metrics', { widgetId: 'rate_pct', calculation: { kind: 'cumulative' } }),
    ).rejects.toThrow(/choose Default or a rolling average/i)

    const colPct = await engine.explore(viewer, 'metrics', { widgetId: 'col_pct' })
    expect(colPct.calculationAvailability.cumulative).toEqual({
      status: 'disabled',
      reason: 'percent_format',
    })
    await expect(
      engine.explore(viewer, 'metrics', { widgetId: 'col_pct', calculation: { kind: 'cumulative' } }),
    ).rejects.toThrow(/percent/i)

    const yearly = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: 'this_month', grain: 'year' },
    })
    expect(yearly.calculationAvailability.rolling).toEqual({
      status: 'disabled',
      reason: 'year_grain',
    })
    await expect(
      engine.explore(viewer, 'metrics', {
        widgetId: 'rev_standalone',
        filters: { period: 'this_month', grain: 'year' },
        calculation: { kind: 'rolling', window: 7 },
      }),
    ).rejects.toThrow(/year grain/i)

    await expect(
      engine.explore(viewer, 'metrics', {
        widgetId: 'rev_standalone',
        filters: { period: 'this_month', grain: 'day' },
        calculation: { kind: 'rolling', window: 5 },
      }),
    ).rejects.toThrow(/not allowed/i)
  })

  test('caches explore comparison and calculation variants separately without colliding with or evicting dashboard cache', async () => {
    const engine = await timeSeriesEngine('2026-03-15T12:00:00Z')

    const dashBefore = await engine.dashboard(viewer, 'metrics')
    expect(dashBefore.widgets[0]!.cached).toBe(true)

    const plain = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
    })
    const withPrev = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      comparison: 'previous',
    })
    const withCum = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      calculation: { kind: 'cumulative' },
    })
    const withPrevHit = await engine.explore(viewer, 'metrics', {
      widgetId: 'rev_standalone',
      filters: { period: '2026-03-01..2026-03-04', grain: 'day' },
      comparison: 'previous',
    })

    expect(plain.comparisonData).toBeNull()
    expect(withPrev.comparisonData).not.toBeNull()
    expect(withPrev.widget.cached).toBe(false)
    expect(withPrevHit.widget.cached).toBe(true)
    expect(withPrevHit.comparisonData).toEqual(withPrev.comparisonData)
    expect(withCum.widget.result!.rows.map((row) => row.revenue)).toEqual([70, 150, 150, 250])

    const dashAfter = await engine.dashboard(viewer, 'metrics')
    expect(dashAfter.widgets[0]!.cached).toBe(true)
  })
})
