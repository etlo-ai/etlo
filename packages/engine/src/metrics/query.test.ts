import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'

afterEach(cleanup)

const FIXED_NOW = new Date('2026-03-15T12:00:00.000Z')

async function engineWithSalesAndSnapshots() {
  const engine = await openTestEngine({ clock: () => FIXED_NOW })

  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-01-10', 'EMEA', 'enterprise', true, true, 100.0),
      (2, date '2026-01-20', 'US',   'smb',        true, false, 50.0),
      (3, date '2026-02-05', 'EMEA', 'enterprise', true, true, 200.0),
      (4, date '2026-02-15', 'US',   'enterprise', true, true, 300.0),
      (5, date '2026-03-01', 'EMEA', 'smb',        true, true, 400.0),
      (6, date '2026-03-10', 'US',   'smb',        false, false, 999.0)
    ) t(id, closed_at, country_region, segment, is_closed, is_won, amount)`,
    {
      description: 'Deals table',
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
      (date '2026-01-15', 'EMEA', 1000.0),
      (date '2026-01-31', 'EMEA', 1200.0),
      (date '2026-01-31', 'US',   800.0),
      (date '2026-02-15', 'EMEA', 1300.0),
      (date '2026-02-28', 'EMEA', 1500.0),
      (date '2026-02-28', 'US',   900.0)
    ) t(snapshot_date, region, mrr)`,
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
    category: 'Revenue',
    defaultGrain: 'month',
    defaultPeriod: '2026-01-01..2026-03-31',
    target: 1000,
    format: 'currency',
  })

  await engine.saveMetric(owner, {
    id: 'win_rate',
    label: 'Win Rate',
    model: 'deals',
    sql: 'count(*) filter (where is_won)::double / nullif(count(*), 0)',
    rows: 'is_closed',
    format: 'percent',
  })

  await engine.saveMetric(owner, {
    id: 'ending_mrr',
    label: 'Ending MRR',
    model: 'mrr_snapshots',
    sql: 'sum(mrr)',
    timeMode: 'latest',
    format: 'currency',
  })

  return engine
}

describe('query_metric compilation, execution, caching, and refusals', () => {
  test('applies rows as base WHERE filter, falls back to defaultPeriod and defaultGrain, returns target, SQL, and trust envelope', async () => {
    const engine = await engineWithSalesAndSnapshots()

    const result = await engine.queryMetric(owner, { metric: 'won_revenue' })
    expect(result.metric.id).toBe('won_revenue')
    expect(result.period).toBe('2026-01-01..2026-03-31')
    expect(result.grain).toBe('month')
    expect(result.target).toBe(1000)
    expect(result.rows).toEqual([
      { period: '2026-01-01 00:00:00', value: 100 },
      { period: '2026-02-01 00:00:00', value: 500 },
      { period: '2026-03-01 00:00:00', value: 400 },
    ])
    expect(result.sql).toContain('is_won')
    expect(result.trust.timezone).toBeTruthy()

    const winRate = await engine.queryMetric(owner, {
      metric: 'win_rate',
      period: '2026-01-01..2026-03-31',
    })
    expect(winRate.grain).toBeNull()
    expect(winRate.rows).toEqual([{ value: 0.8 }])
  })

  test('supports breakdowns and bound-parameter filters over physical column mappings', async () => {
    const engine = await engineWithSalesAndSnapshots()

    const result = await engine.queryMetric(owner, {
      metric: 'won_revenue',
      grain: null,
      breakdown: 'region',
      filters: { segment: 'enterprise' },
    })

    expect(result.breakdown).toBe('region')
    expect(result.rows).toEqual([
      { region: 'EMEA', value: 300 },
      { region: 'US', value: 300 },
    ])

    const multi = await engine.queryMetric(owner, {
      metric: 'won_revenue',
      grain: null,
      filters: { region: ['EMEA', 'US'], segment: 'smb' },
    })
    expect(multi.rows).toEqual([{ value: 400 }])
  })

  test('supports comparison periods returning comparison bounds and comparisonRows', async () => {
    const engine = await engineWithSalesAndSnapshots()

    const result = await engine.queryMetric(owner, {
      metric: 'won_revenue',
      period: '2026-02-01..2026-02-28',
      grain: null,
      compare: 'previous',
    })

    expect(result.rows).toEqual([{ value: 500 }])
    expect(result.comparison).toEqual({
      kind: 'previous',
      from: '2026-01-04',
      to: '2026-02-01',
    })
    expect(result.comparisonRows).toEqual([{ value: 100 }])
  })

  test('supports timeMode latest for point-in-time snapshot aggregation (ungrouped and by grain)', async () => {
    const engine = await engineWithSalesAndSnapshots()

    const ungrouped = await engine.queryMetric(owner, {
      metric: 'ending_mrr',
      period: '2026-01-01..2026-02-28',
    })
    expect(ungrouped.rows).toEqual([{ value: 2400 }])

    const monthly = await engine.queryMetric(owner, {
      metric: 'ending_mrr',
      period: '2026-01-01..2026-02-28',
      grain: 'month',
    })
    expect(monthly.rows).toEqual([
      { period: '2026-01-01 00:00:00', value: 2000 },
      { period: '2026-02-01 00:00:00', value: 2400 },
    ])

    const byRegion = await engine.queryMetric(owner, {
      metric: 'ending_mrr',
      period: '2026-01-01..2026-01-31',
      breakdown: 'region',
    })
    expect(byRegion.rows).toEqual([
      { region: 'EMEA', value: 1200 },
      { region: 'US', value: 800 },
    ])
  })

  test('caches metric query results keyed by revision and invalidates on model or metric update', async () => {
    const engine = await engineWithSalesAndSnapshots()

    const first = await engine.queryMetric(owner, { metric: 'won_revenue', grain: null })
    expect(first.cached).toBe(false)
    expect(first.rows).toEqual([{ value: 1000 }])

    const second = await engine.queryMetric(owner, { metric: 'won_revenue', grain: null })
    expect(second.cached).toBe(true)
    expect(second.rows).toEqual([{ value: 1000 }])

    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won Revenue',
      model: 'deals',
      sql: 'sum(amount) * 2',
      rows: 'is_won',
      defaultGrain: 'month',
      defaultPeriod: '2026-01-01..2026-03-31',
    })

    const afterEdit = await engine.queryMetric(owner, { metric: 'won_revenue', grain: null })
    expect(afterEdit.cached).toBe(false)
    expect(afterEdit.rows).toEqual([{ value: 2000 }])
  })

  test('surfaces model check warning failures in the trust envelope', async () => {
    const engine = await openTestEngine({ clock: () => FIXED_NOW })
    await engine.saveModel(owner, 'checked_orders', 'select 1 as id, -50 as amount', {
      checks: [
        {
          id: 'positive_amount',
          kind: 'sql',
          sql: 'select id from {{this}} where amount < 0',
          description: 'Amounts should be non-negative',
          onFail: 'warn',
        },
      ],
    })
    await engine.saveMetric(owner, {
      id: 'checked_total',
      label: 'Checked Total',
      model: 'checked_orders',
      sql: 'sum(amount)',
    })

    const result = await engine.queryMetric(owner, { metric: 'checked_total' })
    expect(result.rows).toEqual([{ value: -50 }])
    expect(result.trust.warnings?.some((w) => w.message.includes('positive_amount'))).toBe(true)
  })

  test('returns structured self-correcting refusals for unknown metric, undeclared dimension, missing timeColumn, and invalid filter', async () => {
    const engine = await engineWithSalesAndSnapshots()
    await engine.saveModel(owner, 'timeless', "select 1 as id, 'a' as tag, 10 as val", {
      dimensions: { tag: {} },
    })
    await engine.saveMetric(owner, {
      id: 'timeless_total',
      label: 'Timeless Total',
      model: 'timeless',
      sql: 'sum(val)',
    })

    await expect(engine.queryMetric(owner, { metric: 'no_such_metric' })).rejects.toThrow(
      /no_such_metric.*won_revenue/i,
    )
    await expect(engine.queryMetric(owner, { metric: 'won_revenue', breakdown: 'bad_dim' })).rejects.toThrow(
      /bad_dim.*region.*segment/i,
    )
    await expect(
      engine.queryMetric(owner, { metric: 'won_revenue', filters: { bad_filter: 'x' } }),
    ).rejects.toThrow(/bad_filter.*region.*segment/i)
    await expect(
      engine.queryMetric(owner, { metric: 'timeless_total', period: 'last_30_days' }),
    ).rejects.toThrow(/timeColumn/i)
    await expect(
      engine.queryMetric(owner, { metric: 'won_revenue', period: 'not_a_period' }),
    ).rejects.toThrow(/period/i)
    await expect(
      engine.queryMetric(owner, { metric: 'won_revenue', period: 'all_time', compare: 'previous' }),
    ).rejects.toThrow(/compare/i)
  })

  test('inlineParams skips $pN placeholders inside SQL line and block comments', async () => {
    const engine = await engineWithSalesAndSnapshots()
    await engine.saveMetric(owner, {
      id: 'comment_param_rev',
      label: 'Commented Param Revenue',
      model: 'deals',
      sql: '/* baseline $p99 */ sum(amount) -- compare with $p0',
      rows: 'is_won -- filter $p42',
    })
    const result = await engine.queryMetric(owner, {
      metric: 'comment_param_rev',
      filters: { region: 'EMEA' },
    })
    expect(result.rows).toEqual([{ value: 700 }])
    expect(result.sql).toContain('/* baseline $p99 */')
    expect(result.sql).toContain('-- compare with $p0')
    expect(result.sql).toContain("'EMEA'")
  })
})
