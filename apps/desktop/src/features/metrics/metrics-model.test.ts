import { parseDay } from '@etlo/calendar'
import { expect, test } from 'bun:test'
import { buildMetricMap, connectedMapNodes, mapEdgePath } from '~/features/metrics/metric-map-layout'
import {
  ALL_CATEGORIES,
  categoryColor,
  coarserDefaultGrain,
  editMetricPrompt,
  extractNumericSeries,
  filterMetrics,
  fixUnreadableMetricPrompt,
  formatReaderLabel,
  groupCardsByCategory,
  metricCategories,
  metricDefinitionSql,
  metricSparklinePoints,
  needsCoarserSeries,
  orderedCategoryNames,
  sortMetricsByCategory,
  sortMetricsForTable,
  sparkGrainForPeriod,
  targetProgress,
  UNCATEGORIZED,
  withoutOpenBucket,
  type MetricPulseData,
} from '~/features/metrics/metrics-model'
import type { MetricDef, Reader } from '~/lib/engine'

const METRICS: MetricDef[] = [
  {
    id: 'won_revenue',
    label: 'Won revenue',
    model: 'deals',
    sql: 'coalesce(sum(amount), 0)',
    rows: 'is_won',
    description: 'Closed-won revenue.',
    synonyms: ['bookings', 'closed won'],
    category: 'Revenue',
    target: 100_000,
    format: 'currency',
  },
  {
    id: 'churn_rate',
    label: 'Churn rate',
    model: 'subscriptions',
    sql: 'count(*) filter (where is_churned) / count(*)',
    category: 'Retention',
    lowerIsBetter: true,
    target: 0.05,
    format: 'percent',
  },
  {
    id: 'open_pipeline',
    label: 'Open pipeline',
    model: 'deals',
    sql: 'sum(amount)',
    rows: 'not is_closed',
  },
  {
    id: 'revenue_per_deal',
    label: 'Revenue per deal',
    metrics: { won: 'won_revenue', deals: 'open_pipeline' },
    sql: 'won / nullif(deals, 0)',
    category: 'Revenue',
  },
]

const TODAY = parseDay('2026-12-05') ?? ('2026-12-05' as never)

test('categories, colors, and filtering by search and category', () => {
  const names = orderedCategoryNames(METRICS)
  expect(names).toEqual(['Retention', 'Revenue', 'Uncategorized'])
  expect(categoryColor(names, 'Retention')).toBe('var(--chart-1)')
  expect(categoryColor(names, 'Revenue')).toBe('var(--chart-2)')
  expect(categoryColor(names, undefined)).toBe('var(--muted-foreground)')

  const options = metricCategories(METRICS)
  expect(options).toEqual([
    { value: ALL_CATEGORIES, label: 'All categories', count: 4 },
    { value: 'Retention', label: 'Retention', count: 1 },
    { value: 'Revenue', label: 'Revenue', count: 2 },
    { value: UNCATEGORIZED, label: 'Uncategorized', count: 1 },
  ])

  expect(filterMetrics(METRICS, 'bookings', ALL_CATEGORIES).map((m) => m.id)).toEqual(['won_revenue'])
  expect(filterMetrics(METRICS, '', 'Revenue').map((m) => m.id)).toEqual(['won_revenue', 'revenue_per_deal'])
  expect(filterMetrics(METRICS, '', UNCATEGORIZED).map((m) => m.id)).toEqual(['open_pipeline'])
})

test('sorting by category and table sort columns', () => {
  const names = orderedCategoryNames(METRICS)
  expect(sortMetricsByCategory(METRICS, names).map((m) => m.id)).toEqual([
    'churn_rate',
    'revenue_per_deal',
    'won_revenue',
    'open_pipeline',
  ])

  const readers: Record<string, Reader[]> = {
    won_revenue: [
      { kind: 'dashboard', id: 'sales' },
      { kind: 'metric', id: 'revenue_per_deal' },
    ],
    revenue_per_deal: [{ kind: 'dashboard', id: 'sales' }],
  }
  expect(
    sortMetricsForTable(METRICS, readers, { column: 'usage', direction: 'desc' }).map((m) => m.id),
  ).toEqual(['won_revenue', 'revenue_per_deal', 'churn_rate', 'open_pipeline'])
  expect(
    sortMetricsForTable(METRICS, readers, { column: 'name', direction: 'asc' }).map((m) => m.id),
  ).toEqual(['churn_rate', 'open_pipeline', 'revenue_per_deal', 'won_revenue'])
  expect(
    sortMetricsForTable(METRICS, readers, { column: 'category', direction: 'asc' }).map((m) => m.id),
  ).toEqual(['churn_rate', 'revenue_per_deal', 'won_revenue', 'open_pipeline'])
})

test('groupCardsByCategory keeps small grids flat and groups larger multi-category catalogs', () => {
  const names = orderedCategoryNames(METRICS)
  expect(groupCardsByCategory(METRICS, names, ALL_CATEGORIES)).toHaveLength(1)

  const large: MetricDef[] = Array.from({ length: 9 }, (_, i) => ({
    id: `m_${i}`,
    label: `Metric ${i}`,
    model: 'deals',
    sql: 'count(*)',
    category: i % 2 === 0 ? 'Revenue' : 'Retention',
  }))
  const largeNames = orderedCategoryNames(large)
  expect(groupCardsByCategory(large, largeNames, ALL_CATEGORIES).map((g) => g.label)).toEqual([
    'Retention',
    'Revenue',
  ])
  expect(groupCardsByCategory(large, largeNames, 'Revenue')).toHaveLength(1)
})

test('sparkGrainForPeriod, coarser grain fallback, and null-safe series extraction', () => {
  expect(sparkGrainForPeriod('last_30_days', TODAY)).toBe('day')
  expect(sparkGrainForPeriod('2026-11-01..2026-11-20', TODAY)).toBe('day')
  expect(sparkGrainForPeriod('last_90_days', TODAY)).toBe('week')
  expect(sparkGrainForPeriod('2026-01-01..2026-03-31', TODAY)).toBe('week')
  expect(sparkGrainForPeriod('last_365_days', TODAY)).toBe('month')
  expect(sparkGrainForPeriod('all_time', TODAY)).toBe('month')

  expect(coarserDefaultGrain('week', 'month')).toBe('month')
  expect(coarserDefaultGrain('month', 'week')).toBeNull()

  const sparseRows = [
    { period: '2026-09-07', value: null },
    { period: '2026-09-14', value: null },
    { period: '2026-09-28', value: 1761 },
    { period: '2026-10-05', value: null },
    { period: '2026-10-26', value: 1920 },
  ]
  expect(extractNumericSeries(sparseRows, 'week', TODAY)).toEqual({
    values: [1761, 1920],
    periods: ['2026-09-28', '2026-10-26'],
  })
  expect(needsCoarserSeries(sparseRows, 'week', TODAY, 'month')).toBe(true)
  expect(needsCoarserSeries(sparseRows, 'month', TODAY, 'month')).toBe(false)
})

test('metricSparklinePoints avoids exaggerating tiny relative variations', () => {
  const points = metricSparklinePoints([112, 112, 113, 112], 100, 36, 3)
  const ys = points.map((point) => point.y)
  const verticalSpread = Math.max(...ys) - Math.min(...ys)
  expect(verticalSpread).toBeLessThan(4)
})

test('withoutOpenBucket drops only a trailing open bucket for the project day', () => {
  const rows = [
    { period: '2026-10-01', value: 10 },
    { period: '2026-11-01', value: 20 },
    { period: '2026-12-01', value: 4 },
  ]
  expect(withoutOpenBucket(rows, 'month', TODAY)).toEqual([
    { period: '2026-10-01', value: 10 },
    { period: '2026-11-01', value: 20 },
  ])
  expect(withoutOpenBucket(rows.slice(0, 2), 'month', TODAY)).toEqual([
    { period: '2026-10-01', value: 10 },
    { period: '2026-11-01', value: 20 },
  ])
})

test('targetProgress compares lastMonth for timed metrics and current value for timeless metrics', () => {
  const rev = METRICS[0]
  const churn = METRICS[1]
  const timedPulse: MetricPulseData = {
    value: 300_000,
    previous: 250_000,
    completeBucketSeries: [],
    seriesPeriods: [],
    seriesGrain: 'week',
    lastMonth: 110_000,
    sql: null,
  }
  expect(rev && targetProgress(rev, timedPulse, true)).toEqual({ share: 1.1, hit: true })
  expect(rev && targetProgress(rev, { ...timedPulse, value: 80_000, lastMonth: null }, false)).toEqual({
    share: 0.8,
    hit: false,
  })
  const churnProgress = churn ? targetProgress(churn, { ...timedPulse, lastMonth: 0.04 }, true) : null
  expect(churnProgress?.hit).toBe(true)
  expect(churnProgress?.share).toBeCloseTo(0.8, 10)
})

test('metricDefinitionSql, reader labels, and agent prompts format clearly', () => {
  const rev = METRICS[0]
  const derived = METRICS[3]
  expect(rev && metricDefinitionSql(rev, { kind: 'column', column: 'closed_at' })).toBe(
    'SELECT\n  coalesce(sum(amount), 0) AS value\nFROM models.deals\nWHERE is_won\n-- dated by closed_at',
  )
  expect(derived && metricDefinitionSql(derived, { kind: 'derived' })).toBe(
    'won / nullif(deals, 0)\n\nwhere\n  won = won_revenue\n  deals = open_pipeline',
  )
  expect(
    formatReaderLabel(
      { kind: 'dashboard', id: 'sales' },
      [{ id: 'sales', title: 'Sales pipeline' }],
      METRICS,
    ),
  ).toEqual({ kindLabel: 'Dashboard', title: 'Sales pipeline', id: 'sales' })
  expect(rev && editMetricPrompt(rev)).toContain('won_revenue')
  expect(fixUnreadableMetricPrompt({ id: 'bad', problem: 'invalid JSON' })).toContain('metrics/bad.json')
})

test('buildMetricMap collapses empty columns, routes skip-column edges around intermediate nodes, and traces lineage', () => {
  const readers: Record<string, Reader[]> = {
    won_revenue: [{ kind: 'dashboard', id: 'sales' }],
    churn_rate: [{ kind: 'dashboard', id: 'sales' }],
  }
  const withoutDerived = buildMetricMap(METRICS.slice(0, 2), readers, [
    { id: 'sales', title: 'Sales pipeline' },
  ])
  expect(withoutDerived.columns.map((column) => column.kind)).toEqual(['models', 'metrics', 'dashboards'])

  const withDerived = buildMetricMap(METRICS, readers, [{ id: 'sales', title: 'Sales pipeline' }])
  expect(withDerived.columns.map((column) => column.kind)).toEqual([
    'models',
    'metrics',
    'derived',
    'dashboards',
  ])
  const lit = connectedMapNodes(withDerived.edges, 'metric:won_revenue')
  expect(lit.has('model:deals')).toBe(true)
  expect(lit.has('metric:revenue_per_deal')).toBe(true)
  expect(lit.has('dash:sales')).toBe(true)
  expect(lit.has('model:subscriptions')).toBe(false)

  const churnNode = withDerived.placed.find((entry) => entry.node.id === 'metric:churn_rate')
  const dashNode = withDerived.placed.find((entry) => entry.node.id === 'dash:sales')
  expect(churnNode && dashNode).toBeDefined()
  if (churnNode && dashNode) {
    const path = mapEdgePath(churnNode, dashNode, withDerived.columnBands)
    const derivedBand = withDerived.columnBands[2]
    expect(derivedBand).toBeDefined()
    expect(path).not.toContain(`C ${(churnNode.x + 236 + dashNode.x) / 2}`)
  }
})
