import { parseDay } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import {
  buildLatestScopeCtes,
  buildLeafPredicates,
  compileMetricQuery,
  compileMultiMetricQuery,
  ParamBinder,
  resolveFilterList,
  resolveLeafLeg,
  type LatestScopeCtes,
  type LatestScopeOptions,
} from './index.ts'
import { MetricQueryRefused } from './query-options.ts'

afterEach(cleanup)

const FIXED_NOW = new Date('2026-03-20T12:00:00.000Z')
const TODAY = parseDay('2026-03-20')!

async function engineWithSnapshots() {
  const engine = await openTestEngine({ blank: true, clock: () => FIXED_NOW })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-01-10', 'EMEA', 'enterprise', 'EUR', true,  100.0),
      (2, date '2026-01-20', 'US',   'smb',        'USD', true,  250.0),
      (3, date '2026-02-05', 'EMEA', 'enterprise', 'EUR', true,  200.0),
      (4, date '2026-02-15', 'APAC', 'smb',        'USD', true,  300.0),
      (5, date '2026-02-20', 'US',   'smb',        null,  true,   50.0),
      (6, date '2026-02-25', 'US',   'smb',        'USD', false, 999.0)
    ) t(id, closed_at, country_region, segment, currency, is_won, amount)`,
    {
      timeColumn: 'closed_at',
      dimensions: {
        region: { label: 'Region', column: 'country_region' },
        segment: { label: 'Segment' },
      },
    },
  )
  await engine.saveModel(
    owner,
    'mrr_snapshots',
    `select * from (values
      (1, date '2026-01-15', 'EMEA', 'pro', 1000.0),
      (2, date '2026-01-31', 'EMEA', 'pro', 1200.0),
      (3, date '2026-01-31', 'US',   'smb',  800.0),
      (4, date '2026-02-15', 'EMEA', 'pro', 1300.0),
      (5, date '2026-02-28', 'EMEA', 'pro', 1500.0),
      (6, date '2026-02-28', 'US',   'smb',  900.0)
    ) t(id, snapshot_date, region, plan, mrr)`,
    {
      timeColumn: 'snapshot_date',
      dimensions: { region: { label: 'Region' } },
    },
  )
  await engine.saveMetric(owner, {
    id: 'won_revenue',
    label: 'Won Revenue',
    model: 'deals',
    sql: 'sum(amount)',
    rows: 'is_won',
    defaultPeriod: '2026-01-01..2026-02-28',
    defaultGrain: 'month',
  })
  await engine.saveMetric(owner, {
    id: 'ending_mrr',
    label: 'Ending MRR',
    model: 'mrr_snapshots',
    sql: 'sum(mrr)',
    timeMode: 'latest',
  })
  return engine
}

async function loadCatalog(engine: Awaited<ReturnType<typeof openTestEngine>>) {
  const workspace = workspaceOf(engine)
  const [metricFiles, modelFiles] = await Promise.all([workspace.metricFiles(), workspace.modelFiles()])
  return {
    metricsById: new Map(metricFiles.metrics.map((m) => [m.id, m])),
    modelsByName: new Map(modelFiles.map((m) => [m.name, m])),
  }
}

describe('buildLatestScopeCtes', () => {
  test('scopes ungrouped latest rows using predicates before MAX(timeColumn) and executes cleanly in DuckDB', async () => {
    const engine = await engineWithSnapshots()
    const options: LatestScopeOptions = {
      from: 'models."mrr_snapshots"',
      timeColumn: 'snapshot_date',
      predicates: [`"snapshot_date" >= DATE '2026-01-01'`, `"snapshot_date" < DATE '2026-02-01'`],
    }
    const scoped: LatestScopeCtes = buildLatestScopeCtes(options)
    expect(scoped.latestCte).toBe('latest')
    expect(scoped.bucketColumn).toBeNull()
    expect(scoped.ctes).toHaveLength(2)

    const sql = `WITH ${scoped.ctes.join(',\n')}\nSELECT id, region, mrr FROM ${scoped.latestCte} ORDER BY id`
    const result = await duckdbOf(engine).select(sql, 50)
    expect(result.rows).toEqual([
      { id: 2, region: 'EMEA', mrr: 1200 },
      { id: 3, region: 'US', mrr: 800 },
    ])
  })

  test('scopes per-bucket latest rows with bucket_latest CTE and optional ctePrefix', async () => {
    const engine = await engineWithSnapshots()
    const scoped = buildLatestScopeCtes({
      from: 'models."mrr_snapshots"',
      timeColumn: 'snapshot_date',
      predicates: [],
      bucketExpr: `date_trunc('month', "snapshot_date")`,
      ctePrefix: '__l0_',
    })
    expect(scoped.latestCte).toBe('__l0_latest')
    expect(scoped.bucketColumn).toBe('__bucket')
    expect(scoped.ctes).toHaveLength(3)
    expect(scoped.ctes[1]).toContain('__l0_bucket_latest AS (')

    const sql = [
      `WITH ${scoped.ctes.join(',\n')}`,
      `SELECT ${scoped.bucketColumn} AS period, sum(mrr) AS value FROM ${scoped.latestCte} GROUP BY 1 ORDER BY 1`,
    ].join('\n')
    const result = await duckdbOf(engine).select(sql, 50)
    expect(result.rows).toEqual([
      { period: '2026-01-01 00:00:00', value: 2000 },
      { period: '2026-02-01 00:00:00', value: 2400 },
    ])
  })
})

describe('unified 1-leg metric compilation', () => {
  test('emits a direct parameterized leaf query without FULL OUTER JOIN and supports breakdownExpr, seriesAlias, includeNullSeries, grainSql, and orderByValueDesc', async () => {
    const engine = await engineWithSnapshots()
    const { metricsById, modelsByName } = await loadCatalog(engine)
    const wonRevenue = metricsById.get('won_revenue')!
    const db = duckdbOf(engine)

    const grouped = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { period: '2026-01-01..2026-02-28', grain: 'month', breakdown: 'region' },
      today: TODAY,
      extra: {
        seriesAlias: 'series',
        breakdownExpr: (col, bind) =>
          `CASE WHEN "${col}" IN (${bind('EMEA')}) THEN "${col}" ELSE ${bind('Other')} END`,
      },
    })
    expect(grouped.primary.sql).not.toContain('FULL OUTER JOIN')
    expect(grouped.primary.sql).not.toContain('__m_')
    const groupedRes = await db.select(grouped.primary.sql, 50, grouped.primary.params)
    expect(groupedRes.rows).toEqual([
      { period: '2026-01-01 00:00:00', series: 'EMEA', value: 100 },
      { period: '2026-01-01 00:00:00', series: 'Other', value: 250 },
      { period: '2026-02-01 00:00:00', series: 'EMEA', value: 200 },
      { period: '2026-02-01 00:00:00', series: 'Other', value: 350 },
    ])

    const nullSeries = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { period: '2026-01-01..2026-02-28', grain: 'month' },
      today: TODAY,
      extra: { seriesAlias: 'series', includeNullSeries: true },
    })
    const nullSeriesRes = await db.select(nullSeries.primary.sql, 50, nullSeries.primary.params)
    expect(nullSeriesRes.rows).toEqual([
      { period: '2026-01-01 00:00:00', series: null, value: 350 },
      { period: '2026-02-01 00:00:00', series: null, value: 550 },
    ])

    const categorical = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { period: '2026-01-01..2026-02-28', grain: null, breakdown: 'region' },
      today: TODAY,
      extra: { orderByValueDesc: true },
    })
    expect(categorical.primary.sql).toContain('ORDER BY value DESC NULLS LAST, 1 ASC')
    const catRes = await db.select(categorical.primary.sql, 50, categorical.primary.params)
    expect(catRes.rows).toEqual([
      { region: 'APAC', value: 300 },
      { region: 'EMEA', value: 300 },
      { region: 'US', value: 300 },
    ])

    const rankedWholePeriod = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { period: '2026-01-01..2026-02-28', grain: 'month', breakdown: 'region' },
      today: TODAY,
      extra: {
        grainSql: `CAST(TIMESTAMP '2000-01-01 00:00:00' AS TIMESTAMP)`,
        seriesAlias: 'series',
      },
    })
    const rankedRes = await db.select(rankedWholePeriod.primary.sql, 50, rankedWholePeriod.primary.params)
    expect(rankedRes.rows).toEqual([
      { period: '2000-01-01 00:00:00', series: 'APAC', value: 300 },
      { period: '2000-01-01 00:00:00', series: 'EMEA', value: 300 },
      { period: '2000-01-01 00:00:00', series: 'US', value: 300 },
    ])
  })

  test('supports periodAs, defaultPeriod/defaultGrain overrides, and kpiComparison in both period and latest modes', async () => {
    const engine = await engineWithSnapshots()
    const { metricsById, modelsByName } = await loadCatalog(engine)
    const wonRevenue = metricsById.get('won_revenue')!
    const endingMrr = metricsById.get('ending_mrr')!
    const db = duckdbOf(engine)

    const prevCut = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { period: '2026-02-01..2026-02-28', grain: null },
      today: TODAY,
      extra: { periodAs: 'previous' },
    })
    const prevCutRes = await db.select(prevCut.primary.sql, 50, prevCut.primary.params)
    expect(prevCutRes.rows).toEqual([{ value: 350 }])

    const periodKpi = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { grain: null },
      today: TODAY,
      extra: { defaultPeriod: '2026-02-01..2026-02-28', kpiComparison: true },
    })
    expect(periodKpi.primary.sql).not.toContain('FULL OUTER JOIN')
    expect(periodKpi.comparison).toEqual({ kind: 'previous', from: '2026-01-04', to: '2026-02-01' })
    const periodKpiRes = await db.select(periodKpi.primary.sql, 50, periodKpi.primary.params)
    expect(periodKpiRes.rows).toEqual([{ value: 550, previous: 350 }])

    const latestKpi = compileMetricQuery({
      metric: endingMrr,
      metricsById,
      modelsByName,
      options: { period: '2026-02-01..2026-02-28', grain: null },
      today: TODAY,
      extra: { kpiComparison: true },
    })
    expect(latestKpi.primary.sql).not.toContain('FULL OUTER JOIN')
    expect(latestKpi.comparison).toEqual({ kind: 'previous', from: '2026-01-04', to: '2026-02-01' })
    const latestKpiRes = await db.select(latestKpi.primary.sql, 50, latestKpi.primary.params)
    expect(latestKpiRes.rows).toEqual([{ value: 2400, previous: 2000 }])

    const allTimeKpi = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { period: 'all_time', grain: null },
      today: TODAY,
      extra: { kpiComparison: true },
    })
    expect(allTimeKpi.comparison).toBeNull()
    expect(allTimeKpi.primary.sql).not.toContain('AS previous')
  })

  test('compileMultiMetricQuery with a single leaf leg emits a direct leaf query without join wrappers', async () => {
    const engine = await engineWithSnapshots()
    const { metricsById, modelsByName } = await loadCatalog(engine)
    const db = duckdbOf(engine)

    const compiled = compileMultiMetricQuery({
      legs: [{ alias: 'rev', metricId: 'won_revenue' }],
      metricsById,
      modelsByName,
      options: { period: '2026-01-01..2026-02-28', grain: 'month' },
      today: TODAY,
    })
    expect(compiled.primary.sql).not.toContain('FULL OUTER JOIN')
    expect(compiled.primary.sql).not.toContain('__multi_join')
    const res = await db.select(compiled.primary.sql, 50, compiled.primary.params)
    expect(res.rows).toEqual([
      { period: '2026-01-01 00:00:00', rev: 350 },
      { period: '2026-02-01 00:00:00', rev: 550 },
    ])
  })

  test('supports arbitrary backing-model column narrowings via physicalColumn on 1-leg metrics (period, latest, null, and kpiComparison)', async () => {
    const engine = await engineWithSnapshots()
    const { metricsById, modelsByName } = await loadCatalog(engine)
    const wonRevenue = metricsById.get('won_revenue')!
    const endingMrr = metricsById.get('ending_mrr')!
    const db = duckdbOf(engine)

    const eurOnly = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { period: '2026-01-01..2026-02-28', grain: null },
      today: TODAY,
      extra: {
        narrowings: [{ key: 'currency', value: 'EUR', physicalColumn: 'currency' }],
      },
    })
    const eurRes = await db.select(eurOnly.primary.sql, 50, eurOnly.primary.params)
    expect(eurRes.rows).toEqual([{ value: 300 }])

    const nullCurrency = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { period: '2026-01-01..2026-02-28', grain: null },
      today: TODAY,
      extra: {
        narrowings: [{ key: 'currency', value: null, physicalColumn: 'currency' }],
      },
    })
    const nullRes = await db.select(nullCurrency.primary.sql, 50, nullCurrency.primary.params)
    expect(nullRes.rows).toEqual([{ value: 50 }])

    const eurKpi = compileMetricQuery({
      metric: wonRevenue,
      metricsById,
      modelsByName,
      options: { period: '2026-02-01..2026-02-28', grain: null },
      today: TODAY,
      extra: {
        kpiComparison: true,
        narrowings: [{ key: 'currency', value: 'EUR', physicalColumn: 'currency' }],
      },
    })
    const eurKpiRes = await db.select(eurKpi.primary.sql, 50, eurKpi.primary.params)
    expect(eurKpiRes.rows).toEqual([{ value: 200, previous: 100 }])

    const latestPro = compileMetricQuery({
      metric: endingMrr,
      metricsById,
      modelsByName,
      options: { period: '2026-01-01..2026-02-28', grain: 'month' },
      today: TODAY,
      extra: {
        narrowings: [{ key: 'plan', value: 'pro', physicalColumn: 'plan' }],
      },
    })
    const latestProRes = await db.select(latestPro.primary.sql, 50, latestPro.primary.params)
    expect(latestProRes.rows).toEqual([
      { period: '2026-01-01 00:00:00', value: 1200 },
      { period: '2026-02-01 00:00:00', value: 1500 },
    ])

    const leaf = resolveLeafLeg(
      wonRevenue as Extract<typeof wonRevenue, { model: string }>,
      modelsByName.get('deals')!,
    )
    const binder = new ParamBinder()
    const predicates = buildLeafPredicates(leaf, null, [], binder, [
      { key: 'region', value: 'EMEA' },
      { key: 'currency', value: 'EUR', physicalColumn: 'currency' },
    ])
    expect(predicates).toContain('"country_region" = $p1')
    expect(predicates).toContain('"currency" = $p2')
    expect(binder.params).toEqual({ p1: 'EMEA', p2: 'EUR' })
  })

  test('refuses empty physicalColumn on 1-leg metrics and refuses physicalColumn narrowings on derived and multi-metric queries', async () => {
    const engine = await engineWithSnapshots()
    await engine.saveMetric(owner, {
      id: 'rev_to_mrr',
      label: 'Revenue to MRR',
      metrics: { rev: 'won_revenue', mrr: 'ending_mrr' },
      sql: 'rev / nullif(mrr, 0)',
    })
    const { metricsById, modelsByName } = await loadCatalog(engine)
    const wonRevenue = metricsById.get('won_revenue')!
    const revToMrr = metricsById.get('rev_to_mrr')!

    expect(() =>
      compileMetricQuery({
        metric: wonRevenue,
        metricsById,
        modelsByName,
        options: { period: '2026-01-01..2026-02-28', grain: null },
        today: TODAY,
        extra: { narrowings: [{ key: 'currency', value: 'EUR', physicalColumn: '   ' }] },
      }),
    ).toThrow(/physicalColumn/i)

    expect(() =>
      compileMetricQuery({
        metric: revToMrr,
        metricsById,
        modelsByName,
        options: { period: '2026-01-01..2026-02-28', grain: null },
        today: TODAY,
        extra: { narrowings: [{ key: 'currency', value: 'EUR', physicalColumn: 'currency' }] },
      }),
    ).toThrow(/shared declared dimensions.*region/i)

    expect(() =>
      compileMultiMetricQuery({
        legs: [
          { alias: 'won_revenue', metricId: 'won_revenue' },
          { alias: 'ending_mrr', metricId: 'ending_mrr' },
        ],
        metricsById,
        modelsByName,
        options: { period: '2026-01-01..2026-02-28', grain: null },
        today: TODAY,
        extra: { narrowings: [{ key: 'currency', value: 'EUR', physicalColumn: 'currency' }] },
      }),
    ).toThrow(/shared declared dimensions.*region/i)
  })

  test('resolveFilterList refuses unknown, prototype, or cross-type predicate operators', () => {
    const badPredicates = [
      { kind: 'number', op: 'toString', value: 10 },
      { kind: 'number', op: 'contains', value: 10 },
      { kind: 'text', op: 'toString', value: 'acme' },
      { kind: 'text', op: 'gte', value: '10' },
      { kind: 'unknown', op: 'eq', value: 1 },
    ]
    for (const predicate of badPredicates) {
      expect(() =>
        resolveFilterList(
          'metric "rev"',
          [{ key: 'region', predicate: predicate as never }],
          ['region'],
          false,
        ),
      ).toThrow(MetricQueryRefused)
    }
  })
})
