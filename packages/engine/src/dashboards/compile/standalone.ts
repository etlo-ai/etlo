import { ident } from '../../db/sql.ts'
import {
  resolveLeafLeg,
  resolveMetricDag,
  sharedDimensionsOf,
  type MetricResolutionContext,
  type ResolvedLeafLeg,
} from '../../metrics/index.ts'
import { isDerivedMetric, type MetricDef, type SingleModelMetricDef } from '../../shared/metrics.ts'
import type { ModelFile } from '../../shared/model-checks.ts'
import type { DashboardDef, DashboardFilter, WidgetDef } from '../../shared/types.ts'
import { dimensionLabelMap } from './metric-bindings.ts'

export function resolveLeavesMapSafe(
  leaves: readonly SingleModelMetricDef[],
  modelsByName: ReadonlyMap<string, ModelFile>,
): { ok: true; map: Map<string, ResolvedLeafLeg> } | { ok: false; error: string } {
  const map = new Map<string, ResolvedLeafLeg>()
  for (const leaf of leaves) {
    const modelFile = modelsByName.get(leaf.model)
    if (!modelFile) {
      return {
        ok: false,
        error: `Metric "${leaf.id}" references missing model "${leaf.model}".`,
      }
    }
    map.set(leaf.id, resolveLeafLeg(leaf, modelFile))
  }
  return { ok: true, map }
}

export function leafDimensionColumns(leaf: ResolvedLeafLeg | null): Map<string, string> {
  const map = new Map<string, string>()
  if (!leaf) return map
  for (const dim of leaf.dimensions.values()) {
    if (dim.column.toLowerCase() !== dim.key.toLowerCase()) {
      map.set(dim.key.toLowerCase(), dim.column)
    }
  }
  return map
}

export function singleModelNarrowableColumns(
  leaf: ResolvedLeafLeg,
  modelColumns: readonly string[] | undefined,
): string[] {
  const columns = [...(modelColumns ?? [])]
  const seenLower = new Set(columns.map((col) => col.toLowerCase()))
  for (const dim of leaf.dimensions.values()) {
    if (!seenLower.has(dim.key.toLowerCase())) {
      columns.push(dim.key)
      seenLower.add(dim.key.toLowerCase())
    }
  }
  return columns
}

function standaloneDimensionFilter(
  dimKey: string,
  label: string,
  leaves: readonly ResolvedLeafLeg[],
): DashboardFilter {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const leaf of leaves) {
    const dim = leaf.dimensions.get(dimKey)
    if (!dim) continue
    const key = `${leaf.metric.model.toLowerCase()}::${dim.column.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    const col = ident(dim.column)
    parts.push(
      `SELECT DISTINCT ${col} AS value FROM models.${ident(leaf.metric.model)} WHERE ${col} IS NOT NULL`,
    )
  }
  const options =
    parts.length === 1
      ? `${parts[0]} ORDER BY 1 LIMIT 500`
      : parts.length > 1
        ? `SELECT DISTINCT value FROM (${parts.join(' UNION ALL ')}) AS _dim ORDER BY 1 LIMIT 500`
        : undefined
  return {
    id: dimKey,
    label,
    type: 'select',
    multiple: true,
    ...(options !== undefined ? { options } : {}),
  }
}

function buildStandaloneFilters(
  metric: MetricDef,
  hasTime: boolean,
  allowedDimensions: readonly string[],
  leaves: readonly ResolvedLeafLeg[],
): DashboardFilter[] {
  const labels = dimensionLabelMap(leaves)
  const filters: DashboardFilter[] = []
  if (hasTime) {
    filters.push(
      { id: 'period', label: 'Period', type: 'date_range', default: metric.defaultPeriod ?? 'all_time' },
      {
        id: 'grain',
        label: 'Grain',
        type: 'grain',
        default: metric.defaultGrain ?? 'auto',
        follows: 'period',
      },
    )
  }
  for (const dimKey of allowedDimensions) {
    filters.push(standaloneDimensionFilter(dimKey, labels.get(dimKey) ?? dimKey, leaves))
  }
  return filters
}

function buildStandaloneWidget(metric: MetricDef, hasTime: boolean, firstDim: string | undefined): WidgetDef {
  return {
    id: metric.id,
    title: metric.label,
    ...(metric.description !== undefined ? { description: metric.description } : {}),
    type: hasTime ? 'line' : firstDim !== undefined ? 'bar' : 'kpi',
    metric: metric.id,
    ...(!hasTime && firstDim !== undefined ? { breakdown: firstDim } : {}),
  }
}

export function buildStandaloneMetricDashboard(
  metric: MetricDef,
  ctx: MetricResolutionContext,
): { dashboard: DashboardDef; widget: WidgetDef; leafTables: string[] } {
  const dag = resolveMetricDag(metric.id, ctx.metricsById, ctx.unreadableById)
  if (!dag.ok) throw new Error(dag.problem)
  const leavesResult = resolveLeavesMapSafe(dag.leaves, ctx.modelsByName)
  if (!leavesResult.ok) throw new Error(leavesResult.error)
  const leaves = [...leavesResult.map.values()]
  const leafTables = [...new Set(leaves.map((leaf) => `models.${leaf.metric.model}`))].sort()
  const hasTime = leaves.length > 0 && leaves.every((leaf) => leaf.timeColumn !== null)
  const allowedDimensions = isDerivedMetric(metric)
    ? sharedDimensionsOf(leaves)
    : [...(leavesResult.map.get(metric.id)?.dimensions.keys() ?? [])]
  const filters = buildStandaloneFilters(metric, hasTime, allowedDimensions, leaves)
  const widget = buildStandaloneWidget(metric, hasTime, allowedDimensions[0])
  const dashboard: DashboardDef = {
    id: `__metric_${metric.id}`,
    title: metric.label,
    ...(metric.description !== undefined ? { description: metric.description } : {}),
    filters,
    blocks: [widget],
  }
  return { dashboard, widget, leafTables }
}
