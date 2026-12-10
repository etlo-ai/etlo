import { afterEach, describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import type { Warehouse } from '../../db/warehouse.ts'
import type { MetricResolutionContext } from '../../metrics/index.ts'
import type { DashboardDef, DashboardFilter, QueryResult, WidgetDef } from '../../shared/types.ts'
import { cleanup, duckdbOf, openTestEngine, owner } from '../../testing/harness.ts'
import { compileWidgetCut, resolveWidget, type ResolvedWidget } from '../compile/index.ts'
import { w } from '../dashboards-fixtures.ts'
import { emptyQuery } from '../filters.ts'
import { shapeRows, shapingOf } from '../widget-shaping.ts'
import {
  EMPTY_NARROWABLE,
  checkRowsTargets,
  compileNarrowings,
  exploreNarrowingSchema,
  exploreRowsRequestSchema,
  exploreValueSchema,
  narrowable,
  prepareRowsBehind,
  probeFirstPoint,
  rowsLegsOf,
  rowsMeta,
  type CompiledNarrowings,
  type ExploreNarrowing,
  type ExplorePoint,
  type ExploreRowsMeta,
  type ExploreRowsRequest,
  type FirstPointProbe,
  type NarrowablePart,
  type NarrowablePointParts,
  type NarrowingValue,
  type PreparedRowsBehind,
  type RowsTargetCheck,
} from './index.ts'

afterEach(cleanup)

const TODAY = parseDay('2026-03-15')!
const CLOCK = () => new Date('2026-03-15T12:00:00Z')
const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
  { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US', 'APAC'] },
]

async function modelDb(name: string, sql: string) {
  const engine = await openTestEngine({ clock: CLOCK })
  await engine.saveModel(owner, name, sql)
  return duckdbOf(engine)
}

function mustResolve(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined = FILTERS,
  metrics?: MetricResolutionContext,
): ResolvedWidget {
  const res = resolveWidget(widget, filters, metrics)
  if (!res.ok) throw new Error(res.error)
  return res.widget
}

const ORDERS_SQL = `select * from (values
  (1, timestamp '2026-01-10 10:00:00', 100, 1, 'pro', 'EMEA', 'web', true),
  (2, timestamp '2026-01-20 10:00:00', 200, 2, 'starter', 'US', 'direct', false),
  (3, timestamp '2026-02-10 10:00:00', 300, 1, 'pro', 'EMEA', 'partner', true),
  (4, timestamp '2026-02-15 10:00:00', 400, 2, 'enterprise', 'APAC', null, true),
  (5, timestamp '2026-03-05 10:00:00', 500, 3, 'pro', 'US', 'web', false),
  (6, timestamp '2026-03-18 10:00:00', 600, 1, 'starter', 'EMEA', 'null', true)
) as t(id, created_at, amount, tier, plan, region, channel, is_vip)`

const TWO_MONTHS_SQL = `select * from (values
  (1, timestamp '2026-02-10 10:00:00', 200),
  (2, timestamp '2026-03-05 10:00:00', 400)
) as t(id, created_at, amount)`

const col = (name: string, kind: QueryResult['columns'][number]['kind']) => ({
  name,
  type: kind.toUpperCase(),
  kind,
})

const parts = (over: Partial<NarrowablePointParts>): NarrowablePointParts => ({
  ...EMPTY_NARROWABLE,
  ...over,
})

function missingCol(
  role: 'grain' | 'x' | 'series' | 'breakdown',
  column: string,
  available: string[],
  sourceRef = column,
): RowsTargetCheck {
  return { kind: 'missing-column', role, column, sourceRef, available }
}

describe('rows-behind schemas, narrowings, and metric schema inspection', () => {
  test('validates narrowing values, narrowings, and explore rows requests strictly', () => {
    const values: NarrowingValue[] = ['EMEA', 42, true, null]
    for (const value of values) expect(exploreValueSchema.parse(value)).toBe(value)
    expect(() => exploreValueSchema.parse({ nested: true })).toThrow()

    const narrowing: ExploreNarrowing = exploreNarrowingSchema.parse({ column: 'region', value: 'EMEA' })
    expect(narrowing).toEqual({ column: 'region', value: 'EMEA' })

    const point: ExplorePoint = { x: '2026-02-01 00:00:00', series: null, comparison: false }
    const req: ExploreRowsRequest = exploreRowsRequestSchema.parse({
      widgetId: 'rev',
      filters: { region: ['EMEA'] },
      breakdown: 'plan',
      narrowings: [narrowing],
      point,
    })
    expect(req.widgetId).toBe('rev')
    expect(req.point).toEqual(point)
    expect(() =>
      exploreRowsRequestSchema.parse({ widgetId: 'rev', point: { x: 'EMEA', extra: 1 } }),
    ).toThrow()
  })

  test('inspects SQL widget rows and compiles deduplicated narrowings with offset parameters', async () => {
    const db = await modelDb('orders', ORDERS_SQL)
    const widget = w('rev', 'bar', {
      rows: 'select id, created_at, amount, tier, plan, region, channel, is_vip from models.orders where {{period: created_at}} [[and region in {{region}}]];',
      sql: 'select region, sum(amount) as revenue from rows group by 1',
      x: 'region',
      y: 'revenue',
    })
    const resolved = mustResolve(widget)
    const noRowsResolved = mustResolve(w('no_rows', 'bar', { sql: 'select 1', x: 'region' }))

    const empty = await compileNarrowings({
      db,
      resolved: noRowsResolved,
      values: {},
      today: TODAY,
      narrowings: [],
    })
    expect(empty.narrowed).toEqual({ narrowings: [], where: undefined, params: {} })

    const result = await compileNarrowings({
      db,
      resolved,
      values: { region: ['EMEA', 'US'] },
      today: TODAY,
      narrowings: [
        { column: 'region', value: 'EMEA' },
        { column: 'REGION', value: 'US' },
        { column: 'channel', value: null },
        { column: 'tier', value: 1 },
        { column: 'is_vip', value: true },
      ],
    })
    expect(result.rowsColumns?.map((c) => c.name)).toEqual([
      'id',
      'created_at',
      'amount',
      'tier',
      'plan',
      'region',
      'channel',
      'is_vip',
    ])
    const compiled: CompiledNarrowings = result.narrowed
    expect(compiled.narrowings).toEqual([
      { column: 'region', value: 'US' },
      { column: 'channel', value: null },
      { column: 'tier', value: 1 },
      { column: 'is_vip', value: true },
    ])
    expect(compiled.where).toBe('"region" = $p3 AND "channel" IS NULL AND "tier" = $p4 AND "is_vip" = $p5')
    expect(compiled.params).toEqual({ p3: 'US', p4: 1, p5: true })

    await expect(
      compileNarrowings({
        db,
        resolved: noRowsResolved,
        values: {},
        today: TODAY,
        narrowings: [{ column: 'region', value: 'EMEA' }],
      }),
    ).rejects.toThrow(/does not state its rows/i)
    await expect(
      compileNarrowings({
        db,
        resolved,
        values: {},
        today: TODAY,
        narrowings: [{ column: 'amount', value: Number.NaN }],
      }),
    ).rejects.toThrow(/finite number/i)
    await expect(
      compileNarrowings({
        db,
        resolved,
        values: {},
        today: TODAY,
        narrowings: [{ column: 'unknown_col', value: 'EMEA' }],
      }),
    ).rejects.toThrow(/not a column in rows/i)
  })

  test('skips DuckDB LIMIT 0 queries for metric legs when model columns are known', async () => {
    const knownCols: QueryResult['columns'] = [
      col('id', 'number'),
      col('created_at', 'timestamp'),
      col('region', 'string'),
      col('is_vip', 'boolean'),
      col('amount', 'number'),
    ]
    const metrics: MetricResolutionContext = {
      metricsById: new Map([
        [
          'revenue',
          {
            id: 'revenue',
            label: 'Revenue',
            model: 'orders',
            sql: 'sum(amount)',
            defaultPeriod: '2026-02-01..2026-02-28',
            defaultGrain: 'month',
          },
        ],
      ]),
      unreadableById: new Map(),
      modelsByName: new Map([
        [
          'orders',
          {
            name: 'orders',
            sql: 'select 1',
            sidecar: {
              kind: 'valid',
              checks: [],
              timeColumn: 'created_at',
              dimensions: { region: { label: 'Region' } },
            },
          },
        ],
      ]),
      modelColumnsByName: new Map([['orders', knownCols.map((c) => c.name)]]),
      modelColumnSchemasByName: new Map([['orders', knownCols]]),
    }
    const queriesRun: string[] = []
    const spyDb = {
      select: async (sql: string) => {
        queriesRun.push(sql)
        throw new Error(`Unexpected DuckDB query: ${sql}`)
      },
    } as unknown as Warehouse
    const widget: WidgetDef = { id: 'rev_line', title: 'Revenue', type: 'line', metric: 'revenue' }
    const dashboard: DashboardDef = {
      id: 'd',
      title: 'D',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-02-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month', follows: 'period' },
      ],
      blocks: [widget],
    }

    const prepared: PreparedRowsBehind = await prepareRowsBehind(
      spyDb,
      dashboard,
      widget,
      { period: '2026-02-01..2026-02-28', grain: 'month' },
      TODAY,
      {
        widgetId: 'rev_line',
        comparison: 'previous',
        narrowings: [{ column: 'is_vip', value: true }],
        point: { x: '2026-02-01 00:00:00', comparison: true },
      },
      metrics,
    )
    expect(queriesRun).toEqual([])
    expect(prepared.columns).toEqual(knownCols)
    expect(prepared.sql).toContain('FROM models."orders"')
    const resolvedMetric = mustResolve(widget, dashboard.filters, metrics)
    expect(rowsLegsOf(resolvedMetric)).toEqual([])
    const meta: ExploreRowsMeta = rowsMeta({
      resolved: resolvedMetric,
      query: compileWidgetCut(resolvedMetric, { period: '2026-02-01..2026-02-28', grain: 'month' }, TODAY),
      result: null,
      rowsColumns: null,
      values: { period: '2026-02-01..2026-02-28', grain: 'month' },
      today: TODAY,
    })
    expect(meta.hasRows).toBe(true)
    expect(meta.rowsColumns).toContain('is_vip')
  })
})

describe('narrowable and checkRowsTargets unified point mapping', () => {
  const cols = [col('created_at', 'timestamp'), col('region', 'string'), col('plan', 'string')]
  const available = ['created_at', 'region', 'plan']
  const noGrain = emptyQuery('select 1')
  const withGrain = { ...noGrain, grain: 'month' as const, grainColumn: 'o.created_at' }
  const valCol = [col('value', 'number')]
  const oneRow: QueryResult = { columns: valCol, rows: [{ value: 100 }] }
  const threeRows: QueryResult = { columns: valCol, rows: [{ value: 1 }, { value: 2 }, { value: 3 }] }
  const oneRowPrev: QueryResult = {
    columns: [col('bucket', 'timestamp'), ...valCol, col('previous', 'number')],
    rows: [{ bucket: '2026-02-01 00:00:00', value: 100, previous: 80 }],
  }

  test('resolves KPIs grain-first so 1-row grain KPIs narrow to last-bucket and missing grainColumn fails consistently', () => {
    const kpi = mustResolve(w('k', 'kpi', { rows: 'select 1', sql: 'select 1' }))
    const bucketPart: NarrowablePart = { kind: 'bucket', column: 'created_at' }
    expect(
      narrowable({
        resolved: kpi,
        query: withGrain,
        result: oneRowPrev,
        rowsColumns: cols,
        kpiComparison: 'previous',
      }),
    ).toEqual(parts({ x: bucketPart, kpi: 'last-bucket', rowsBehind: true, comparisonRows: 'previous' }))
    expect(checkRowsTargets(kpi, withGrain, cols)).toEqual({ kind: 'ok' })

    const noGrainCols = cols.slice(1)
    expect(
      narrowable({
        resolved: kpi,
        query: withGrain,
        result: oneRow,
        rowsColumns: noGrainCols,
        kpiComparison: 'previous',
      }),
    ).toEqual(EMPTY_NARROWABLE)
    expect(checkRowsTargets(kpi, withGrain, noGrainCols)).toEqual(
      missingCol('grain', 'created_at', ['region', 'plan'], 'o.created_at'),
    )

    expect(
      narrowable({
        resolved: kpi,
        query: noGrain,
        result: oneRow,
        rowsColumns: cols,
        kpiComparison: 'previous',
      }),
    ).toEqual(parts({ kpi: 'all', rowsBehind: true }))
    expect(
      narrowable({
        resolved: kpi,
        query: noGrain,
        result: threeRows,
        rowsColumns: cols,
        kpiComparison: null,
      }),
    ).toEqual(EMPTY_NARROWABLE)
    expect(
      narrowable({ resolved: kpi, query: noGrain, result: null, rowsColumns: cols, kpiComparison: null }),
    ).toEqual(EMPTY_NARROWABLE)
  })

  test('resolves charts widget.x-first, preserves per-axis narrowability, and checks missing columns', () => {
    const bar = (id: string, extra: Partial<WidgetDef>) =>
      mustResolve(w(id, 'bar', { rows: 'select 1', sql: 'select 1', y: 'revenue', ...extra }))
    const noX = mustResolve(w('no_x', 'line', { rows: 'select 1', sql: 'select 1', y: 'revenue' }))
    expect(narrowable({ resolved: noX, query: withGrain, result: oneRow, rowsColumns: cols })).toEqual(
      EMPTY_NARROWABLE,
    )
    expect(checkRowsTargets(noX, withGrain, cols)).toEqual({ kind: 'missing-x-declaration' })

    const noXWithSeries = mustResolve(
      w('no_x_series', 'line', {
        rows: 'select 1',
        sql: 'select 1',
        series: 'region',
        y: 'revenue',
      }),
    )
    expect(
      narrowable({ resolved: noXWithSeries, query: withGrain, result: oneRow, rowsColumns: cols }),
    ).toEqual(parts({ series: { kind: 'column', column: 'region' } }))
    expect(checkRowsTargets(noXWithSeries, withGrain, cols)).toEqual({ kind: 'missing-x-declaration' })

    const noXWithBreakdown = mustResolve(
      w('no_x_bd', 'line', {
        rows: 'select 1',
        sql: 'select 1',
        series: 'split',
        breakdowns: [{ column: 'plan' }],
        y: 'revenue',
      }),
    )
    expect(
      narrowable({
        resolved: noXWithBreakdown,
        query: { ...withGrain, breakdown: 'plan' },
        result: oneRow,
        rowsColumns: cols,
      }),
    ).toEqual(parts({ series: { kind: 'breakdown', column: 'plan' } }))
    expect(checkRowsTargets(noXWithBreakdown, { ...withGrain, breakdown: 'plan' }, cols)).toEqual({
      kind: 'missing-x-declaration',
    })

    const missingSeries = bar('ms', { x: 'region', series: 'segment' })
    expect(
      narrowable({ resolved: missingSeries, query: noGrain, result: oneRow, rowsColumns: cols }),
    ).toEqual(parts({ x: { kind: 'column', column: 'region' } }))
    expect(checkRowsTargets(missingSeries, noGrain, cols)).toEqual(missingCol('series', 'segment', available))

    const missingX = bar('mx', { x: 'country', series: 'split', breakdowns: [{ column: 'plan' }] })
    const planQuery = { ...noGrain, breakdown: 'plan' }
    expect(narrowable({ resolved: missingX, query: planQuery, result: oneRow, rowsColumns: cols })).toEqual(
      parts({ series: { kind: 'breakdown', column: 'plan' } }),
    )
    expect(checkRowsTargets(missingX, planQuery, cols)).toEqual(missingCol('x', 'country', available))

    const missingBd = bar('mb', { x: 'bucket', series: 'split', breakdowns: [{ column: 'channel' }] })
    expect(checkRowsTargets(missingBd, { ...withGrain, breakdown: 'channel' }, cols)).toEqual(
      missingCol('breakdown', 'channel', available),
    )

    const table = mustResolve(w('tbl', 'table', { rows: 'select 1', sql: 'select * from rows' }))
    expect(narrowable({ resolved: table, query: noGrain, result: oneRow, rowsColumns: cols })).toEqual(
      EMPTY_NARROWABLE,
    )
    expect(checkRowsTargets(table, noGrain, cols)).toEqual({ kind: 'ok' })
  })
})

describe('probeFirstPoint against real DuckDB', () => {
  test('probes the bucket predicate for a 1-row grain KPI after completePeriodsOnly drops the open bucket', async () => {
    const db = await modelDb('two_months', TWO_MONTHS_SQL)
    const baseRows = 'select id, created_at, amount from models.two_months where {{period: created_at}}'
    const runProbe = async (sql: string) => {
      const kpi = w('kpi', 'kpi', { rows: baseRows, completePeriodsOnly: true, sql })
      const resolved = mustResolve(kpi)
      const { rowsColumns } = await compileNarrowings({
        db,
        resolved,
        values: {},
        today: TODAY,
        narrowings: [],
      })
      const query = compileWidgetCut(resolved, {}, TODAY)
      const shaped = shapeRows(await db.select(query.sql, 100, query.params), shapingOf(kpi, query), TODAY)
      expect(shaped.rows).toHaveLength(1)
      return probeFirstPoint(db, resolved, query, shaped, TODAY, rowsColumns!)
    }

    const matched: FirstPointProbe = await runProbe(
      'select {{grain: created_at}} as bucket, sum(amount) as value from rows group by 1 order by 1',
    )
    expect(matched).toEqual({ kind: 'matched' })

    const noRows = await runProbe(
      'select {{grain: created_at}} + interval 1 day as bucket, sum(amount) as value from rows group by 1 order by 1',
    )
    expect(noRows.kind).toBe('no-rows')
    if (noRows.kind === 'no-rows') expect(noRows.pointLabel).toContain('bucket =')
  })

  test('probes charts, scalar KPIs, failed bucket casts, and skipped empty or table shapes', async () => {
    const db = await modelDb('orders', ORDERS_SQL)
    const baseRows = 'select id, created_at, amount, region, channel from models.orders'
    const validChart = w('valid_chart', 'bar', {
      rows: baseRows,
      sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1, 2 nulls first',
      x: 'bucket',
      y: 'revenue',
      series: 'split',
      breakdowns: [{ column: 'channel' }],
      breakdown: 'channel',
    })
    const validResolved = mustResolve(validChart)
    const { rowsColumns } = await compileNarrowings({
      db,
      resolved: validResolved,
      values: {},
      today: TODAY,
      narrowings: [],
    })
    const cols = rowsColumns!
    const runWith = async (widget: WidgetDef, breakdown: string | null = null) => {
      const resolved = mustResolve(widget)
      const query = compileWidgetCut(resolved, {}, TODAY, { breakdown })
      const selected = await db.select(query.sql, 100, query.params)
      return {
        resolved,
        query,
        selected,
        probe: await probeFirstPoint(db, resolved, query, selected, TODAY, cols),
      }
    }
    const validRes = await runWith(validChart, 'channel')
    expect(validRes.probe).toEqual({ kind: 'matched' })

    const badChart = w('bad_x', 'bar', {
      rows: baseRows,
      sql: 'select lower(region) as region, sum(amount) as revenue from rows group by 1 order by 1',
      x: 'region',
      y: 'revenue',
    })
    expect((await runWith(badChart)).probe).toEqual({ kind: 'no-rows', pointLabel: 'region = "apac"' })

    const badBucket = mustResolve(
      w('bad_bucket', 'line', { rows: baseRows, sql: 'select 1', x: 'bucket', y: 'revenue' }),
    )
    const fakeGrain = { ...emptyQuery('select 1'), grain: 'month' as const, grainColumn: 'created_at' }
    const failed = await probeFirstPoint(
      db,
      badBucket,
      fakeGrain,
      {
        columns: [col('bucket', 'string'), col('revenue', 'number')],
        rows: [{ bucket: 'not-a-timestamp', revenue: 100 }],
      },
      TODAY,
      cols,
    )
    expect(failed.kind).toBe('failed')
    if (failed.kind === 'failed') expect(failed.pointLabel).toContain('not-a-timestamp')

    const scalar = w('scalar', 'kpi', { rows: baseRows, sql: 'select sum(amount) as value from rows' })
    const scalarRes = await runWith(scalar)
    expect(scalarRes.probe).toEqual({ kind: 'matched' })
    expect(
      await probeFirstPoint(
        db,
        scalarRes.resolved,
        scalarRes.query,
        { columns: scalarRes.selected.columns, rows: [{ value: 0 }] },
        TODAY,
        cols,
      ),
    ).toEqual({ kind: 'skipped' })

    const table = mustResolve(w('tbl', 'table', { rows: baseRows, sql: 'select * from rows' }))
    expect(await probeFirstPoint(db, table, emptyQuery('select 1'), validRes.selected, TODAY, cols)).toEqual({
      kind: 'skipped',
    })
  })
})
