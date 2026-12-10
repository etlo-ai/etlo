import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'

afterEach(cleanup)

async function setupEngineWithTextAndNumbers() {
  const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-02-01', 'Acme Corp', 100.0, 1),
      (2, date '2026-02-02', 'acme_test', 250.0, 2),
      (3, date '2026-02-03', '50% off', 500.0, 4),
      (4, date '2026-02-04', 'a\\b\\c', 5000.0, 8),
      (5, date '2026-02-05', cast(null as varchar), cast(null as double), 16),
      (6, date '2026-02-06', 'Beta', 0.0, 32)
    ) t(id, closed_at, deal, amount, weight)`,
    {
      timeColumn: 'closed_at',
      dimensions: {
        deal: { label: 'Deal' },
        amount: { label: 'Amount' },
      },
    },
  )
  await engine.saveMetric(owner, {
    id: 'weight_sum',
    label: 'Weight Sum',
    model: 'deals',
    sql: 'sum(weight)',
    defaultPeriod: 'all_time',
  })
  const saved = await engine.saveDashboard(owner, {
    id: 'operators',
    title: 'Operator Parity',
    filters: [
      { id: 'deal', label: 'Deal', type: 'text', defaultOperator: 'contains' },
      { id: 'amount', label: 'Amount', type: 'number', defaultOperator: 'gte' },
      { id: 'bare_deal', label: 'Bare Deal', type: 'text' },
    ],
    blocks: [
      {
        id: 'summary',
        type: 'text',
        markdown: 'Deal: {{deal}} | Amount: {{amount}}',
      },
      {
        id: 'sql_total',
        title: 'SQL Total',
        type: 'kpi',
        rows: 'select id, deal, amount, weight from models.deals where true [[and {{deal: deal}}]] [[and {{amount: amount}}]]',
        sql: 'select coalesce(sum(weight), 0) as value from rows',
      },
      {
        id: 'metric_total',
        title: 'Metric Total',
        type: 'kpi',
        metric: 'weight_sum',
      },
      {
        id: 'bare_sql',
        title: 'Bare SQL',
        type: 'kpi',
        sql: 'select coalesce(sum(weight), 0) as value from models.deals where true [[and deal = {{bare_deal}}]]',
      },
    ],
  })
  if (!saved.result.saved) throw new Error(`Setup failed: ${JSON.stringify(saved.result)}`)
  return engine
}

describe('text and number operators across SQL widgets, governed metrics, Explore, and rows-behind', () => {
  test('matches identical sums and rows for every text operator including wildcard escaping and NULL preservation', async () => {
    const engine = await setupEngineWithTextAndNumbers()

    const cases: { name: string; deal: unknown; expectedWeight: number; expectedIds: number[] }[] = [
      { name: 'plain string exact', deal: 'Acme Corp', expectedWeight: 1, expectedIds: [1] },
      { name: 'op is exact', deal: { op: 'is', value: 'Acme Corp' }, expectedWeight: 1, expectedIds: [1] },
      {
        name: 'op is_not preserves NULL',
        deal: { op: 'is_not', value: 'Acme Corp' },
        expectedWeight: 2 + 4 + 8 + 16 + 32,
        expectedIds: [2, 3, 4, 5, 6],
      },
      {
        name: 'op contains case-insensitive',
        deal: { op: 'contains', value: 'ACME' },
        expectedWeight: 1 + 2,
        expectedIds: [1, 2],
      },
      {
        name: 'op contains escapes % wildcard',
        deal: { op: 'contains', value: '50%' },
        expectedWeight: 4,
        expectedIds: [3],
      },
      {
        name: 'op contains escapes _ wildcard',
        deal: { op: 'contains', value: 'e_t' },
        expectedWeight: 2,
        expectedIds: [2],
      },
      {
        name: 'op contains escapes backslash',
        deal: { op: 'contains', value: 'a\\b' },
        expectedWeight: 8,
        expectedIds: [4],
      },
      {
        name: 'op does_not_contain escapes wildcards and preserves NULL',
        deal: { op: 'does_not_contain', value: 'acme' },
        expectedWeight: 4 + 8 + 16 + 32,
        expectedIds: [3, 4, 5, 6],
      },
      {
        name: 'op starts_with case-insensitive and escaped',
        deal: { op: 'starts_with', value: 'acme_' },
        expectedWeight: 2,
        expectedIds: [2],
      },
      {
        name: 'op is_empty matches NULL only',
        deal: { op: 'is_empty' },
        expectedWeight: 16,
        expectedIds: [5],
      },
      {
        name: 'op is_not_empty excludes NULL only',
        deal: { op: 'is_not_empty' },
        expectedWeight: 1 + 2 + 4 + 8 + 32,
        expectedIds: [1, 2, 3, 4, 6],
      },
    ]

    for (const c of cases) {
      const filters = { deal: c.deal as never }
      const dash = await engine.dashboard(viewer, 'operators', filters)
      expect(dash.filterProblems).toEqual({})

      const sqlWidget = dash.widgets.find((w) => w.id === 'sql_total')
      const metricWidget = dash.widgets.find((w) => w.id === 'metric_total')
      expect({ case: c.name, sql: sqlWidget?.result?.rows[0]?.value }).toEqual({
        case: c.name,
        sql: c.expectedWeight,
      })
      expect({ case: c.name, metric: metricWidget?.result?.rows[0]?.value }).toEqual({
        case: c.name,
        metric: c.expectedWeight,
      })

      const exploredMetric = await engine.explore(viewer, 'operators', {
        widgetId: 'metric_total',
        filters,
      })
      expect({ case: c.name, explore: exploredMetric.widget.result?.rows[0]?.value }).toEqual({
        case: c.name,
        explore: c.expectedWeight,
      })

      const rowsSql = await engine.exploreRows(viewer, 'operators', {
        widgetId: 'sql_total',
        filters,
        point: {},
      })
      const rowsMetric = await engine.exploreRows(viewer, 'operators', {
        widgetId: 'metric_total',
        filters,
        point: {},
      })
      const idsOf = (rows: Record<string, unknown>[]) => rows.map((r) => Number(r.id)).sort((a, b) => a - b)
      expect({ case: c.name, sqlIds: idsOf(rowsSql.rows) }).toEqual({
        case: c.name,
        sqlIds: c.expectedIds,
      })
      expect({ case: c.name, metricIds: idsOf(rowsMetric.rows) }).toEqual({
        case: c.name,
        metricIds: c.expectedIds,
      })
    }
  })

  test('matches identical sums and rows for every number operator including between bounds and NULL preservation', async () => {
    const engine = await setupEngineWithTextAndNumbers()

    const cases: { name: string; amount: unknown; expectedWeight: number; expectedIds: number[] }[] = [
      { name: 'plain number eq', amount: 100, expectedWeight: 1, expectedIds: [1] },
      { name: 'op eq', amount: { op: 'eq', value: 250 }, expectedWeight: 2, expectedIds: [2] },
      {
        name: 'op neq preserves NULL',
        amount: { op: 'neq', value: 100 },
        expectedWeight: 2 + 4 + 8 + 16 + 32,
        expectedIds: [2, 3, 4, 5, 6],
      },
      { name: 'op gt', amount: { op: 'gt', value: 250 }, expectedWeight: 4 + 8, expectedIds: [3, 4] },
      {
        name: 'op gte',
        amount: { op: 'gte', value: 250 },
        expectedWeight: 2 + 4 + 8,
        expectedIds: [2, 3, 4],
      },
      { name: 'op lt', amount: { op: 'lt', value: 250 }, expectedWeight: 1 + 32, expectedIds: [1, 6] },
      {
        name: 'op lte',
        amount: { op: 'lte', value: 250 },
        expectedWeight: 1 + 2 + 32,
        expectedIds: [1, 2, 6],
      },
      {
        name: 'op between inclusive',
        amount: { op: 'between', min: 100, max: 500 },
        expectedWeight: 1 + 2 + 4,
        expectedIds: [1, 2, 3],
      },
      {
        name: 'op between min only',
        amount: { op: 'between', min: 500, max: null },
        expectedWeight: 4 + 8,
        expectedIds: [3, 4],
      },
      {
        name: 'op between max only',
        amount: { op: 'between', min: null, max: 100 },
        expectedWeight: 1 + 32,
        expectedIds: [1, 6],
      },
      {
        name: 'op between both null clears',
        amount: { op: 'between', min: null, max: null },
        expectedWeight: 1 + 2 + 4 + 8 + 16 + 32,
        expectedIds: [1, 2, 3, 4, 5, 6],
      },
      { name: 'op is_empty', amount: { op: 'is_empty' }, expectedWeight: 16, expectedIds: [5] },
      {
        name: 'op is_not_empty',
        amount: { op: 'is_not_empty' },
        expectedWeight: 1 + 2 + 4 + 8 + 32,
        expectedIds: [1, 2, 3, 4, 6],
      },
    ]

    for (const c of cases) {
      const filters = { amount: c.amount as never }
      const dash = await engine.dashboard(viewer, 'operators', filters)
      expect(dash.filterProblems).toEqual({})

      const sqlWidget = dash.widgets.find((w) => w.id === 'sql_total')
      const metricWidget = dash.widgets.find((w) => w.id === 'metric_total')
      expect({ case: c.name, sql: sqlWidget?.result?.rows[0]?.value }).toEqual({
        case: c.name,
        sql: c.expectedWeight,
      })
      expect({ case: c.name, metric: metricWidget?.result?.rows[0]?.value }).toEqual({
        case: c.name,
        metric: c.expectedWeight,
      })

      const rowsMetric = await engine.exploreRows(viewer, 'operators', {
        widgetId: 'metric_total',
        filters,
        point: {},
      })
      const ids = rowsMetric.rows.map((r) => Number(r.id)).sort((a, b) => a - b)
      expect({ case: c.name, ids }).toEqual({ case: c.name, ids: c.expectedIds })
    }
  })

  test('advertises filterCapabilities, reports inverted between problem, rejects operators on bare {{id}}, and resolves structured default live values', async () => {
    const engine = await setupEngineWithTextAndNumbers()

    const base = await engine.dashboard(viewer, 'operators')
    expect(base.filterCapabilities).toEqual({
      deal: { supportsConditions: true },
      amount: { supportsConditions: true },
      bare_deal: { supportsConditions: false },
    })

    const inverted = await engine.dashboard(viewer, 'operators', {
      amount: { op: 'between', min: 500, max: 100 },
    })
    expect(inverted.filterProblems.amount).toMatch(/min.*max|greater/i)

    const bareOk = await engine.dashboard(viewer, 'operators', { bare_deal: 'Acme Corp' })
    expect(bareOk.widgets.find((w) => w.id === 'bare_sql')?.result?.rows[0]?.value).toBe(1)

    const bareRefused = await engine.dashboard(viewer, 'operators', {
      bare_deal: { op: 'contains', value: 'Acme' },
    })
    expect(bareRefused.widgets.find((w) => w.id === 'bare_sql')?.error).toMatch(/{{bare_deal: col}}/i)

    await engine.saveDashboard(owner, {
      id: 'structured_defaults',
      title: 'Structured Defaults',
      filters: [
        {
          id: 'deal',
          label: 'Deal',
          type: 'text',
          defaultOperator: 'contains',
          default: { op: 'contains', value: 'acme' },
        },
        {
          id: 'amount',
          label: 'Amount',
          type: 'number',
          defaultOperator: 'between',
          default: { op: 'between', min: 100, max: 500 },
        },
      ],
      blocks: [
        { id: 'note', type: 'text', markdown: '{{deal}} / {{amount}}' },
        {
          id: 'k',
          title: 'Total',
          type: 'kpi',
          sql: 'select coalesce(sum(weight), 0) as value from models.deals where true [[and {{deal: deal}}]] [[and {{amount: amount}}]]',
        },
      ],
    })
    const live = await engine.dashboardLiveValues(viewer, 'structured_defaults')
    expect(live.liveValues).toEqual([
      { block: 'note', liveValue: '{{deal}}', state: 'filter', value: { op: 'contains', value: 'acme' } },
      {
        block: 'note',
        liveValue: '{{amount}}',
        state: 'filter',
        value: { op: 'between', min: 100, max: 500 },
      },
    ])
    expect(live.widgets[0]?.result?.rows[0]?.value).toBe(3)
  })
})
