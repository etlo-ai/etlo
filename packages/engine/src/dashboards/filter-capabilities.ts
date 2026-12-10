import { isFilterIgnored } from '../shared/ignores-filters.ts'
import {
  isMetricWidget,
  type DashboardDef,
  type DashboardFilter,
  type FilterCapabilities,
  type WidgetDef,
} from '../shared/types.ts'
import { scanFilterPlaceholders } from './filters.ts'
import { isWidget } from './layout.ts'

function markBarePlaceholders(widget: WidgetDef, capabilities: FilterCapabilities): void {
  if (isMetricWidget(widget)) return
  const sql = [widget.rows ?? '', widget.sql ?? ''].join('\n')
  for (const placeholder of scanFilterPlaceholders(sql)) {
    if (placeholder.column !== null || isFilterIgnored(widget.ignoresFilters, placeholder.id)) continue
    const cap = capabilities[placeholder.id]
    if (cap) cap.supportsConditions = false
  }
}

function markBareOptionPlaceholders(filter: DashboardFilter, capabilities: FilterCapabilities): void {
  if (filter.type !== 'select' || typeof filter.options !== 'string') return
  for (const placeholder of scanFilterPlaceholders(filter.options)) {
    if (placeholder.column !== null) continue
    const cap = capabilities[placeholder.id]
    if (cap) cap.supportsConditions = false
  }
}

export function computeFilterCapabilities(
  filters: DashboardDef['filters'],
  widgets: readonly WidgetDef[],
): FilterCapabilities {
  const capabilities: FilterCapabilities = {}
  for (const filter of filters ?? []) {
    capabilities[filter.id] = { supportsConditions: true }
  }
  for (const widget of widgets) {
    markBarePlaceholders(widget, capabilities)
  }
  for (const filter of filters ?? []) {
    markBareOptionPlaceholders(filter, capabilities)
  }
  return capabilities
}

export function dashboardFilterCapabilities(dashboard: DashboardDef): FilterCapabilities {
  return computeFilterCapabilities(dashboard.filters, dashboard.blocks.filter(isWidget))
}
