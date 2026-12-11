import type { Day, Timezone, Weekday } from '@etlo/calendar'
import type { WidgetCacheStore } from '../db/meta/index.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { isDerivedMetric, type MetricDef, type MetricQueryInput } from '../shared/metrics.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import type { ColumnKind } from '../shared/types.ts'
import { compileMetricQuery, MetricQueryRefused, type CompiledMetricQuery } from './compiler.ts'
import type { CachedMetricPayload, MetricQueryExecution } from './query.ts'
import type { RollupSnapshot } from './rollups/index.ts'

interface PreparedBatchItem {
  index: number
  input: MetricQueryInput
  metric: MetricDef
  metricDefs: MetricDef[]
  compiled: CompiledMetricQuery
  limit: number
  cacheKey: string
  ref: string
}

export interface MetricBatchDeps {
  warehouse: Warehouse
  widgetCache: WidgetCacheStore
  defaultLimit: number
  maxCacheVariants: number
  today: Day
  timezone: Timezone
  weekStart: Weekday
  revisions: ReadonlyMap<string, number>
  rollups?: RollupSnapshot
  metrics: readonly MetricDef[]
  metricsById: ReadonlyMap<string, MetricDef>
  unreadableById: ReadonlyMap<string, string>
  modelsByName: ReadonlyMap<string, ModelFile>
  involvedMetricDefs: (metric: MetricDef, metricsById: ReadonlyMap<string, MetricDef>) => MetricDef[]
  cacheKeyOf: (
    metric: MetricDef,
    metricDefs: readonly MetricDef[],
    compiled: CompiledMetricQuery,
    limit: number,
    timezone: Timezone,
    weekStart: Weekday,
    revisions: ReadonlyMap<string, number>,
  ) => { ref: string; cacheKey: string }
  resolvePayload: (
    metric: MetricDef,
    metricDefs: readonly MetricDef[],
    compiled: CompiledMetricQuery,
    limit: number,
    timezone: Timezone,
    weekStart: Weekday,
    revisions: ReadonlyMap<string, number>,
    signal: AbortSignal | undefined,
  ) => Promise<{ payload: CachedMetricPayload; cached: boolean }>
  formatExecution: (
    metric: MetricDef,
    compiled: CompiledMetricQuery,
    payload: CachedMetricPayload,
    timezone: Timezone,
    cached: boolean,
  ) => Promise<MetricQueryExecution>
}

export type MetricBatchEntry = { ok: true; execution: MetricQueryExecution } | { ok: false; error: unknown }

interface ParsedDirectSelect {
  prefix: string
  valueExpr: string
  tail: string
}

interface FusedTarget {
  item: PreparedBatchItem
  kind: 'primary' | 'comparison'
  parsed: ParsedDirectSelect
}

interface FusedSlice {
  columns: { name: string; type: string; kind: ColumnKind }[]
  rows: Record<string, unknown>[]
  truncated: boolean
  durationMs: number
}

const DIRECT_SELECT_RE = /^SELECT\s+([\s\S]+?)\s+AS\s+value\n(FROM\s+[\s\S]+)$/

function parseDirectSelect(sql: string): ParsedDirectSelect | null {
  if (sql.startsWith('WITH')) return null
  const match = DIRECT_SELECT_RE.exec(sql)
  const head = match?.[1]
  const tail = match?.[2]
  if (head === undefined || tail === undefined) return null
  const periodMarker = ' AS period, '
  const periodIdx = head.indexOf(periodMarker)
  if (periodIdx >= 0) {
    return {
      prefix: head.slice(0, periodIdx + periodMarker.length),
      valueExpr: head.slice(periodIdx + periodMarker.length),
      tail,
    }
  }
  return { prefix: '', valueExpr: head, tail }
}

function prepareOneItem(
  deps: MetricBatchDeps,
  index: number,
  input: MetricQueryInput,
): { ok: true; item: PreparedBatchItem } | { ok: false; error: unknown } {
  try {
    const bad = deps.unreadableById.get(input.metric)
    if (bad) throw new MetricQueryRefused(bad)
    const metric = deps.metricsById.get(input.metric)
    if (!metric) {
      const valid = deps.metrics.map((candidate) => candidate.id)
      const hint = valid.length > 0 ? valid.join(', ') : 'none yet'
      throw new MetricQueryRefused(`Unknown metric "${input.metric}". Valid metrics: ${hint}.`, {
        metrics: valid,
      })
    }
    const compiled = compileMetricQuery({
      metric,
      metricsById: deps.metricsById,
      modelsByName: deps.modelsByName,
      options: input,
      today: deps.today,
      extra: { weekStart: deps.weekStart, ...(deps.rollups ? { rollups: deps.rollups } : {}) },
    })
    const limit = input.limit ?? deps.defaultLimit
    const metricDefs = deps.involvedMetricDefs(metric, deps.metricsById)
    const { ref, cacheKey } = deps.cacheKeyOf(
      metric,
      metricDefs,
      compiled,
      limit,
      deps.timezone,
      deps.weekStart,
      deps.revisions,
    )
    return { ok: true, item: { index, input, metric, metricDefs, compiled, limit, cacheKey, ref } }
  } catch (error) {
    return { ok: false, error }
  }
}

function enqueueFuseTarget(
  fuseGroups: Map<string, FusedTarget[]>,
  item: PreparedBatchItem,
  kind: 'primary' | 'comparison',
  sql: string,
  params: Record<string, unknown>,
) {
  const parsed = parseDirectSelect(sql)
  if (!parsed) return
  const key = JSON.stringify([parsed.prefix, parsed.tail, params, item.limit])
  const list = fuseGroups.get(key)
  if (list) list.push({ item, kind, parsed })
  else fuseGroups.set(key, [{ item, kind, parsed }])
}

function collectFuseTargets(item: PreparedBatchItem, fuseGroups: Map<string, FusedTarget[]>) {
  if (isDerivedMetric(item.metric) || item.compiled.breakdown !== null) return
  const primaryExec = item.compiled.primary.exec ?? item.compiled.primary
  enqueueFuseTarget(fuseGroups, item, 'primary', primaryExec.sql, primaryExec.params)
  if (item.compiled.comparisonQuery) {
    const compExec = item.compiled.comparisonQuery.exec ?? item.compiled.comparisonQuery
    enqueueFuseTarget(fuseGroups, item, 'comparison', compExec.sql, compExec.params)
  }
}

async function runFusedGroup(
  warehouse: Warehouse,
  group: readonly FusedTarget[],
  fusedResults: Map<string, FusedSlice>,
  signal: AbortSignal | undefined,
) {
  const [first] = group
  if (!first) return
  const rawStmt = first.kind === 'primary' ? first.item.compiled.primary : first.item.compiled.comparisonQuery
  if (!rawStmt) return
  const stmt = rawStmt.exec ?? rawStmt
  const valueSelects = group.map((entry, idx) => `(${entry.parsed.valueExpr}) AS __m${idx}`).join(', ')
  const fusedSql = `SELECT ${first.parsed.prefix}${valueSelects}\n${first.parsed.tail}`
  const started = performance.now()
  try {
    const res = await warehouse.select(fusedSql, first.item.limit, stmt.params, signal)
    const durationMs = Math.round(performance.now() - started)
    const periodCol = first.parsed.prefix ? res.columns.find((c) => c.name === 'period') : undefined
    extractFusedSlices(group, res, periodCol, durationMs, fusedResults)
  } catch {
    return
  }
}

function extractFusedSlices(
  group: readonly FusedTarget[],
  res: {
    columns: { name: string; type: string; kind: ColumnKind }[]
    rows: Record<string, unknown>[]
    truncated: boolean
  },
  periodCol: { name: string; type: string; kind: ColumnKind } | undefined,
  durationMs: number,
  fusedResults: Map<string, FusedSlice>,
) {
  for (const [idx, entry] of group.entries()) {
    const alias = `__m${idx}`
    const valCol = res.columns.find((c) => c.name === alias)
    if (!valCol) continue
    const columns = periodCol ? [periodCol, { ...valCol, name: 'value' }] : [{ ...valCol, name: 'value' }]
    const rows = res.rows.map((row) =>
      periodCol ? { period: row.period, value: row[alias] } : { value: row[alias] },
    )
    fusedResults.set(`${entry.item.index}:${entry.kind}`, {
      columns,
      rows,
      truncated: res.truncated,
      durationMs,
    })
  }
}

async function finalizeUncachedItem(
  deps: MetricBatchDeps,
  item: PreparedBatchItem,
  fusedResults: ReadonlyMap<string, FusedSlice>,
  signal: AbortSignal | undefined,
): Promise<MetricBatchEntry> {
  try {
    const fusedPrimary = fusedResults.get(`${item.index}:primary`)
    const fusedComp = item.compiled.comparisonQuery ? fusedResults.get(`${item.index}:comparison`) : null
    if (fusedPrimary && (item.compiled.comparisonQuery === null || fusedComp !== undefined)) {
      const computedAt = new Date().toISOString()
      const durationMs = fusedPrimary.durationMs + (fusedComp?.durationMs ?? 0)
      const payload: CachedMetricPayload = {
        columns: fusedPrimary.columns,
        rows: fusedPrimary.rows,
        rowCount: fusedPrimary.rows.length,
        truncated: fusedPrimary.truncated,
        ...(fusedComp ? { comparisonRows: fusedComp.rows } : {}),
        computedAt,
        durationMs,
      }
      deps.widgetCache.saveJson({
        ref: item.ref,
        key: item.cacheKey,
        result: payload,
        computedAt,
        durationMs,
      })
      deps.widgetCache.pruneWidgets(`metric:${item.metric.id}:`, deps.maxCacheVariants)
      const execution = await deps.formatExecution(item.metric, item.compiled, payload, deps.timezone, false)
      return { ok: true, execution }
    }
    const { payload, cached } = await deps.resolvePayload(
      item.metric,
      item.metricDefs,
      item.compiled,
      item.limit,
      deps.timezone,
      deps.weekStart,
      deps.revisions,
      signal,
    )
    const execution = await deps.formatExecution(item.metric, item.compiled, payload, deps.timezone, cached)
    return { ok: true, execution }
  } catch (error) {
    return { ok: false, error }
  }
}

export async function executeMetricQueryBatch(
  deps: MetricBatchDeps,
  inputs: readonly MetricQueryInput[],
  signal?: AbortSignal,
): Promise<MetricBatchEntry[]> {
  const out: (MetricBatchEntry | undefined)[] = Array.from({ length: inputs.length })
  const prepared: PreparedBatchItem[] = []
  for (const [index, input] of inputs.entries()) {
    const res = prepareOneItem(deps, index, input)
    if (res.ok) prepared.push(res.item)
    else out[index] = { ok: false, error: res.error }
  }

  const uncachedItems: PreparedBatchItem[] = []
  const fuseGroups = new Map<string, FusedTarget[]>()
  for (const item of prepared) {
    const hit = deps.widgetCache.cachedJson(item.ref, item.cacheKey)
    if (hit) {
      const execution = await deps.formatExecution(
        item.metric,
        item.compiled,
        hit.result as CachedMetricPayload,
        deps.timezone,
        true,
      )
      out[item.index] = { ok: true, execution }
      continue
    }
    uncachedItems.push(item)
    collectFuseTargets(item, fuseGroups)
  }

  const fusedResults = new Map<string, FusedSlice>()
  const multiGroups = [...fuseGroups.values()].filter((group) => group.length >= 2)
  await Promise.all(multiGroups.map((group) => runFusedGroup(deps.warehouse, group, fusedResults, signal)))
  await Promise.all(
    uncachedItems.map(async (item) => {
      out[item.index] = await finalizeUncachedItem(deps, item, fusedResults, signal)
    }),
  )
  return out.map((entry) => entry ?? { ok: false, error: new Error('Metric batch item missing result') })
}
