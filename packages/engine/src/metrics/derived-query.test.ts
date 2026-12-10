import { parseDay } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { compileMultiMetricQuery } from './index.ts'

afterEach(cleanup)

const FIXED_NOW = new Date('2026-03-20T12:00:00.000Z')

async function engineWithCrossModelMetrics() {
  const engine = await openTestEngine({ blank: true, clock: () => FIXED_NOW })

  await engine.saveModel(
    owner,
    'marketing_spend',
    `select * from (values
      (date '2026-01-05', 'EMEA', 'google', true,  100.0),
      (date '2026-01-12', 'EMEA', 'meta',   true,  200.0),
      (date '2026-01-15', 'EMEA', 'seo',    false, 999.0),
      (date '2026-01-20', 'US',   'google', true,  400.0),
      (date '2026-01-25', null,   'google', true,  100.0),
      (date '2026-02-10', 'EMEA', 'meta',   true,  600.0)
    ) t(spend_date, geo_region, channel, is_paid, spend)`,
    {
      timeColumn: 'spend_date',
      dimensions: {
        region: { label: 'Region', column: 'geo_region' },
        channel: { label: 'Channel' },
      },
    },
  )

  await engine.saveModel(
    owner,
    'customers',
    `select * from (values
      (1, date '2026-01-06', 'EMEA', 'pro', 900.0),
      (2, date '2026-01-10', 'EMEA', 'pro', 900.0),
      (3, date '2026-01-14', 'EMEA', 'smb', 900.0),
      (4, date '2026-01-18', 'US',   'pro', 1000.0),
      (5, date '2026-01-22', 'US',   'smb', 1000.0),
      (6, date '2026-01-26', null,   'smb', 500.0),
      (7, date '2026-01-28', null,   'smb', 500.0),
      (8, date '2026-03-05', 'EMEA', 'pro', 1200.0),
      (9, date '2026-03-06', 'EMEA', 'pro', 1200.0),
      (10, date '2026-03-07', 'EMEA', 'smb', 1200.0),
      (11, date '2026-03-08', 'EMEA', 'smb', 1200.0)
    ) t(id, signup_date, country_region, plan, ltv_usd)`,
    {
      timeColumn: 'signup_date',
      dimensions: {
        region: { label: 'Region', column: 'country_region' },
        plan: { label: 'Plan' },
      },
    },
  )

  await engine.saveModel(
    owner,
    'mrr_snapshots',
    `select * from (values
      (date '2026-01-15', 'EMEA', 1000.0),
      (date '2026-01-31', 'EMEA', 1500.0),
      (date '2026-01-31', 'US',   1000.0)
    ) t(snapshot_date, region_code, mrr)`,
    {
      timeColumn: 'snapshot_date',
      dimensions: {
        region: { label: 'Region', column: 'region_code' },
      },
    },
  )

  await engine.saveMetric(owner, {
    id: 'ad_spend',
    label: 'Paid Ad Spend',
    model: 'marketing_spend',
    sql: 'sum(spend)',
    rows: 'is_paid',
    format: 'currency',
  })

  await engine.saveMetric(owner, {
    id: 'new_customers',
    label: 'New Customers',
    model: 'customers',
    sql: 'count(*)',
  })

  await engine.saveMetric(owner, {
    id: 'avg_ltv',
    label: 'Average LTV',
    model: 'customers',
    sql: 'avg(ltv_usd)',
    format: 'currency',
  })

  await engine.saveMetric(owner, {
    id: 'ending_mrr',
    label: 'Ending MRR',
    model: 'mrr_snapshots',
    sql: 'sum(mrr)',
    timeMode: 'latest',
    format: 'currency',
  })

  await engine.saveMetric(owner, {
    id: 'cac',
    label: 'Customer Acquisition Cost',
    metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
    sql: 'ad_spend / nullif(new_customers, 0)',
    category: 'Growth',
    defaultGrain: 'month',
    defaultPeriod: '2026-01-01..2026-03-31',
    target: 150,
    format: 'currency',
    lowerIsBetter: true,
  })

  await engine.saveMetric(owner, {
    id: 'ltv_cac',
    label: 'LTV to CAC Ratio',
    metrics: { ltv: 'avg_ltv', cac: 'cac' },
    sql: 'ltv / nullif(cac, 0)',
    category: 'Growth',
    defaultPeriod: '2026-01-01..2026-01-31',
    target: 5,
  })

  return engine
}

describe('derived metric leg-join compilation, execution, comparison, and caching', () => {
  test('aggregates each leg independently with physical dimension mapping and FULL OUTER JOIN without fan-out', async () => {
    const engine = await engineWithCrossModelMetrics()

    const byMonthAndRegion = await engine.queryMetric(owner, {
      metric: 'cac',
      breakdown: 'region',
    })
    expect(byMonthAndRegion.period).toBe('2026-01-01..2026-03-31')
    expect(byMonthAndRegion.grain).toBe('month')
    expect(byMonthAndRegion.target).toBe(150)
    expect(byMonthAndRegion.tables).toEqual(['models.customers', 'models.marketing_spend'])
    expect(byMonthAndRegion.sql).toContain('FULL OUTER JOIN')
    expect(byMonthAndRegion.rows).toEqual([
      { period: '2026-01-01 00:00:00', region: 'EMEA', value: 100 },
      { period: '2026-01-01 00:00:00', region: 'US', value: 200 },
      { period: '2026-01-01 00:00:00', region: null, value: 50 },
      { period: '2026-02-01 00:00:00', region: 'EMEA', value: null },
      { period: '2026-03-01 00:00:00', region: 'EMEA', value: null },
    ])

    const filtered = await engine.queryMetric(owner, {
      metric: 'cac',
      period: '2026-01-01..2026-01-31',
      grain: null,
      filters: { region: 'EMEA' },
    })
    expect(filtered.rows).toEqual([{ value: 100 }])
  })

  test('supports nested derived metrics, diamond DAGs, and timeMode latest combined with period legs', async () => {
    const engine = await engineWithCrossModelMetrics()

    const ltvCac = await engine.queryMetric(owner, {
      metric: 'ltv_cac',
      breakdown: 'region',
    })
    expect(ltvCac.target).toBe(5)
    expect(ltvCac.rows).toEqual([
      { region: 'EMEA', value: 9 },
      { region: 'US', value: 5 },
      { region: null, value: 10 },
    ])

    await engine.saveMetric(owner, {
      id: 'diamond_check',
      label: 'Diamond Check',
      metrics: { cac: 'cac', spend: 'ad_spend' },
      sql: 'spend - cac',
    })
    const diamond = await engine.queryMetric(owner, {
      metric: 'diamond_check',
      period: '2026-01-01..2026-01-31',
      filters: { region: 'EMEA' },
    })
    expect(diamond.rows).toEqual([{ value: 200 }])

    await engine.saveMetric(owner, {
      id: 'mrr_per_new_customer',
      label: 'Ending MRR per New Customer',
      metrics: { mrr: 'ending_mrr', cust: 'new_customers' },
      sql: 'mrr / nullif(cust, 0)',
    })
    const mixedMode = await engine.queryMetric(owner, {
      metric: 'mrr_per_new_customer',
      period: '2026-01-01..2026-01-31',
      grain: 'month',
      breakdown: 'region',
    })
    expect(mixedMode.rows).toEqual([
      { period: '2026-01-01 00:00:00', region: 'EMEA', value: 500 },
      { period: '2026-01-01 00:00:00', region: 'US', value: 500 },
      { period: '2026-01-01 00:00:00', region: null, value: null },
    ])
  })

  test('supports comparison periods on derived metrics', async () => {
    const engine = await engineWithCrossModelMetrics()
    await engine.saveModel(
      owner,
      'customers',
      `select * from (values
        (1, date '2026-01-06', 'EMEA', 'pro', 900.0),
        (2, date '2026-01-10', 'EMEA', 'pro', 900.0),
        (3, date '2026-01-14', 'EMEA', 'smb', 900.0),
        (4, date '2026-02-08', 'EMEA', 'pro', 900.0),
        (5, date '2026-02-12', 'EMEA', 'pro', 900.0)
      ) t(id, signup_date, country_region, plan, ltv_usd)`,
    )

    const compared = await engine.queryMetric(owner, {
      metric: 'cac',
      period: '2026-02-01..2026-02-28',
      grain: null,
      filters: { region: 'EMEA' },
      compare: 'previous',
    })
    expect(compared.comparison).toEqual({
      kind: 'previous',
      from: '2026-01-04',
      to: '2026-02-01',
    })
    expect(compared.rows).toEqual([{ value: 300 }])
    expect(compared.comparisonRows).toEqual([{ value: 100 }])
  })

  test('refuses unshared breakdowns, unshared filters, and time queries when a leg lacks timeColumn', async () => {
    const engine = await engineWithCrossModelMetrics()

    await expect(engine.queryMetric(owner, { metric: 'cac', breakdown: 'channel' })).rejects.toThrow(
      /channel.*shared.*region/i,
    )

    await expect(engine.queryMetric(owner, { metric: 'cac', filters: { plan: 'pro' } })).rejects.toThrow(
      /plan.*shared.*region/i,
    )

    await engine.saveModel(owner, 'static_budget', "select 'EMEA' as region, 1000.0 as budget", {
      dimensions: { region: {} },
    })
    await engine.saveMetric(owner, {
      id: 'budget',
      label: 'Budget',
      model: 'static_budget',
      sql: 'sum(budget)',
    })
    await engine.saveMetric(owner, {
      id: 'spend_vs_budget',
      label: 'Spend vs Budget',
      metrics: { spend: 'ad_spend', budget: 'budget' },
      sql: 'spend / nullif(budget, 0)',
    })

    await expect(engine.queryMetric(owner, { metric: 'spend_vs_budget', grain: 'month' })).rejects.toThrow(
      /budget.*static_budget.*timeColumn/i,
    )

    await expect(
      engine.queryMetric(owner, { metric: 'spend_vs_budget', period: 'last_30_days' }),
    ).rejects.toThrow(/budget.*static_budget.*timeColumn/i)

    const untimed = await engine.queryMetric(owner, {
      metric: 'spend_vs_budget',
      filters: { region: 'EMEA' },
    })
    expect(untimed.rows).toEqual([{ value: 0.9 }])
  })

  test('caches derived queries recursively and invalidates when any leg metric or leaf model changes', async () => {
    const engine = await engineWithCrossModelMetrics()

    const first = await engine.queryMetric(owner, {
      metric: 'ltv_cac',
      filters: { region: 'EMEA' },
    })
    expect(first.cached).toBe(false)
    expect(first.rows).toEqual([{ value: 9 }])

    const second = await engine.queryMetric(owner, {
      metric: 'ltv_cac',
      filters: { region: 'EMEA' },
    })
    expect(second.cached).toBe(true)
    expect(second.rows).toEqual([{ value: 9 }])

    await engine.saveMetric(owner, {
      id: 'ad_spend',
      label: 'Paid Ad Spend',
      model: 'marketing_spend',
      sql: 'sum(spend) * 2',
      rows: 'is_paid',
      format: 'currency',
    })

    const afterLegEdit = await engine.queryMetric(owner, {
      metric: 'ltv_cac',
      filters: { region: 'EMEA' },
    })
    expect(afterLegEdit.cached).toBe(false)
    expect(afterLegEdit.rows).toEqual([{ value: 4.5 }])

    await engine.saveModel(
      owner,
      'marketing_spend',
      `select * from (values
        (date '2026-01-05', 'EMEA', 'google', true, 150.0)
      ) t(spend_date, geo_region, channel, is_paid, spend)`,
    )

    const afterModelRebuild = await engine.queryMetric(owner, {
      metric: 'ltv_cac',
      filters: { region: 'EMEA' },
    })
    expect(afterModelRebuild.cached).toBe(false)
    expect(afterModelRebuild.rows).toEqual([{ value: 9 }])
  })

  test('compileMultiMetricQuery joins multiple metrics (including derived) for multi-metric widgets and refuses unshared breakdowns', async () => {
    const engine = await engineWithCrossModelMetrics()
    const workspace = workspaceOf(engine)
    const [metricFiles, modelFiles] = await Promise.all([workspace.metricFiles(), workspace.modelFiles()])
    const metricsById = new Map(metricFiles.metrics.map((m) => [m.id, m]))
    const modelsByName = new Map(modelFiles.map((m) => [m.name, m]))
    const today = parseDay('2026-03-20')!

    const compiled = compileMultiMetricQuery({
      legs: [
        { alias: 'ad_spend', metricId: 'ad_spend' },
        { alias: 'cac', metricId: 'cac' },
      ],
      metricsById,
      modelsByName,
      options: {
        period: '2026-01-01..2026-03-31',
        grain: 'month',
        breakdown: 'region',
      },
      today,
    })
    expect(compiled.allowedDimensions).toEqual(['region'])
    expect(compiled.tables).toEqual(['models.customers', 'models.marketing_spend'])
    expect(compiled.primary.sql).toContain('FULL OUTER JOIN')
    expect(compiled.primary.sql).toContain('"ad_spend"')
    expect(compiled.primary.sql).toContain('"cac"')

    expect(() =>
      compileMultiMetricQuery({
        legs: [
          { alias: 'ad_spend', metricId: 'ad_spend' },
          { alias: 'new_customers', metricId: 'new_customers' },
        ],
        metricsById,
        modelsByName,
        options: { breakdown: 'channel' },
        today,
      }),
    ).toThrow(/channel.*shared.*region/i)
  })
})
