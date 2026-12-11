import { errorMessage } from '@etlo/connector-sdk'
import type { Principal } from './auth/principal.ts'
import type { Engine } from './engine.ts'
import type { ProjectLineage } from './lineage/project-lineage.ts'
import { trustOf, type Trust } from './mcp/trust-envelope.ts'
import { MetricQueryRefused, type MetricQueryExecution, type MetricQueryRunner } from './metrics/index.ts'
import type { MetricQueryInput } from './shared/metrics.ts'
import type { ProjectClock } from './workspace/project-clock.ts'

export type MetricQueryResult = MetricQueryExecution & { trust: Trust }

export type MetricBatchItemResult =
  | { ok: true; result: MetricQueryResult }
  | { ok: false; error: string; status: number }

export const MAX_METRIC_BATCH_QUERIES = 100

export interface RunMetricQueryContext {
  engine: Engine
  lineage: ProjectLineage
  projectClock: ProjectClock
  metricQuery: MetricQueryRunner
  maskHttpError?: (text: string) => Promise<string>
}

export async function runEngineMetricQuery(
  engine: Engine,
  ctx: Omit<RunMetricQueryContext, 'engine'>,
  principal: Principal,
  input: MetricQueryInput,
  options: { signal?: AbortSignal; now?: Date } = {},
): Promise<MetricQueryResult> {
  const execution = await ctx.metricQuery.run(input, options.signal)
  const reads = await ctx.lineage.metricQueryReads(execution.sql, execution.tables)
  const upstream = await ctx.lineage.upstreamOfQuery(reads)
  const trust = await trustOf(engine, principal, upstream, options.now ?? ctx.projectClock.moment().now)
  return { ...execution, trust }
}

export async function runEngineMetricQueryBatch(
  engine: Engine,
  ctx: Omit<RunMetricQueryContext, 'engine'>,
  principal: Principal,
  inputs: readonly MetricQueryInput[],
  options: { signal?: AbortSignal; now?: Date } = {},
): Promise<{ results: MetricBatchItemResult[] }> {
  if (inputs.length > MAX_METRIC_BATCH_QUERIES) {
    throw new MetricQueryRefused(
      `Too many metric queries in one batch (${inputs.length}); at most ${MAX_METRIC_BATCH_QUERIES} are allowed.`,
    )
  }
  const now = options.now ?? ctx.projectClock.moment().now
  const outcomes = await ctx.metricQuery.runBatch(inputs, options.signal)
  const trustCache = new Map<string, Promise<Trust>>()
  const trustFor = (tables: readonly string[], sql: string) => {
    const key = `${[...tables].sort().join('\0')}\0${sql}`
    const cached = trustCache.get(key)
    if (cached) return cached
    const pending = (async () => {
      const reads = await ctx.lineage.metricQueryReads(sql, tables)
      const upstream = await ctx.lineage.upstreamOfQuery(reads)
      return trustOf(engine, principal, upstream, now)
    })()
    trustCache.set(key, pending)
    return pending
  }

  const results: MetricBatchItemResult[] = await Promise.all(
    outcomes.map(async (outcome): Promise<MetricBatchItemResult> => {
      if (!outcome.ok) {
        const status = outcome.error instanceof MetricQueryRefused ? 400 : 500
        const rawMessage = errorMessage(outcome.error)
        let error = rawMessage
        if (ctx.maskHttpError) {
          try {
            error = await ctx.maskHttpError(rawMessage)
          } catch {
            error = 'Request failed (error details hidden because workspace secrets could not be read).'
          }
        }
        return { ok: false, error, status }
      }
      const trust = await trustFor(outcome.execution.tables, outcome.execution.sql)
      return { ok: true, result: { ...outcome.execution, trust } }
    }),
  )
  return { results }
}
