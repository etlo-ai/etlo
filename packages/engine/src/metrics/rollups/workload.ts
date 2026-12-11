import { hashKey } from '../../db/revisions.ts'
import { isFilterIgnored } from '../../shared/ignores-filters.ts'
import type { MetricDef } from '../../shared/metrics.ts'
import { isMetricWidget, widgetMetricIds, type DashboardDef, type WidgetDef } from '../../shared/types.ts'
import { collectMetricSubgraph } from '../dag.ts'

const DIM_FILTER_TYPES = new Set(['select', 'text', 'number'])

export interface ModelWorkload {
  readonly filterWeights: ReadonlyMap<string, number>
  readonly breakdownWeights: ReadonlyMap<string, number>
  readonly signature: string
}

interface MutableWorkload {
  filters: Map<string, number>
  breakdowns: Map<string, number>
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function widgetFilterDims(dashboard: DashboardDef, widget: WidgetDef): string[] {
  const dims: string[] = []
  const filterMap = widget.filterMap ?? {}
  for (const filter of dashboard.filters ?? []) {
    if (!DIM_FILTER_TYPES.has(filter.type)) continue
    if (isFilterIgnored(widget.ignoresFilters, filter.id)) continue
    dims.push(filterMap[filter.id] ?? filter.id)
  }
  return dims
}

function widgetBreakdownDims(widget: WidgetDef): string[] {
  const out = new Set<string>()
  if (typeof widget.breakdown === 'string' && widget.breakdown.trim() !== '') {
    out.add(widget.breakdown.trim())
  }
  for (const entry of widget.breakdowns ?? []) {
    const col = typeof entry === 'string' ? entry : entry.column
    if (col.trim() !== '') out.add(col.trim())
  }
  return [...out]
}

function recordWidgetUsage(
  byModel: Map<string, MutableWorkload>,
  models: readonly string[],
  filterDims: readonly string[],
  breakdownDims: readonly string[],
): void {
  for (const model of models) {
    let entry = byModel.get(model)
    if (!entry) {
      entry = { filters: new Map(), breakdowns: new Map() }
      byModel.set(model, entry)
    }
    for (const dim of filterDims) bump(entry.filters, dim)
    for (const dim of breakdownDims) bump(entry.breakdowns, dim)
  }
}

function freezeWorkload(raw: MutableWorkload): ModelWorkload {
  const filterEntries = [...raw.filters.entries()].sort(([a], [b]) => a.localeCompare(b))
  const breakdownEntries = [...raw.breakdowns.entries()].sort(([a], [b]) => a.localeCompare(b))
  return {
    filterWeights: raw.filters,
    breakdownWeights: raw.breakdowns,
    signature: hashKey([filterEntries, breakdownEntries]),
  }
}

function collectDashboardWorkload(
  dashboard: DashboardDef,
  metricsById: ReadonlyMap<string, MetricDef>,
  byModel: Map<string, MutableWorkload>,
): void {
  for (const block of dashboard.blocks) {
    if (block.type === 'text' || !isMetricWidget(block)) continue
    const ids = widgetMetricIds(block)
    if (ids.length === 0) continue
    const dag = collectMetricSubgraph(ids, metricsById)
    if (!dag.ok || dag.leafModels.length === 0) continue
    recordWidgetUsage(byModel, dag.leafModels, widgetFilterDims(dashboard, block), widgetBreakdownDims(block))
  }
}

export function extractModelWorkloads(
  dashboards: readonly DashboardDef[],
  metrics: readonly MetricDef[],
): Map<string, ModelWorkload> {
  const metricsById = new Map(metrics.map((m) => [m.id, m]))
  const byModel = new Map<string, MutableWorkload>()
  for (const dashboard of dashboards) collectDashboardWorkload(dashboard, metricsById, byModel)

  const frozen = new Map<string, ModelWorkload>()
  for (const [model, raw] of byModel) {
    if (raw.filters.size > 0 || raw.breakdowns.size > 0) frozen.set(model, freezeWorkload(raw))
  }
  return frozen
}
