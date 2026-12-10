import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef } from '../shared/types.ts'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'

afterEach(cleanup)

async function setupDealsEngine() {
  const engine = await openTestEngine({ clock: () => new Date('2026-02-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-01-10', 'EMEA', 'Alice', true,  1000.0),
      (2, date '2026-01-20', 'US',   'Bob',   true,  2000.0),
      (3, date '2026-01-25', 'EMEA', 'Alice', false, 500.0),
      (4, date '2026-02-05', 'EMEA', 'Alice', true,  3000.0),
      (5, date '2026-02-10', 'US',   'Bob',   true,  4000.0)
    ) t(id, closed_at, geo_region, owner, is_won, amount)`,
    {
      timeColumn: 'closed_at',
      dimensions: {
        region: { label: 'Region', column: 'geo_region' },
        owner: { label: 'Owner' },
      },
    },
  )
  await engine.saveMetric(owner, {
    id: 'won_revenue',
    label: 'Won Revenue',
    model: 'deals',
    sql: 'sum(amount)',
    rows: 'is_won',
    defaultPeriod: 'year_to_date',
    defaultGrain: 'month',
    format: 'currency',
    decimals: 0,
  })
  return engine
}

describe('per-filter ignoresFilters across SQL, metric, cache, and rows-behind', () => {
  test('isolates ignored values, auto grain, cache variants, and save-time validation', async () => {
    const engine = await setupDealsEngine()
    const badDashboard: DashboardDef = {
      id: 'bad_ignore',
      title: 'Bad Ignore',
      filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' }],
      blocks: [
        {
          id: 'rev',
          title: 'Revenue',
          type: 'kpi',
          metric: 'won_revenue',
          ignoresFilters: ['nonexistent'],
        },
      ],
    }
    expect((await engine.saveDashboard(owner, badDashboard)).result).toMatchObject({ saved: false })

    const partialDashboard: DashboardDef = {
      id: 'partial_ignore',
      title: 'Partial Ignore',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-02-28' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'period' },
        { id: 'country', label: 'Country', type: 'select', multiple: true, options: ['US', 'EMEA'] },
      ],
      blocks: [
        {
          id: 'metric_fixed_period',
          title: 'Revenue (Fixed Period)',
          type: 'line',
          metric: 'won_revenue',
          filterMap: { country: 'region' },
          ignoresFilters: ['period'],
        },
        {
          id: 'metric_pinned_and_ignored',
          title: 'Pinned All-Time',
          type: 'kpi',
          metric: 'won_revenue',
          period: 'all_time',
          filterMap: { country: 'region' },
          ignoresFilters: ['period'],
        },
        {
          id: 'sql_fixed_period',
          title: 'SQL Fixed Period',
          type: 'kpi',
          rows: 'select id, closed_at, geo_region, owner, amount from models.deals where is_won and {{period: closed_at}} [[and geo_region in {{country}}]]',
          sql: 'select coalesce(sum(amount), 0) as value from rows',
          ignoresFilters: ['period'],
        },
      ],
    }

    expect((await engine.saveDashboard(owner, partialDashboard)).result).toMatchObject({ saved: true })

    const first = await engine.dashboard(owner, 'partial_ignore', {
      period: '2026-02-01..2026-02-07',
      country: ['EMEA'],
    })
    const firstById = new Map(first.widgets.map((w) => [w.id, w]))
    const metricFixed = firstById.get('metric_fixed_period')
    expect(metricFixed?.error).toBeNull()
    expect(metricFixed?.ignoresFilters).toEqual(['period'])
    expect(metricFixed?.filters).toEqual(['country', 'grain'])
    expect(metricFixed?.grain).toBe('week')
    expect(metricFixed?.grainFilter).toBe('grain')
    const totalFixed = metricFixed?.result?.rows.reduce((sum, row) => sum + Number(row.value), 0)
    expect(totalFixed).toBe(4000)

    const sqlFixed = firstById.get('sql_fixed_period')
    expect(sqlFixed?.error).toBeNull()
    expect(sqlFixed?.ignoresFilters).toEqual(['period'])
    expect(sqlFixed?.filters).toEqual(['country'])
    expect(sqlFixed?.result?.rows).toEqual([{ value: 4000 }])

    const second = await engine.dashboard(owner, 'partial_ignore', {
      period: '2026-01-01..2026-01-07',
      country: ['EMEA'],
    })
    const secondById = new Map(second.widgets.map((w) => [w.id, w]))
    expect(secondById.get('metric_fixed_period')?.cached).toBe(true)
    expect(secondById.get('sql_fixed_period')?.cached).toBe(true)

    const rowsBehind = await engine.exploreRows(viewer, 'partial_ignore', {
      widgetId: 'sql_fixed_period',
      filters: { period: '2026-02-01..2026-02-07', country: ['EMEA'] },
      point: {},
    })
    expect(rowsBehind.total).toBe(2)
    expect(rowsBehind.rows.map((r) => Number(r.id)).toSorted((a, b) => a - b)).toEqual([1, 4])
  })
})
