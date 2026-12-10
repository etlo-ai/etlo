import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef, DashboardFilter, WidgetDef } from '../shared/types.ts'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'

afterEach(cleanup)

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
]

const ROWS = 'select id, created_at, amount, region from models.orders where {{period: created_at}}'
const FEBRUARY = { period: '2026-02-01..2026-02-28' }

const VS_PREVIOUS = w('vs_previous', 'kpi', {
  rows: ROWS,
  sql: 'select (select sum(amount) from rows) as value, (select sum(amount) from previous_rows) as previous',
})
const VS_YEAR_AGO = w('vs_year_ago', 'kpi', {
  rows: ROWS,
  sql: 'select (select sum(amount) from rows) as value, (select sum(amount) from year_ago_rows) as previous',
})

async function ordersEngine(blocks: WidgetDef[]) {
  const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'orders',
    `select * from (values
      (1, timestamp '2025-02-10 10:00:00', 40, 'EMEA'),
      (2, timestamp '2025-02-20 10:00:00', 60, 'US'),
      (3, timestamp '2026-01-10 10:00:00', 100, 'EMEA'),
      (4, timestamp '2026-01-20 10:00:00', 150, 'US'),
      (5, timestamp '2026-02-05 10:00:00', 200, 'EMEA'),
      (6, timestamp '2026-02-18 10:00:00', 300, 'US'),
      (7, timestamp '2026-03-02 10:00:00', 400, 'EMEA')
    ) as t(id, created_at, amount, region)`,
  )
  const dashboard: DashboardDef = { id: 'kpis', title: 'KPIs', filters: FILTERS, blocks }
  const saved = await engine.saveDashboard(owner, dashboard)
  return { engine, saved }
}

const sumOf = (rows: Record<string, unknown>[], column: string) =>
  rows.reduce((sum, row) => sum + Number(row[column]), 0)

describe('comparison relations beside the widget rows', () => {
  test('a KPI reads previous_rows or year_ago_rows for its comparison value and says what it compared with', async () => {
    const { engine, saved } = await ordersEngine([VS_PREVIOUS, VS_YEAR_AGO])
    expect(saved.result.saved).toBe(true)

    const view = await engine.dashboard(owner, 'kpis', FEBRUARY)
    const [previous, yearAgo] = view.widgets
    expect(previous!.result!.rows).toEqual([{ value: 500, previous: 250 }])
    expect(previous!.comparison).toEqual({ kind: 'previous', from: '2026-01-04', to: '2026-02-01' })
    expect(yearAgo!.result!.rows).toEqual([{ value: 500, previous: 100 }])
    expect(yearAgo!.comparison).toEqual({ kind: 'year_ago', from: '2025-02-01', to: '2025-03-01' })
  })

  test('a narrowing leaves only that value in the comparison value, and the explore result says it has rows behind', async () => {
    const { engine } = await ordersEngine([VS_PREVIOUS, VS_YEAR_AGO])

    const whole = await engine.explore(viewer, 'kpis', { widgetId: 'vs_previous', filters: FEBRUARY })
    expect(whole.widget.result!.rows).toEqual([{ value: 500, previous: 250 }])
    expect(whole.narrowable).toEqual({
      x: null,
      series: null,
      kpi: 'all',
      rowsBehind: true,
      comparisonRows: 'previous',
    })

    const emea = await engine.explore(viewer, 'kpis', {
      widgetId: 'vs_previous',
      filters: FEBRUARY,
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(emea.widget.result!.rows).toEqual([{ value: 200, previous: 100 }])
    expect(emea.narrowable.comparisonRows).toBe('previous')

    const emeaYearAgo = await engine.explore(viewer, 'kpis', {
      widgetId: 'vs_year_ago',
      filters: FEBRUARY,
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(emeaYearAgo.widget.result!.rows).toEqual([{ value: 200, previous: 40 }])
    expect(emeaYearAgo.narrowable.comparisonRows).toBe('year_ago')
  })

  test('all time has no comparison period: the comparison value is empty and has no rows behind', async () => {
    const { engine } = await ordersEngine([
      VS_PREVIOUS,
      w('optional_period', 'kpi', {
        rows: 'select id, created_at, amount, region from models.orders where true [[and {{period: created_at}}]]',
        sql: VS_PREVIOUS.sql,
      }),
    ])

    for (const widgetId of ['vs_previous', 'optional_period']) {
      const allTime = await engine.explore(viewer, 'kpis', { widgetId })
      expect(allTime.widget.result!.rows).toEqual([{ value: 1250, previous: null }])
      expect(allTime.narrowable.kpi).toBe('all')
      expect(allTime.narrowable.comparisonRows).toBeNull()
    }
    const optional = await engine.explore(viewer, 'kpis', { widgetId: 'optional_period', filters: FEBRUARY })
    expect(optional.widget.result!.rows).toEqual([{ value: 500, previous: 250 }])

    await expect(
      engine.exploreRows(viewer, 'kpis', { widgetId: 'vs_previous', point: { comparison: true } }),
    ).rejects.toThrow('The period has no comparison period')
    const value = await engine.exploreRows(viewer, 'kpis', { widgetId: 'vs_previous' })
    expect(value.total).toBe(7)
  })
})

describe("rows behind a KPI's comparison value", () => {
  const idsOf = (rows: Record<string, unknown>[]) =>
    rows.map((row) => Number(row.id)).toSorted((a, b) => a - b)

  test("are the comparison period's rows, in the widget rows' column order, and add up to the comparison value", async () => {
    const { engine } = await ordersEngine([VS_PREVIOUS, VS_YEAR_AGO])
    const comparisonValue = async (widgetId: string) => {
      const explored = await engine.explore(viewer, 'kpis', { widgetId, filters: FEBRUARY })
      return explored.widget.result!.rows[0]!.previous
    }

    const previous = await engine.exploreRows(viewer, 'kpis', {
      widgetId: 'vs_previous',
      filters: FEBRUARY,
      point: { comparison: true },
    })
    expect(previous.columns.map((column) => column.name)).toEqual(['id', 'created_at', 'amount', 'region'])
    expect(idsOf(previous.rows)).toEqual([3, 4])
    expect(sumOf(previous.rows, 'amount')).toBe(Number(await comparisonValue('vs_previous')))

    const yearAgo = await engine.exploreRows(viewer, 'kpis', {
      widgetId: 'vs_year_ago',
      filters: FEBRUARY,
      point: { comparison: true },
    })
    expect(idsOf(yearAgo.rows)).toEqual([1, 2])
    expect(sumOf(yearAgo.rows, 'amount')).toBe(Number(await comparisonValue('vs_year_ago')))

    const value = await engine.exploreRows(viewer, 'kpis', { widgetId: 'vs_previous', filters: FEBRUARY })
    expect(idsOf(value.rows)).toEqual([5, 6])
  })

  test('are read under the narrowings, as the comparison value is', async () => {
    const { engine } = await ordersEngine([VS_PREVIOUS, VS_YEAR_AGO])
    const emea = [{ column: 'region', value: 'EMEA' }]

    const previous = await engine.exploreRows(viewer, 'kpis', {
      widgetId: 'vs_previous',
      filters: FEBRUARY,
      narrowings: emea,
      point: { comparison: true },
    })
    expect(idsOf(previous.rows)).toEqual([3])
    expect(sumOf(previous.rows, 'amount')).toBe(100)

    const yearAgo = await engine.exploreRows(viewer, 'kpis', {
      widgetId: 'vs_year_ago',
      filters: FEBRUARY,
      narrowings: emea,
      point: { comparison: true },
    })
    expect(idsOf(yearAgo.rows)).toEqual([1])
    expect(sumOf(yearAgo.rows, 'amount')).toBe(40)
  })

  test('a sparkline bucketed by the grain placeholder has them; one bucketed another way has none', async () => {
    const { engine, saved } = await ordersEngine([
      w('by_grain', 'kpi', {
        rows: ROWS,
        sql: 'select {{grain: created_at}} as bucket, sum(amount) as value, (select sum(amount) from year_ago_rows) as previous from rows group by 1 order by 1',
      }),
      w('by_hand', 'kpi', {
        rows: ROWS,
        sql: "select date_trunc('month', created_at) as bucket, sum(amount) as value, (select sum(amount) from year_ago_rows) as previous from rows group by 1 order by 1",
      }),
    ])
    expect(saved.result.saved).toBe(true)
    const twoMonths = { period: '2026-01-01..2026-02-28' }

    const byGrain = await engine.explore(viewer, 'kpis', { widgetId: 'by_grain', filters: twoMonths })
    expect(byGrain.widget.result!.rows.map((row) => [row.value, row.previous])).toEqual([
      [250, 100],
      [500, 100],
    ])
    expect(byGrain.narrowable.kpi).toBe('last-bucket')
    expect(byGrain.narrowable.comparisonRows).toBe('year_ago')
    const behind = await engine.exploreRows(viewer, 'kpis', {
      widgetId: 'by_grain',
      filters: twoMonths,
      point: { comparison: true },
    })
    expect(idsOf(behind.rows)).toEqual([1, 2])

    const byHand = await engine.explore(viewer, 'kpis', { widgetId: 'by_hand', filters: twoMonths })
    expect(byHand.narrowable.comparisonRows).toBeNull()
    await expect(
      engine.exploreRows(viewer, 'kpis', {
        widgetId: 'by_hand',
        filters: twoMonths,
        point: { comparison: true },
      }),
    ).rejects.toThrow('is not bucketed by {{grain}}')
  })

  test('are refused by name where there are none', async () => {
    const { engine, saved } = await ordersEngine([
      VS_PREVIOUS,
      w('no_rows', 'kpi', {
        sql: 'select sum(amount) filter (where {{period: created_at}}) as value, sum(amount) filter (where {{period.previous: created_at}}) as previous from models.orders',
      }),
      w('by_placeholder', 'kpi', {
        rows: 'select id, created_at, amount, region from models.orders',
        sql: 'select sum(amount) filter (where {{period: created_at}}) as value, sum(amount) filter (where {{period.previous: created_at}}) as previous from rows',
      }),
      w('both', 'kpi', {
        rows: ROWS,
        sql: 'select (select sum(amount) from rows) as value, (select sum(amount) from previous_rows) as previous, (select sum(amount) from year_ago_rows) as year_ago',
      }),
      w('chart', 'bar', {
        rows: ROWS,
        sql: 'select region, sum(amount) as revenue, (select sum(amount) from previous_rows as earlier where earlier.region = rows.region) as revenue_before from rows group by region order by 1',
        x: 'region',
        y: ['revenue', 'revenue_before'],
      }),
    ])
    expect(saved.result.saved).toBe(true)
    const comparisonRowsOf = (widgetId: string, point: { x?: string } = {}) =>
      engine.exploreRows(viewer, 'kpis', {
        widgetId,
        filters: FEBRUARY,
        point: { ...point, comparison: true },
      })

    await expect(comparisonRowsOf('no_rows')).rejects.toThrow('does not state its rows')
    await expect(comparisonRowsOf('by_placeholder')).rejects.toThrow(
      'KPI "by_placeholder" does not read previous_rows or year_ago_rows',
    )
    await expect(comparisonRowsOf('both')).rejects.toThrow(
      'KPI "both" reads both previous_rows and year_ago_rows',
    )
    await expect(comparisonRowsOf('chart', { x: 'EMEA' })).rejects.toThrow(
      `Widget "chart" is a bar widget; only a KPI's comparison value has rows behind`,
    )
    await expect(comparisonRowsOf('vs_previous', { x: '2026-02-01 00:00:00' })).rejects.toThrow(
      'send it without "x" or "series"',
    )

    const chart = await engine.explore(viewer, 'kpis', { widgetId: 'chart', filters: FEBRUARY })
    expect(chart.widget.result!.rows).toEqual([
      { region: 'EMEA', revenue: 200, revenue_before: 100 },
      { region: 'US', revenue: 300, revenue_before: 150 },
    ])
    for (const widgetId of ['no_rows', 'by_placeholder', 'both', 'chart']) {
      const explored = await engine.explore(viewer, 'kpis', { widgetId, filters: FEBRUARY })
      expect(explored.narrowable.comparisonRows).toBeNull()
    }
  })
})
