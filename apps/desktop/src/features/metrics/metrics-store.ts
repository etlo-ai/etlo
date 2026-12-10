import {
  ALL_CATEGORIES,
  DEFAULT_METRICS_PERIOD,
  type MetricTableSort,
  type SortDirection,
  type TableSortColumn,
} from '~/features/metrics/metrics-model'
import { createStore } from '~/lib/store'

export type MetricsLens = 'cards' | 'table' | 'map'

export interface DeleteMetricTarget {
  id: string
  label: string
  unreadable: boolean
}

interface MetricsViewState {
  lens: MetricsLens
  period: string
  search: string
  category: string
  tableSort: MetricTableSort
  activeMetricId: string | null
  metricHistory: string[]
  mapHoveredId: string | null
}

const DEFAULT_TABLE_SORT: MetricTableSort = { column: 'usage', direction: 'desc' }

const INITIAL_VIEW_STATE: MetricsViewState = {
  lens: 'cards',
  period: DEFAULT_METRICS_PERIOD,
  search: '',
  category: ALL_CATEGORIES,
  tableSort: DEFAULT_TABLE_SORT,
  activeMetricId: null,
  metricHistory: [],
  mapHoveredId: null,
}

function nextSort(current: MetricTableSort, column: TableSortColumn): MetricTableSort {
  if (current.column === column) {
    const direction: SortDirection = current.direction === 'asc' ? 'desc' : 'asc'
    return { column, direction }
  }
  return { column, direction: column === 'usage' ? 'desc' : 'asc' }
}

export function createMetricsViewStore() {
  return createStore(INITIAL_VIEW_STATE, (read, publish) => ({
    setLens: (lens: MetricsLens) => publish({ ...read(), lens, mapHoveredId: null }),
    setPeriod: (period: string) => publish({ ...read(), period }),
    setSearch: (search: string) => publish({ ...read(), search }),
    setCategory: (category: string) => publish({ ...read(), category }),
    toggleTableSort: (column: TableSortColumn) => {
      const current = read()
      publish({ ...current, tableSort: nextSort(current.tableSort, column) })
    },
    clearFilters: () => publish({ ...read(), search: '', category: ALL_CATEGORIES }),
    openMetric: (metricId: string) =>
      publish({ ...read(), activeMetricId: metricId, metricHistory: [], mapHoveredId: null }),
    navigateMetric: (metricId: string) => {
      const current = read()
      if (current.activeMetricId === metricId) return
      const history =
        current.activeMetricId !== null ? [...current.metricHistory, current.activeMetricId] : []
      publish({ ...current, activeMetricId: metricId, metricHistory: history, mapHoveredId: null })
    },
    backMetric: () => {
      const current = read()
      const previous = current.metricHistory.at(-1)
      if (previous === undefined) {
        publish({ ...current, activeMetricId: null, metricHistory: [] })
        return
      }
      publish({ ...current, activeMetricId: previous, metricHistory: current.metricHistory.slice(0, -1) })
    },
    closeMetric: () => publish({ ...read(), activeMetricId: null, metricHistory: [] }),
    closeMetricIf: (metricId: string) => {
      const current = read()
      if (current.activeMetricId === metricId) {
        publish({ ...current, activeMetricId: null, metricHistory: [] })
      }
    },
    hoverMapNode: (mapHoveredId: string | null) => publish({ ...read(), mapHoveredId }),
    reset: () => publish(INITIAL_VIEW_STATE),
  }))
}

export const metricsViewStore = createMetricsViewStore()

export function createMetricDeleteDialogStore() {
  return createStore<
    DeleteMetricTarget | null,
    {
      open: (target: DeleteMetricTarget) => void
      close: () => void
    }
  >(null, (_read, publish) => ({
    open: (target) => publish(target),
    close: () => publish(null),
  }))
}
