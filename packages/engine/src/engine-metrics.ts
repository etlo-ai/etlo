import type { Principal } from './auth/principal.ts'
import type { Engine } from './engine.ts'
import type { ProjectLineage } from './lineage/project-lineage.ts'
import { trustOf, type Trust } from './mcp/trust-envelope.ts'
import type { MetricQueryExecution, MetricQueryRunner } from './metrics/index.ts'
import type { MetricQueryInput } from './shared/metrics.ts'
import type { ProjectClock } from './workspace/project-clock.ts'

export type MetricQueryResult = MetricQueryExecution & { trust: Trust }

export interface RunMetricQueryContext {
  engine: Engine
  lineage: ProjectLineage
  projectClock: ProjectClock
  metricQuery: MetricQueryRunner
}

export async function runEngineMetricQuery(
  ctx: RunMetricQueryContext,
  principal: Principal,
  input: MetricQueryInput,
  options: { signal?: AbortSignal; now?: Date } = {},
): Promise<MetricQueryResult> {
  const execution = await ctx.metricQuery.run(input, options.signal)
  const reads = await ctx.lineage.metricQueryReads(execution.sql, execution.tables)
  const upstream = await ctx.lineage.upstreamOfQuery(reads)
  const trust = await trustOf(ctx.engine, principal, upstream, options.now ?? ctx.projectClock.moment().now)
  return { ...execution, trust }
}
