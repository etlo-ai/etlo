import type { Grain } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import type { WidgetCacheStore } from '../db/meta/index.ts'
import { hashKey, hashKeyKeepingUtcKeys, type Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { maskManySafe, maskTextSafe, type MaskSecrets } from '../shared/masking.ts'
import {
  isDerivedMetric,
  type MetricDef,
  type MetricFilterValue,
  type MetricQueryInput,
} from '../shared/metrics.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import { inlineMaskedParams } from '../shared/query-params.ts'
import { AbortableSingleflight } from '../shared/singleflight.ts'
import type { ColumnKind, Comparison, ValueFormat } from '../shared/types.ts'
import type { ProjectClock } from '../workspace/project-clock.ts'
import type { ModelRuntime } from '../models/model-runtime.ts'
import {
  compileMetricQuery,
  MetricQueryRefused,
  type CompiledMetricQuery,
  type CompiledSqlStatement,
} from './compiler.ts'
import { resolveMetricDag } from './dag.ts'
import type { MetricLifecycle } from './lifecycle.ts'
import { selectCompiled, type RollupSnapshot } from './rollups/index.ts'
import { executeMetricQueryBatch, type MetricBatchEntry } from './query-batch.ts'

const DEFAULT_METRIC_LIMIT = 100
const MAX_METRIC_CACHE_VARIANTS = 20
const QUERY_MASK_FALLBACK = 'Metric query failed (details hidden because workspace secrets could not be read)'
const SQL_MASK_FALLBACK = '-- SQL hidden because workspace secrets could not be read'
const META_MASK_FALLBACK = 'Hidden (workspace secrets could not be read)'

async function maskDisplaySqlSafe(statement: CompiledSqlStatement, mask: MaskSecrets): Promise<string> {
  try {
    return await inlineMaskedParams(statement.sql, statement.params, mask)
  } catch {
    return SQL_MASK_FALLBACK
  }
}

function applyMaskedSummary(
  summary: MetricQueryExecution['metric'],
  take: () => string,
): MetricQueryExecution['metric'] {
  const label = take()
  const category = summary.category !== undefined ? take() : undefined
  const unit = summary.unit !== undefined ? take() : undefined
  return {
    ...summary,
    label,
    ...(category !== undefined ? { category } : {}),
    ...(unit !== undefined ? { unit } : {}),
  }
}

async function maskMetricSummarySafe(
  summary: MetricQueryExecution['metric'],
  mask: MaskSecrets,
): Promise<MetricQueryExecution['metric']> {
  const texts = [summary.label]
  if (summary.category !== undefined) texts.push(summary.category)
  if (summary.unit !== undefined) texts.push(summary.unit)
  const masked = await maskManySafe(texts, mask, META_MASK_FALLBACK)
  let index = 0
  return applyMaskedSummary(summary, () => masked[index++] ?? META_MASK_FALLBACK)
}

async function maskAppliedFiltersSafe(
  filters: Record<string, MetricFilterValue>,
  mask: MaskSecrets,
): Promise<Record<string, MetricFilterValue>> {
  const texts: string[] = []
  for (const value of Object.values(filters)) {
    if (typeof value === 'string') {
      texts.push(value)
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') texts.push(item)
      }
    }
  }
  if (texts.length === 0) return filters
  const masked = await maskManySafe(texts, mask, META_MASK_FALLBACK)
  let index = 0
  const take = () => masked[index++] ?? META_MASK_FALLBACK
  const out: Record<string, MetricFilterValue> = {}
  for (const [key, value] of Object.entries(filters)) {
    if (typeof value === 'string') {
      out[key] = take()
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) => (typeof item === 'string' ? take() : item))
    } else {
      out[key] = value
    }
  }
  return out
}

export interface MetricQueryExecution {
  metric: {
    id: string
    label: string
    model?: string
    metrics?: Record<string, string>
    category?: string
    format?: ValueFormat
    decimals?: number
    compact?: boolean
    unit?: string
    lowerIsBetter?: boolean
  }
  timezone: string
  period: string | null
  grain: Grain | null
  breakdown: string | null
  appliedFilters: Record<string, MetricFilterValue>
  columns: { name: string; type: string; kind: ColumnKind }[]
  rows: Record<string, unknown>[]
  rowCount: number
  truncated: boolean
  comparison: Comparison | null
  comparisonRows?: Record<string, unknown>[]
  target?: number
  sql: string
  cached: boolean
  computedAt: string
  durationMs: number
  tables: string[]
}

export interface CachedMetricPayload {
  columns: { name: string; type: string; kind: ColumnKind }[]
  rows: Record<string, unknown>[]
  rowCount: number
  truncated: boolean
  comparisonRows?: Record<string, unknown>[]
  computedAt: string
  durationMs: number
}

export interface MetricQueryRunnerOptions {
  warehouse: Warehouse
  widgetCache: WidgetCacheStore
  revisions: Revisions
  projectClock: ProjectClock
  models: ModelRuntime
  metrics: MetricLifecycle
  mask: MaskSecrets
  beforeQuery: () => Promise<void>
}

function metricSummary(metric: MetricDef): MetricQueryExecution['metric'] {
  return {
    id: metric.id,
    label: metric.label,
    ...(isDerivedMetric(metric) ? { metrics: metric.metrics } : { model: metric.model }),
    ...(metric.category === undefined ? {} : { category: metric.category }),
    ...(metric.format === undefined ? {} : { format: metric.format }),
    ...(metric.decimals === undefined ? {} : { decimals: metric.decimals }),
    ...(metric.compact === undefined ? {} : { compact: metric.compact }),
    ...(metric.unit === undefined ? {} : { unit: metric.unit }),
    ...(metric.lowerIsBetter === undefined ? {} : { lowerIsBetter: metric.lowerIsBetter }),
  }
}

type InFlightMetricOutcome =
  | { kind: 'ok'; payload: CachedMetricPayload }
  | { kind: 'error'; error: unknown }
  | { kind: 'aborted' }

const ABORTED_METRIC_OUTCOME: InFlightMetricOutcome = { kind: 'aborted' }

export class MetricQueryRunner {
  private readonly warehouse: Warehouse
  private readonly widgetCache: WidgetCacheStore
  private readonly projectClock: ProjectClock
  private readonly models: ModelRuntime
  private readonly metrics: MetricLifecycle
  private readonly mask: MaskSecrets
  private readonly beforeQuery: () => Promise<void>
  private readonly inFlight = new AbortableSingleflight<InFlightMetricOutcome>(ABORTED_METRIC_OUTCOME)

  constructor(options: MetricQueryRunnerOptions) {
    this.warehouse = options.warehouse
    this.widgetCache = options.widgetCache
    this.projectClock = options.projectClock
    this.models = options.models
    this.metrics = options.metrics
    this.mask = options.mask
    this.beforeQuery = options.beforeQuery
  }

  async run(input: MetricQueryInput, signal?: AbortSignal): Promise<MetricQueryExecution> {
    await this.beforeQuery()
    const settled = this.models.settledStateWhenBusy()
    if (settled === null) await this.models.buildModels()
    const { metric, metricsById, modelsByName, revisions, rollups } = await this.resolveMetric(
      input.metric,
      settled?.revisions,
    )
    const { today, timezone, weekStart } = this.projectClock.moment()
    const compiled = compileMetricQuery({
      metric,
      metricsById,
      modelsByName,
      options: input,
      today,
      extra: { weekStart, ...(rollups ? { rollups } : {}) },
    })
    const limit = input.limit ?? DEFAULT_METRIC_LIMIT
    const metricDefs = this.involvedMetricDefs(metric, metricsById)
    const { payload, cached } = await this.resolvePayload(
      metric,
      metricDefs,
      compiled,
      limit,
      timezone,
      weekStart,
      revisions,
      signal,
    )
    return this.formatExecution(metric, compiled, payload, timezone, cached)
  }

  private async formatExecution(
    metric: MetricDef,
    compiled: CompiledMetricQuery,
    payload: CachedMetricPayload,
    timezone: string,
    cached: boolean,
  ): Promise<MetricQueryExecution> {
    const [sql, summary, appliedFilters] = await Promise.all([
      maskDisplaySqlSafe(compiled.primary, this.mask),
      maskMetricSummarySafe(metricSummary(metric), this.mask),
      maskAppliedFiltersSafe(compiled.appliedFilters, this.mask),
    ])
    return {
      metric: summary,
      timezone,
      period: compiled.period,
      grain: compiled.grain,
      breakdown: compiled.breakdown,
      appliedFilters,
      columns: payload.columns,
      rows: payload.rows,
      rowCount: payload.rowCount,
      truncated: payload.truncated,
      comparison: compiled.comparison,
      ...(payload.comparisonRows === undefined ? {} : { comparisonRows: payload.comparisonRows }),
      ...(metric.target === undefined ? {} : { target: metric.target }),
      sql,
      cached,
      computedAt: payload.computedAt,
      durationMs: payload.durationMs,
      tables: compiled.tables,
    }
  }

  async runBatch(inputs: readonly MetricQueryInput[], signal?: AbortSignal): Promise<MetricBatchEntry[]> {
    if (inputs.length === 0) return []
    await this.beforeQuery()
    const settled = this.models.settledStateWhenBusy()
    if (settled === null) await this.models.buildModels()
    const {
      validated,
      modelsByName,
      revisions: freshRevisions,
      rollups,
    } = await this.metrics.resolveWithContext()
    const revisions = settled?.revisions ?? freshRevisions
    const { metrics, unreadable } = validated
    const { today, timezone, weekStart } = this.projectClock.moment()
    return executeMetricQueryBatch(
      {
        warehouse: this.warehouse,
        widgetCache: this.widgetCache,
        defaultLimit: DEFAULT_METRIC_LIMIT,
        maxCacheVariants: MAX_METRIC_CACHE_VARIANTS,
        today,
        timezone,
        weekStart,
        revisions,
        rollups,
        metrics,
        metricsById: new Map(metrics.map((candidate) => [candidate.id, candidate])),
        unreadableById: new Map(unreadable.map((entry) => [entry.id, entry.problem])),
        modelsByName,
        involvedMetricDefs: (metric, byId) => this.involvedMetricDefs(metric, byId),
        cacheKeyOf: (metric, defs, compiled, limit, tz, ws, revs) =>
          this.cacheKeyOf(metric, defs, compiled, limit, tz, ws, revs),
        resolvePayload: (metric, defs, compiled, limit, tz, ws, revs, sig) =>
          this.resolvePayload(metric, defs, compiled, limit, tz, ws, revs, sig),
        formatExecution: (metric, compiled, payload, tz, cached) =>
          this.formatExecution(metric, compiled, payload, tz, cached),
      },
      inputs,
      signal,
    )
  }

  private involvedMetricDefs(metric: MetricDef, metricsById: ReadonlyMap<string, MetricDef>): MetricDef[] {
    if (!isDerivedMetric(metric)) return [metric]
    const dag = resolveMetricDag(metric.id, metricsById)
    if (!dag.ok) return [metric]
    return [...dag.ordered].sort((a, b) => a.id.localeCompare(b.id))
  }

  private cacheKeyOf(
    metric: MetricDef,
    metricDefs: readonly MetricDef[],
    compiled: CompiledMetricQuery,
    limit: number,
    timezone: ReturnType<ProjectClock['moment']>['timezone'],
    weekStart: ReturnType<ProjectClock['moment']>['weekStart'],
    revisions: ReadonlyMap<string, number>,
  ) {
    const tableRevisions = compiled.tables.map((table) => [table, revisions.get(table) ?? 0] as const)
    const keyParts: unknown[] = [
      metricDefs,
      tableRevisions,
      compiled.primary.sql,
      compiled.primary.params,
      compiled.comparisonQuery?.sql ?? null,
      compiled.comparisonQuery?.params ?? null,
      limit,
    ]
    if (weekStart !== 1) keyParts.push(weekStart)
    const cacheKey = hashKeyKeepingUtcKeys(keyParts, timezone)
    const ref = `metric:${metric.id}:${hashKey([compiled.primary.sql, compiled.primary.params, limit]).slice(0, 16)}`
    return { ref, cacheKey }
  }

  private async resolvePayload(
    metric: MetricDef,
    metricDefs: readonly MetricDef[],
    compiled: CompiledMetricQuery,
    limit: number,
    timezone: ReturnType<ProjectClock['moment']>['timezone'],
    weekStart: ReturnType<ProjectClock['moment']>['weekStart'],
    revisions: ReadonlyMap<string, number>,
    signal: AbortSignal | undefined,
  ): Promise<{ payload: CachedMetricPayload; cached: boolean }> {
    const { ref, cacheKey } = this.cacheKeyOf(
      metric,
      metricDefs,
      compiled,
      limit,
      timezone,
      weekStart,
      revisions,
    )
    const hit = this.widgetCache.cachedJson(ref, cacheKey)
    if (hit) return { payload: hit.result as CachedMetricPayload, cached: true }
    const outcome = await this.inFlight.run(`${ref}\0${cacheKey}`, signal, async (execSignal) => {
      try {
        const payload = await this.executeAndCache(
          ref,
          metric.id,
          cacheKey,
          compiled.primary,
          compiled.comparisonQuery,
          limit,
          execSignal,
        )
        return { kind: 'ok', payload }
      } catch (error) {
        return { kind: 'error', error }
      }
    })
    if (outcome.kind === 'aborted') throw new Error('Query cancelled')
    if (outcome.kind === 'error') throw outcome.error
    return { payload: outcome.payload, cached: false }
  }

  private async resolveMetric(
    id: string,
    settledRevisions?: ReadonlyMap<string, number>,
  ): Promise<{
    metric: MetricDef
    metricsById: Map<string, MetricDef>
    modelsByName: Map<string, ModelFile>
    revisions: ReadonlyMap<string, number>
    rollups?: RollupSnapshot
  }> {
    const { validated, modelsByName, revisions, rollups } = await this.metrics.resolveWithContext()
    const { metrics, unreadable } = validated
    const bad = unreadable.find((entry) => entry.id === id)
    if (bad) throw new MetricQueryRefused(bad.problem)
    const metricsById = new Map(metrics.map((candidate) => [candidate.id, candidate]))
    const found = metricsById.get(id)
    if (found) {
      return {
        metric: found,
        metricsById,
        modelsByName,
        revisions: settledRevisions ?? revisions,
        rollups,
      }
    }
    const valid = metrics.map((candidate) => candidate.id)
    const hint = valid.length > 0 ? valid.join(', ') : 'none yet'
    throw new MetricQueryRefused(`Unknown metric "${id}". Valid metrics: ${hint}.`, { metrics: valid })
  }

  private async executeAndCache(
    ref: string,
    metricId: string,
    cacheKey: string,
    primary: CompiledSqlStatement,
    comparison: CompiledSqlStatement | null,
    limit: number,
    signal: AbortSignal | undefined,
  ): Promise<CachedMetricPayload> {
    const started = performance.now()
    try {
      const [main, comp] = await Promise.all([
        selectCompiled(this.warehouse, primary, limit, signal),
        comparison ? selectCompiled(this.warehouse, comparison, limit, signal) : Promise.resolve(null),
      ])
      const durationMs = Math.round(performance.now() - started)
      const computedAt = new Date().toISOString()
      const payload: CachedMetricPayload = {
        columns: main.columns,
        rows: main.rows,
        rowCount: main.rows.length,
        truncated: main.truncated,
        ...(comp === null ? {} : { comparisonRows: comp.rows }),
        computedAt,
        durationMs,
      }
      this.widgetCache.saveJson({ ref, key: cacheKey, result: payload, computedAt, durationMs })
      this.widgetCache.pruneWidgets(`metric:${metricId}:`, MAX_METRIC_CACHE_VARIANTS)
      return payload
    } catch (caught) {
      throw new Error(await maskTextSafe(errorMessage(caught), this.mask, QUERY_MASK_FALLBACK), {
        cause: caught,
      })
    }
  }
}
