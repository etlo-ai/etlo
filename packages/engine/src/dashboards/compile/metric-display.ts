import { hashKey } from '../../db/revisions.ts'
import {
  isDerivedMetric,
  leafModelsOfMetric,
  type MetricDef,
  type SingleModelMetricDef,
  type WidgetMetricInfo,
} from '../../shared/metrics.ts'
import type { ModelFile } from '../../shared/model-checks.ts'
import type { BreakdownDef, ColumnConfig, ReferenceLine, ValueFormat, WidgetDef } from '../../shared/types.ts'

export interface WidgetResolvedDisplay {
  title: string
  x?: string
  y?: string | string[]
  series?: string
  breakdowns?: BreakdownDef[]
  format?: ValueFormat
  decimals?: number
  compact?: boolean
  unit?: string
  lowerIsBetter?: boolean
  goal?: number
  referenceLines?: ReferenceLine[]
  columns?: Record<string, ColumnConfig>
}

export function buildWidgetMetricInfo(
  metric: MetricDef,
  metricsById: ReadonlyMap<string, MetricDef>,
): WidgetMetricInfo {
  const models = [...leafModelsOfMetric(metric, metricsById)].sort()
  if (isDerivedMetric(metric)) {
    return {
      id: metric.id,
      label: metric.label,
      description: metric.description ?? null,
      kind: 'derived',
      model: null,
      models,
      sql: metric.sql,
      rows: null,
      legs: Object.entries(metric.metrics).map(([alias, metricId]) => ({ alias, metricId })),
      target: metric.target ?? null,
    }
  }
  return {
    id: metric.id,
    label: metric.label,
    description: metric.description ?? null,
    kind: 'single',
    model: metric.model,
    models,
    sql: metric.sql,
    rows: metric.rows ?? null,
    legs: [],
    target: metric.target ?? null,
  }
}

function assignIfDefined<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): void {
  if (value !== undefined) target[key] = value
}

function resolveSingleTarget(
  widget: WidgetDef,
  metric: MetricDef,
): {
  goal?: number
  referenceLines?: ReferenceLine[]
} {
  const isChart = widget.type === 'bar' || widget.type === 'line' || widget.type === 'area'
  let goal = widget.goal
  if (widget.type === 'kpi' && goal === undefined && metric.target !== undefined && metric.target > 0) {
    goal = metric.target
  }
  const referenceLines =
    isChart && widget.referenceLines === undefined && metric.target !== undefined
      ? [{ value: metric.target, label: 'Target' }]
      : widget.referenceLines
  const out: { goal?: number; referenceLines?: ReferenceLine[] } = {}
  assignIfDefined(out, 'goal', goal)
  assignIfDefined(out, 'referenceLines', referenceLines)
  return out
}

function defaultSeriesColumn(
  widget: WidgetDef,
  categorical: boolean,
  breakdowns: BreakdownDef[] | undefined,
): string | undefined {
  if (widget.series !== undefined) return widget.series
  if (categorical || widget.type === 'pie') return undefined
  if (breakdowns === undefined && widget.breakdown === undefined) return undefined
  return 'series'
}

function resolveSingleAxes(
  widget: WidgetDef,
  hasGrain: boolean,
  categorical: boolean,
  breakdowns: BreakdownDef[] | undefined,
): Pick<WidgetResolvedDisplay, 'x' | 'y' | 'series' | 'breakdowns'> {
  const out: Pick<WidgetResolvedDisplay, 'x' | 'y' | 'series' | 'breakdowns'> = {}
  if (widget.type === 'kpi') {
    assignIfDefined(out, 'x', widget.x)
    assignIfDefined(out, 'y', widget.y)
    return out
  }
  const defaultX = hasGrain ? 'period' : categorical ? widget.breakdown : undefined
  assignIfDefined(out, 'x', widget.x ?? defaultX)
  assignIfDefined(out, 'y', widget.y ?? 'value')
  assignIfDefined(out, 'series', defaultSeriesColumn(widget, categorical, breakdowns))
  if (breakdowns !== undefined && !categorical && widget.type !== 'pie') out.breakdowns = breakdowns
  return out
}

function resolveSingleNumberStyle(
  widget: WidgetDef,
  metric: MetricDef,
): Pick<WidgetResolvedDisplay, 'format' | 'decimals' | 'compact' | 'unit' | 'lowerIsBetter'> {
  const format = widget.format ?? metric.format
  const isCounted = format === 'currency' || format === 'percent'
  const out: Pick<WidgetResolvedDisplay, 'format' | 'decimals' | 'compact' | 'unit' | 'lowerIsBetter'> = {}
  assignIfDefined(out, 'format', format)
  assignIfDefined(out, 'decimals', widget.decimals ?? metric.decimals)
  assignIfDefined(out, 'compact', widget.compact ?? metric.compact)
  assignIfDefined(out, 'unit', widget.unit ?? (isCounted ? undefined : metric.unit))
  assignIfDefined(out, 'lowerIsBetter', widget.lowerIsBetter ?? metric.lowerIsBetter)
  return out
}

export function singleMetricDisplay(
  widget: WidgetDef,
  metric: MetricDef,
  hasGrain: boolean,
  breakdowns: BreakdownDef[] | undefined,
): WidgetResolvedDisplay {
  const categorical = !hasGrain && widget.breakdown !== undefined
  const title = widget.title.trim() !== '' ? widget.title : metric.label
  return {
    title,
    ...resolveSingleAxes(widget, hasGrain, categorical, breakdowns),
    ...resolveSingleNumberStyle(widget, metric),
    ...resolveSingleTarget(widget, metric),
    columns: { value: { label: metric.label }, ...widget.columns },
  }
}

function sharedMetricFormat(metrics: readonly MetricDef[]): ValueFormat | undefined {
  const first = metrics[0]?.format
  if (first === undefined) return undefined
  return metrics.every((metric) => metric.format === first) ? first : undefined
}

function metricColumnConfig(metric: MetricDef, override: ColumnConfig | undefined): ColumnConfig {
  const counted = metric.format === 'currency' || metric.format === 'percent'
  const col: ColumnConfig = { label: metric.label }
  assignIfDefined(col, 'format', metric.format)
  assignIfDefined(col, 'decimals', metric.decimals)
  assignIfDefined(col, 'compact', metric.compact)
  if (!counted) assignIfDefined(col, 'unit', metric.unit)
  return { ...col, ...override }
}

function buildMultiMetricColumns(
  widget: WidgetDef,
  metrics: readonly MetricDef[],
): Record<string, ColumnConfig> {
  const columns: Record<string, ColumnConfig> = {}
  for (const metric of metrics) {
    columns[metric.id] = metricColumnConfig(metric, widget.columns?.[metric.id])
  }
  for (const [col, config] of Object.entries(widget.columns ?? {})) {
    if (!Object.hasOwn(columns, col)) columns[col] = config
  }
  return columns
}

export function multiMetricDisplay(
  widget: WidgetDef,
  metrics: readonly MetricDef[],
  hasGrain: boolean,
  breakdowns: BreakdownDef[] | undefined,
): WidgetResolvedDisplay {
  const categorical = !hasGrain && widget.breakdown !== undefined
  const defaultX = hasGrain ? 'period' : categorical ? widget.breakdown : undefined
  const title = widget.title.trim() !== '' ? widget.title : metrics.map((metric) => metric.label).join(' vs ')
  const display: WidgetResolvedDisplay = {
    title,
    y: widget.y ?? metrics.map((metric) => metric.id),
    columns: buildMultiMetricColumns(widget, metrics),
  }
  assignIfDefined(display, 'x', widget.x ?? defaultX)
  if (!categorical) assignIfDefined(display, 'breakdowns', breakdowns)
  assignIfDefined(display, 'format', widget.format ?? sharedMetricFormat(metrics))
  assignIfDefined(display, 'decimals', widget.decimals)
  assignIfDefined(display, 'compact', widget.compact)
  assignIfDefined(display, 'unit', widget.unit)
  assignIfDefined(display, 'lowerIsBetter', widget.lowerIsBetter)
  assignIfDefined(display, 'referenceLines', widget.referenceLines)
  return display
}

export function metricSnapshotsOf(
  ordered: readonly MetricDef[],
  leaves: readonly SingleModelMetricDef[],
  modelsByName: ReadonlyMap<string, ModelFile>,
): { metricSnapshots: Map<string, string>; modelMetadataSnapshots: Map<string, string> } {
  const metricSnapshots = new Map<string, string>()
  for (const metric of ordered) metricSnapshots.set(metric.id, hashKey(metric))
  const modelMetadataSnapshots = new Map<string, string>()
  for (const leaf of leaves) {
    const model = modelsByName.get(leaf.model)
    if (!model) continue
    const meta =
      model.sidecar.kind === 'valid'
        ? { timeColumn: model.sidecar.timeColumn ?? null, dimensions: model.sidecar.dimensions ?? null }
        : null
    modelMetadataSnapshots.set(leaf.model, hashKey(meta))
  }
  return { metricSnapshots, modelMetadataSnapshots }
}
