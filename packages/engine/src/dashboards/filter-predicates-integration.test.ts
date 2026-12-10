import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'

afterEach(cleanup)

async function setupEngineWithBlanksAndLiterals() {
  const engine = await openTestEngine({ clock: () => new Date('2026-03-15T12:00:00Z') })
  await engine.saveModel(
    owner,
    'deals',
    `select * from (values
      (1, date '2026-02-01', 'EMEA', 100.0),
      (2, date '2026-02-02', 'Test', 200.0),
      (3, date '2026-02-03', cast(null as varchar), 400.0),
      (4, date '2026-02-04', 'null', 800.0),
      (5, date '2026-02-05', '(none)', 1600.0)
    ) t(id, closed_at, region, amount)`,
    { timeColumn: 'closed_at', dimensions: { region: { label: 'Region' } } },
  )
  await engine.saveMetric(owner, {
    id: 'revenue',
    label: 'Revenue',
    model: 'deals',
    sql: 'sum(amount)',
    defaultPeriod: 'all_time',
  })
  await engine.saveDashboard(owner, {
    id: 'predicates',
    title: 'Predicate Parity',
    filters: [
      {
        id: 'region',
        label: 'Region',
        type: 'select',
        multiple: true,
        options: 'select distinct region from models.deals order by region nulls last',
      },
    ],
    blocks: [
      {
        id: 'sql_total',
        title: 'SQL Total',
        type: 'kpi',
        rows: 'select id, region, amount from models.deals where true [[and {{region: region}}]]',
        sql: 'select coalesce(sum(amount), 0) as value from rows',
      },
      {
        id: 'metric_total',
        title: 'Metric Total',
        type: 'kpi',
        metric: 'revenue',
      },
    ],
  })
  return engine
}

describe('select include/exclude and (none) parity across SQL widgets, metric widgets, Explore, and rows-behind', () => {
  test('matches identical totals and rows across SQL and governed metric widgets for every NULL and exclude combination', async () => {
    const engine = await setupEngineWithBlanksAndLiterals()

    const cases: { name: string; filter: unknown; expectedTotal: number; expectedIds: number[] }[] = [
      { name: 'include (none) only', filter: [null], expectedTotal: 400, expectedIds: [3] },
      { name: 'include EMEA + (none)', filter: ['EMEA', null], expectedTotal: 500, expectedIds: [1, 3] },
      {
        name: 'exclude Test preserves NULL',
        filter: { exclude: ['Test'] },
        expectedTotal: 100 + 400 + 800 + 1600,
        expectedIds: [1, 3, 4, 5],
      },
      {
        name: 'exclude (none) removes NULL only',
        filter: { exclude: [null] },
        expectedTotal: 100 + 200 + 800 + 1600,
        expectedIds: [1, 2, 4, 5],
      },
      {
        name: 'exclude Test + (none)',
        filter: { exclude: ['Test', null] },
        expectedTotal: 100 + 800 + 1600,
        expectedIds: [1, 4, 5],
      },
      {
        name: 'literal "null" stays distinct from SQL NULL',
        filter: ['null'],
        expectedTotal: 800,
        expectedIds: [4],
      },
      {
        name: 'literal "(none)" stays distinct from SQL NULL',
        filter: ['(none)'],
        expectedTotal: 1600,
        expectedIds: [5],
      },
      {
        name: 'empty exclude acts as cleared (all rows)',
        filter: { exclude: [] },
        expectedTotal: 3100,
        expectedIds: [1, 2, 3, 4, 5],
      },
    ]

    for (const c of cases) {
      const filters = { region: c.filter as never }
      const dash = await engine.dashboard(viewer, 'predicates', filters)
      expect(dash.filterProblems).toEqual({})

      const sqlWidget = dash.widgets.find((w) => w.id === 'sql_total')
      const metricWidget = dash.widgets.find((w) => w.id === 'metric_total')
      expect({ case: c.name, sql: sqlWidget?.result?.rows[0]?.value }).toEqual({
        case: c.name,
        sql: c.expectedTotal,
      })
      expect({ case: c.name, metric: metricWidget?.result?.rows[0]?.value }).toEqual({
        case: c.name,
        metric: c.expectedTotal,
      })

      const exploredMetric = await engine.explore(viewer, 'predicates', {
        widgetId: 'metric_total',
        filters,
      })
      expect({ case: c.name, explore: exploredMetric.widget.result?.rows[0]?.value }).toEqual({
        case: c.name,
        explore: c.expectedTotal,
      })

      const metricRows = await engine.exploreRows(viewer, 'predicates', {
        widgetId: 'metric_total',
        filters,
        point: {},
      })
      const sqlRows = await engine.exploreRows(viewer, 'predicates', {
        widgetId: 'sql_total',
        filters,
        point: {},
      })
      expect({
        case: c.name,
        metricIds: metricRows.rows.map((r) => Number(r.id)).sort((a, b) => a - b),
      }).toEqual({ case: c.name, metricIds: c.expectedIds })
      expect({
        case: c.name,
        sqlIds: sqlRows.rows.map((r) => Number(r.id)).sort((a, b) => a - b),
      }).toEqual({ case: c.name, sqlIds: c.expectedIds })
    }
  })

  test('filterOptions preserves SQL NULL as { value: null, label: "(none)" } distinct from literal "null" and "(none)"', async () => {
    const engine = await setupEngineWithBlanksAndLiterals()
    const options = await engine.filterOptions(viewer, 'predicates')
    expect(options.region?.error).toBeNull()
    expect(options.region?.options).toEqual([
      { value: '(none)', label: '(none)' },
      { value: 'EMEA', label: 'EMEA' },
      { value: 'Test', label: 'Test' },
      { value: 'null', label: 'null' },
      { value: null, label: '(none)' },
    ])
  })

  test('derives per-filter supportsConditions across dashboard, stream, draft, and explore responses', async () => {
    const engine = await setupEngineWithBlanksAndLiterals()
    await engine.saveDashboard(owner, {
      id: 'mixed_caps',
      title: 'Mixed Capabilities',
      filters: [
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'Test'] },
        { id: 'stage', label: 'Stage', type: 'select', options: ['open', 'won'] },
        { id: 'unused', label: 'Unused', type: 'select', options: ['x'] },
        { id: 'ignored_bare', label: 'Ignored Bare', type: 'select', options: ['a'] },
      ],
      blocks: [
        {
          id: 'bound_sql',
          title: 'Bound SQL',
          type: 'kpi',
          sql: 'select count(*) as value from models.deals where true [[and {{region: region}}]]',
        },
        {
          id: 'metric_w',
          title: 'Metric',
          type: 'kpi',
          metric: 'revenue',
        },
        {
          id: 'bare_sql',
          title: 'Bare SQL',
          type: 'kpi',
          sql: 'select count(*) as value from models.deals where true [[and region in {{region}}]] [[and region = {{stage}}]]',
        },
        {
          id: 'bare_ignored',
          title: 'Bare Ignored',
          type: 'kpi',
          ignoresFilters: ['ignored_bare'],
          sql: 'select count(*) as value from models.deals where true [[and region = {{ignored_bare}}]]',
        },
      ],
    })

    const expectedDashboardCaps = {
      region: { supportsConditions: false },
      stage: { supportsConditions: false },
      unused: { supportsConditions: true },
      ignored_bare: { supportsConditions: true },
    }

    const dash = await engine.dashboard(viewer, 'mixed_caps')
    expect(dash.filterCapabilities).toEqual(expectedDashboardCaps)

    const stream = await engine.streamDashboard(viewer, 'mixed_caps')
    expect(stream.meta.filterCapabilities).toEqual(expectedDashboardCaps)

    const draft = await engine.dashboardDraft(owner, 'mixed_caps')
    expect(draft.filterCapabilities).toEqual(expectedDashboardCaps)

    const exploreMetricWidget = await engine.explore(viewer, 'mixed_caps', { widgetId: 'metric_w' })
    expect(exploreMetricWidget.filterCapabilities).toEqual({
      region: { supportsConditions: true },
      stage: { supportsConditions: true },
      unused: { supportsConditions: true },
      ignored_bare: { supportsConditions: true },
    })

    const exploreBareWidget = await engine.explore(viewer, 'mixed_caps', { widgetId: 'bare_sql' })
    expect(exploreBareWidget.filterCapabilities).toEqual(expectedDashboardCaps)

    const standalone = await engine.exploreMetric(viewer, 'revenue', {})
    expect(standalone.filterCapabilities.region).toEqual({ supportsConditions: true })
  })
})
