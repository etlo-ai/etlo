import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef, DashboardFilter } from '../shared/types.ts'
import { cleanup, openTestEngine, owner, viewer, workspaceOf } from '../testing/harness.ts'
import { w } from './dashboards-fixtures.ts'
import { resolveWidget } from './compile/index.ts'
import { narrowable } from './rows-behind/index.ts'
import { emptyQuery } from './filters.ts'

afterEach(cleanup)

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
]

async function kpiEngine() {
  const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'orders',
    `select * from (values
      (1, timestamp '2026-01-10 10:00:00', 100, 'EMEA'),
      (2, timestamp '2026-01-20 10:00:00', 150, 'US'),
      (3, timestamp '2026-02-05 10:00:00', 200, 'EMEA'),
      (4, timestamp '2026-02-18 10:00:00', 300, 'US'),
      (5, timestamp '2026-03-02 10:00:00', 400, 'EMEA')
    ) as t(id, created_at, amount, region)`,
  )
  return engine
}

describe('KPI rows behind', () => {
  test('returns all widget rows for a scalar KPI, last bucket rows for a grain sparkline, honors completePeriodsOnly, and refuses non-grain sparklines and comparison', async () => {
    const engine = await kpiEngine()
    const rows = 'select id, created_at, amount, region from models.orders where {{period: created_at}}'
    const dashboard: DashboardDef = {
      id: 'kpis',
      title: 'KPIs',
      filters: FILTERS,
      blocks: [
        w('total_rev', 'kpi', {
          rows,
          sql: 'select sum(amount) as value from rows',
        }),
        w('spark_grain', 'kpi', {
          rows,
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as value from rows group by 1 order by 1',
        }),
        w('spark_complete', 'kpi', {
          rows,
          completePeriodsOnly: true,
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as value from rows group by 1 order by 1',
        }),
        w('spark_manual', 'kpi', {
          rows,
          sql: "select date_trunc('month', created_at) as bucket, sum(amount) as value from rows group by 1 order by 1",
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const allRows = await engine.exploreRows(viewer, 'kpis', { widgetId: 'total_rev' })
    expect(allRows.total).toBe(5)
    expect(allRows.rows.reduce((sum, r) => sum + Number(r.amount), 0)).toBe(1150)

    const narrowedKpi = await engine.exploreRows(viewer, 'kpis', {
      widgetId: 'total_rev',
      narrowings: [{ column: 'region', value: 'EMEA' }],
    })
    expect(narrowedKpi.total).toBe(3)
    expect(narrowedKpi.rows.reduce((sum, r) => sum + Number(r.amount), 0)).toBe(700)

    const sparkLast = await engine.exploreRows(viewer, 'kpis', { widgetId: 'spark_grain' })
    expect(sparkLast.rows.map((r) => r.id)).toEqual([5])

    const sparkFeb = await engine.exploreRows(viewer, 'kpis', {
      widgetId: 'spark_grain',
      point: { x: '2026-02-01 00:00:00' },
    })
    expect(sparkFeb.rows.map((r) => Number(r.id)).toSorted((a, b) => a - b)).toEqual([3, 4])

    const sparkComplete = await engine.exploreRows(viewer, 'kpis', { widgetId: 'spark_complete' })
    expect(sparkComplete.rows.map((r) => Number(r.id)).toSorted((a, b) => a - b)).toEqual([3, 4])

    await expect(engine.exploreRows(viewer, 'kpis', { widgetId: 'spark_manual' })).rejects.toThrow(
      /sparkline.*grain/i,
    )
    await expect(
      engine.exploreRows(viewer, 'kpis', { widgetId: 'total_rev', point: { comparison: true } }),
    ).rejects.toThrow(/comparison/i)
    await expect(
      engine.exploreRows(viewer, 'kpis', { widgetId: 'total_rev', point: { series: 'EMEA' } }),
    ).rejects.toThrow(/series/i)
  })

  test('aligns 1-row grain KPI narrowability, completePeriodsOnly open-bucket exclusion, missing grainColumn refusal, and chart missing-x refusal end-to-end', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
    await engine.saveModel(
      owner,
      'two_months',
      `select * from (values
        (1, timestamp '2026-02-10 10:00:00', 200),
        (2, timestamp '2026-03-05 10:00:00', 400)
      ) as t(id, created_at, amount)`,
    )
    const kpiComplete = w('kpi_complete', 'kpi', {
      rows: 'select id, created_at, amount from models.two_months where {{period: created_at}}',
      completePeriodsOnly: true,
      sql: 'select {{grain: created_at}} as bucket, sum(amount) as value from rows group by 1 order by 1',
    })
    const kpiMissingGrain = w('kpi_missing_grain', 'kpi', {
      rows: 'select id, amount from models.two_months',
      completePeriodsOnly: true,
      sql: 'select {{grain: m.created_at}} as bucket, sum(r.amount) as value from rows r join models.two_months m on m.id = r.id group by 1 order by 1',
    })
    const chartNoX = w('chart_no_x', 'line', {
      rows: 'select id, created_at, amount from models.two_months',
      sql: 'select {{grain: created_at}} as bucket, sum(amount) as total from rows group by 1 order by 1',
      y: 'total',
    })

    const savedValid = await engine.saveDashboard(owner, {
      id: 'one_bucket_kpi',
      title: 'One Bucket KPI',
      filters: FILTERS,
      blocks: [kpiComplete],
    })
    expect(savedValid.result.saved).toBe(true)

    const exploredComplete = await engine.explore(viewer, 'one_bucket_kpi', { widgetId: 'kpi_complete' })
    expect(exploredComplete.widget.result!.rows).toHaveLength(1)
    expect(exploredComplete.narrowable).toEqual({
      x: { kind: 'bucket', column: 'created_at' },
      series: null,
      kpi: 'last-bucket',
      rowsBehind: true,
      comparisonRows: null,
    })

    const closedRows = await engine.exploreRows(viewer, 'one_bucket_kpi', { widgetId: 'kpi_complete' })
    expect(closedRows.rows.map((r) => r.id)).toEqual([1])

    const savedMissingGrain = await engine.saveDashboard(owner, {
      id: 'bad_grain_kpi',
      title: 'Bad Grain KPI',
      filters: FILTERS,
      blocks: [kpiMissingGrain],
    })
    expect(savedMissingGrain.result.saved).toBe(false)

    const savedNoX = await engine.saveDashboard(owner, {
      id: 'bad_no_x',
      title: 'Bad No X',
      filters: FILTERS,
      blocks: [chartNoX],
    })
    expect(savedNoX.result.saved).toBe(false)

    await workspaceOf(engine).saveDashboard({
      id: 'broken_shapes',
      title: 'Broken Shapes',
      filters: FILTERS,
      blocks: [kpiMissingGrain, chartNoX],
    })

    const exploredMissingGrain = await engine.explore(viewer, 'broken_shapes', {
      widgetId: 'kpi_missing_grain',
    })
    expect(exploredMissingGrain.widget.result!.rows).toHaveLength(1)
    expect(exploredMissingGrain.narrowable).toEqual({
      x: null,
      series: null,
      kpi: null,
      rowsBehind: false,
      comparisonRows: null,
    })
    await expect(
      engine.exploreRows(viewer, 'broken_shapes', { widgetId: 'kpi_missing_grain' }),
    ).rejects.toThrow(/bucket column "created_at"/i)

    const exploredNoX = await engine.explore(viewer, 'broken_shapes', { widgetId: 'chart_no_x' })
    expect(exploredNoX.narrowable).toEqual({
      x: null,
      series: null,
      kpi: null,
      rowsBehind: false,
      comparisonRows: null,
    })
    await expect(
      engine.exploreRows(viewer, 'broken_shapes', {
        widgetId: 'chart_no_x',
        point: { x: '2026-02-01 00:00:00' },
      }),
    ).rejects.toThrow(/declares no x/i)
  })
})

describe('all-or-nothing refusals, limit Other, ties, and narrowableParts', () => {
  test('refuses missing rows, table widgets, unnarrowable x/grain/series columns, missing point parts, and synthetic limit Other', async () => {
    const engine = await kpiEngine()
    await workspaceOf(engine).saveDashboard({
      id: 'bad',
      title: 'Bad',
      filters: FILTERS,
      blocks: [
        w('no_rows', 'bar', {
          sql: 'select region, sum(amount) as rev from models.orders group by 1',
          x: 'region',
          y: 'rev',
        }),
        w('tbl', 'table', {
          rows: 'select id, amount, region from models.orders',
          sql: 'select * from rows',
        }),
        w('missing_x', 'bar', {
          rows: 'select id, amount from models.orders',
          sql: "select 'all' as bucket_x, sum(amount) as rev from rows group by 1",
          x: 'bucket_x',
          y: 'rev',
        }),
        w('missing_series', 'bar', {
          rows: 'select id, amount, region from models.orders',
          sql: "select region, 'tier1' as tier, sum(amount) as rev from rows group by all",
          x: 'region',
          y: 'rev',
          series: 'tier',
        }),
        w('missing_grain', 'line', {
          rows: 'select id, amount from models.orders',
          sql: 'select {{grain: created_at}} as bucket, sum(amount) as rev from models.orders group by 1',
          x: 'bucket',
          y: 'rev',
        }),
        w('limited', 'bar', {
          rows: 'select id, amount, region from models.orders',
          sql: 'select region, sum(amount) as rev from rows group by 1 order by 2 desc',
          x: 'region',
          y: 'rev',
          limit: 1,
        }),
      ],
    })

    await expect(
      engine.exploreRows(viewer, 'bad', { widgetId: 'no_rows', point: { x: 'EMEA' } }),
    ).rejects.toThrow(/does not state its rows/i)
    await expect(engine.exploreRows(viewer, 'bad', { widgetId: 'tbl', point: { x: '1' } })).rejects.toThrow(
      /table/i,
    )
    await expect(
      engine.exploreRows(viewer, 'bad', { widgetId: 'missing_x', point: { x: 'all' } }),
    ).rejects.toThrow(/x column "bucket_x"/i)
    await expect(
      engine.exploreRows(viewer, 'bad', {
        widgetId: 'missing_series',
        point: { x: 'EMEA', series: 'tier1' },
      }),
    ).rejects.toThrow(/series column "tier"/i)
    await expect(
      engine.exploreRows(viewer, 'bad', { widgetId: 'missing_grain', point: { x: '2026-01-01 00:00:00' } }),
    ).rejects.toThrow(/bucket column "created_at"/i)
    await expect(
      engine.exploreRows(viewer, 'bad', { widgetId: 'limited', point: { x: 'Other' } }),
    ).rejects.toThrow(/limit/i)
    await expect(engine.exploreRows(viewer, 'bad', { widgetId: 'limited', point: {} })).rejects.toThrow(
      /missing "x"/i,
    )
    await expect(
      engine.exploreRows(viewer, 'bad', { widgetId: 'limited', point: { x: 'EMEA', series: 'pro' } }),
    ).rejects.toThrow(/series/i)
  })

  test('breaks ties deterministically by ascending value and treats Other literally when five or fewer breakdown values exist', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'ties',
      `select * from (values
        (1, 'g', 100), (2, 'f', 100), (3, 'e', 100), (4, 'd', 100),
        (5, 'c', 100), (6, 'b', 100), (7, 'a', 100)
      ) as t(id, grp, amount)`,
    )
    await engine.saveModel(
      owner,
      'small',
      `select * from (values
        (1, 'web', 100), (2, 'Other', 250)
      ) as t(id, ch, amount)`,
    )
    const dashboard: DashboardDef = {
      id: 'ties',
      title: 'Ties',
      blocks: [
        w('tied', 'bar', {
          rows: 'select id, grp, amount from models.ties',
          sql: "select 'all' as category, {{breakdown}} as split, sum(amount) as total from rows group by all",
          x: 'category',
          y: 'total',
          series: 'split',
          breakdowns: [{ column: 'grp' }],
          breakdown: 'grp',
        }),
        w('literal_other', 'bar', {
          rows: 'select id, ch, amount from models.small',
          sql: "select 'all' as category, {{breakdown}} as split, sum(amount) as total from rows group by all",
          x: 'category',
          y: 'total',
          series: 'split',
          breakdowns: [{ column: 'ch' }],
          breakdown: 'ch',
        }),
      ],
    }
    await workspaceOf(engine).saveDashboard({
      ...dashboard,
      blocks: [
        w('tied', 'bar', {
          rows: "select id, 'all' as category, grp, amount from models.ties",
          sql: 'select category, {{breakdown}} as split, sum(amount) as total from rows group by all',
          x: 'category',
          y: 'total',
          series: 'split',
          breakdowns: [{ column: 'grp' }],
          breakdown: 'grp',
        }),
        w('literal_other', 'bar', {
          rows: "select id, 'all' as category, ch, amount from models.small",
          sql: 'select category, {{breakdown}} as split, sum(amount) as total from rows group by all',
          x: 'category',
          y: 'total',
          series: 'split',
          breakdowns: [{ column: 'ch' }],
          breakdown: 'ch',
        }),
      ],
    })

    const run1 = await engine.exploreRows(viewer, 'ties', {
      widgetId: 'tied',
      point: { x: 'all', series: 'Other' },
    })
    const run2 = await engine.exploreRows(viewer, 'ties', {
      widgetId: 'tied',
      point: { x: 'all', series: 'Other' },
    })
    expect(run1.rows.map((r) => String(r.grp)).toSorted()).toEqual(['f', 'g'])
    expect(run2.rows.map((r) => String(r.grp)).toSorted()).toEqual(['f', 'g'])

    const literalOther = await engine.exploreRows(viewer, 'ties', {
      widgetId: 'literal_other',
      point: { x: 'all', series: 'Other' },
    })
    expect(literalOther.rows.map((r) => r.id)).toEqual([2])
  })

  test('works when widget rows itself begins with a WITH CTE and ends with a semicolon', async () => {
    const engine = await kpiEngine()
    const dashboard: DashboardDef = {
      id: 'cte_rows',
      title: 'CTE Rows',
      filters: FILTERS,
      blocks: [
        w('by_region', 'bar', {
          rows: 'with base as (select id, amount, region from models.orders) select region, amount, id from base;',
          sql: 'select region, sum(amount) as rev from rows group by 1 order by 1;',
          x: 'region',
          y: 'rev',
        }),
      ],
    }
    expect((await engine.saveDashboard(owner, dashboard)).result.saved).toBe(true)

    const behind = await engine.exploreRows(viewer, 'cte_rows', {
      widgetId: 'by_region',
      narrowings: [{ column: 'amount', value: 200 }],
      point: { x: 'EMEA' },
    })
    expect(behind.columns.map((c) => c.name)).toEqual(['region', 'amount', 'id'])
    expect(behind.rows.map((r) => r.id)).toEqual([3])
  })

  test('narrowable reports exact narrowability for every widget shape', () => {
    const cols = [
      { name: 'created_at', type: 'TIMESTAMP', kind: 'timestamp' as const },
      { name: 'region', type: 'VARCHAR', kind: 'string' as const },
      { name: 'plan', type: 'VARCHAR', kind: 'string' as const },
    ]
    const grainQuery = { ...emptyQuery('select 1'), grain: 'month' as const, grainColumn: 'created_at' }
    const noGrainQuery = emptyQuery('select 1')
    const oneRow = { columns: [], rows: [{ value: 1 }] }
    const threeRows = { columns: [], rows: [{ value: 1 }, { value: 2 }, { value: 3 }] }
    const resolveSql = (widget: ReturnType<typeof w>) => {
      const res = resolveWidget(widget, undefined)
      if (!res.ok) throw new Error(res.error)
      return res.widget
    }

    expect(
      narrowable({
        resolved: resolveSql(
          w('a', 'bar', {
            rows: 'select 1',
            sql: 'select 1',
            x: 'bucket',
            series: 'split',
            breakdowns: [{ column: 'plan' }],
          }),
        ),
        query: { ...grainQuery, breakdown: 'plan' },
        result: oneRow,
        rowsColumns: cols,
      }),
    ).toEqual({
      x: { kind: 'bucket', column: 'created_at' },
      series: { kind: 'breakdown', column: 'plan' },
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    })

    expect(
      narrowable({
        resolved: resolveSql(
          w('b', 'bar', {
            rows: 'select 1',
            sql: 'select 1',
            x: 'region',
            series: 'split',
            breakdowns: [{ column: 'plan' }],
          }),
        ),
        query: noGrainQuery,
        result: oneRow,
        rowsColumns: cols,
      }),
    ).toEqual({
      x: { kind: 'column', column: 'region' },
      series: null,
      kpi: null,
      rowsBehind: true,
      comparisonRows: null,
    })

    expect(
      narrowable({
        resolved: resolveSql(w('c', 'kpi', { rows: 'select 1', sql: 'select 1' })),
        query: noGrainQuery,
        result: oneRow,
        rowsColumns: cols,
      }),
    ).toEqual({ x: null, series: null, kpi: 'all', rowsBehind: true, comparisonRows: null })

    expect(
      narrowable({
        resolved: resolveSql(w('d', 'kpi', { rows: 'select 1', sql: 'select 1' })),
        query: noGrainQuery,
        result: threeRows,
        rowsColumns: cols,
      }),
    ).toEqual({ x: null, series: null, kpi: null, rowsBehind: false, comparisonRows: null })

    expect(
      narrowable({
        resolved: resolveSql(w('e', 'kpi', { rows: 'select 1', sql: 'select 1' })),
        query: grainQuery,
        result: threeRows,
        rowsColumns: cols,
      }),
    ).toEqual({
      x: { kind: 'bucket', column: 'created_at' },
      series: null,
      kpi: 'last-bucket',
      rowsBehind: true,
      comparisonRows: null,
    })

    expect(
      narrowable({
        resolved: resolveSql(w('f', 'bar', { sql: 'select 1', x: 'region' })),
        query: noGrainQuery,
        result: oneRow,
        rowsColumns: cols,
      }),
    ).toEqual({ x: null, series: null, kpi: null, rowsBehind: false, comparisonRows: null })
  })
})
