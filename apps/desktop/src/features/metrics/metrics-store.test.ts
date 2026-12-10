import { expect, test } from 'bun:test'
import { ALL_CATEGORIES, DEFAULT_METRICS_PERIOD } from '~/features/metrics/metrics-model'
import { createMetricDeleteDialogStore, createMetricsViewStore } from '~/features/metrics/metrics-store'

test('metrics view store updates lens, period, sort, filters, detail navigation history, and map hover', () => {
  const store = createMetricsViewStore()
  expect(store.getSnapshot()).toEqual({
    lens: 'cards',
    period: DEFAULT_METRICS_PERIOD,
    search: '',
    category: ALL_CATEGORIES,
    tableSort: { column: 'usage', direction: 'desc' },
    activeMetricId: null,
    metricHistory: [],
    mapHoveredId: null,
  })

  store.hoverMapNode('metric:won_revenue')
  store.setLens('table')
  expect(store.getSnapshot().lens).toBe('table')
  expect(store.getSnapshot().mapHoveredId).toBeNull()

  store.toggleTableSort('usage')
  expect(store.getSnapshot().tableSort).toEqual({ column: 'usage', direction: 'asc' })
  store.toggleTableSort('name')
  expect(store.getSnapshot().tableSort).toEqual({ column: 'name', direction: 'asc' })

  store.setPeriod('last_30_days')
  store.setSearch('revenue')
  store.setCategory('Revenue')
  expect(store.getSnapshot()).toMatchObject({
    period: 'last_30_days',
    search: 'revenue',
    category: 'Revenue',
  })

  store.clearFilters()
  expect(store.getSnapshot().search).toBe('')
  expect(store.getSnapshot().category).toBe(ALL_CATEGORIES)
  expect(store.getSnapshot().period).toBe('last_30_days')

  store.openMetric('revenue_per_closed_deal')
  store.navigateMetric('won_revenue')
  expect(store.getSnapshot()).toMatchObject({
    activeMetricId: 'won_revenue',
    metricHistory: ['revenue_per_closed_deal'],
  })
  store.backMetric()
  expect(store.getSnapshot()).toMatchObject({
    activeMetricId: 'revenue_per_closed_deal',
    metricHistory: [],
  })
  store.backMetric()
  expect(store.getSnapshot()).toMatchObject({
    activeMetricId: null,
    metricHistory: [],
  })

  store.openMetric('won_revenue')
  store.closeMetricIf('other_metric')
  expect(store.getSnapshot().activeMetricId).toBe('won_revenue')
  store.closeMetricIf('won_revenue')
  expect(store.getSnapshot().activeMetricId).toBeNull()

  store.reset()
  expect(store.getSnapshot().lens).toBe('cards')
  expect(store.getSnapshot().period).toBe(DEFAULT_METRICS_PERIOD)
})

test('delete dialog store opens and closes a target', () => {
  const dialog = createMetricDeleteDialogStore()
  expect(dialog.getSnapshot()).toBeNull()
  dialog.open({ id: 'won_revenue', label: 'Won revenue', unreadable: false })
  expect(dialog.getSnapshot()).toEqual({ id: 'won_revenue', label: 'Won revenue', unreadable: false })
  dialog.close()
  expect(dialog.getSnapshot()).toBeNull()
})
