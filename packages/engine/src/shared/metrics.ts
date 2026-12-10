import type { ComparisonKind, Grain } from '@etlo/calendar'
import type { NumberStyle, ValueFormat } from './types.ts'

export const METRIC_TIME_MODES = ['period', 'latest'] as const
type MetricTimeMode = (typeof METRIC_TIME_MODES)[number]

export const MAX_DERIVED_METRIC_DEPTH = 4
export const MAX_DERIVED_METRIC_LEGS = 20

interface MetricBase extends NumberStyle {
  id: string
  label: string
  sql: string
  description?: string
  synonyms?: string[]
  category?: string
  defaultGrain?: Grain
  defaultPeriod?: string
  target?: number
  format?: ValueFormat
  lowerIsBetter?: boolean
}

export interface SingleModelMetricDef extends MetricBase {
  model: string
  rows?: string
  timeColumn?: string
  dimensions?: string[]
  timeMode?: MetricTimeMode
}

export interface DerivedMetricDef extends MetricBase {
  metrics: Record<string, string>
}

export type MetricDef = SingleModelMetricDef | DerivedMetricDef

export function isDerivedMetric(metric: MetricDef): metric is DerivedMetricDef {
  return 'metrics' in metric
}

export function leafModelsOfMetric(
  metric: MetricDef,
  metricsById: ReadonlyMap<string, MetricDef>,
): Set<string> {
  if (!isDerivedMetric(metric)) return new Set([metric.model])
  const visited = new Set<string>()
  const models = new Set<string>()
  const queue = [metric.id]
  while (queue.length > 0) {
    const currentId = queue.shift()
    if (currentId === undefined || visited.has(currentId)) continue
    visited.add(currentId)
    const current = metricsById.get(currentId)
    if (!current) continue
    if (!isDerivedMetric(current)) {
      models.add(current.model)
      continue
    }
    for (const legId of Object.values(current.metrics)) queue.push(legId)
  }
  return models
}

export interface UnreadableMetric {
  id: string
  problem: string
}

export interface MetricFiles {
  metrics: MetricDef[]
  unreadable: UnreadableMetric[]
}

export type MetricFilterScalar = string | number | boolean
export type MetricFilterValue = MetricFilterScalar | MetricFilterScalar[]

export interface MetricQueryOptions {
  period?: string | null
  grain?: Grain | 'auto' | null
  breakdown?: string
  filters?: Record<string, MetricFilterValue>
  compare?: ComparisonKind
  limit?: number
}

export interface MetricQueryInput extends MetricQueryOptions {
  metric: string
}

export interface WidgetMetricInfo {
  id: string
  label: string
  description: string | null
  kind: 'single' | 'derived'
  model: string | null
  models: string[]
  sql: string
  rows: string | null
  legs: { alias: string; metricId: string }[]
  target: number | null
}

export interface WidgetMetricDetails {
  metrics: WidgetMetricInfo[]
  compiledSql: string
}
