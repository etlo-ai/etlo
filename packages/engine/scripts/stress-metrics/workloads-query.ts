import { UTC } from '@etlo/calendar'
import { DuckDBInstance } from '@duckdb/node-api'
import type { Principal } from '../../src/auth/principal.ts'
import { toolsFor } from '../../src/agent/agent.ts'
import { installLocalTimeFunctions } from '../../src/db/local-time.ts'
import type { Engine } from '../../src/engine.ts'
import { listMetricsTool } from '../../src/mcp/metric-tools.ts'
import { getWorkspaceContextTool } from '../../src/mcp/workspace-tools.ts'
import type { MetricQueryInput } from '../../src/shared/metrics.ts'
import {
  extractExplainOperators,
  measureOnce,
  measureRepeated,
  payloadSizes,
  type BenchmarkMeasurement,
  type PeakMemoryTracker,
} from './stats.ts'

export interface QueryWorkloadResult {
  measurements: BenchmarkMeasurement[]
  capturedSql: { name: string; sql: string }[]
}

function mcpCallerFor(principal: Principal) {
  return {
    principal,
    accessToken: {
      id: 'tok_stress_bench',
      name: 'stress-bench',
      hint: 'stres',
      role: 'viewer' as const,
      creator: { kind: 'local' as const, id: principal.subject.id, name: principal.subject.name },
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    },
  }
}

export async function runDiscoveryWorkloads(
  engine: Engine,
  principal: Principal,
  memory: PeakMemoryTracker,
): Promise<BenchmarkMeasurement[]> {
  const results: BenchmarkMeasurement[] = []

  const catCold = await measureOnce(() => engine.metricCatalog(principal))
  const catWarm = await measureRepeated(5, () => engine.metricCatalog(principal))
  const catSizes = payloadSizes(catCold.value)
  results.push({
    name: 'metricCatalog (204 metrics + readers)',
    coldMs: catCold.ms,
    warm: catWarm.summary,
    payloadBytes: catSizes.bytes,
    gzipBytes: catSizes.gzipBytes,
    estTokens: catSizes.estTokens,
    notes: `valid=${catCold.value.metrics.length}, unreadable=${catCold.value.unreadable.length}`,
    memory: memory.record(),
  })

  const ovCold = await measureOnce(() => engine.overview(principal))
  const ovWarm = await measureRepeated(5, () => engine.overview(principal))
  const ovSizes = payloadSizes(ovCold.value)
  results.push({
    name: 'engine.overview (52 models + 5 dashboards)',
    coldMs: ovCold.ms,
    warm: ovWarm.summary,
    payloadBytes: ovSizes.bytes,
    gzipBytes: ovSizes.gzipBytes,
    memory: memory.record(),
  })

  const linCold = await measureOnce(() => engine.projectLineage(principal))
  const linWarm = await measureRepeated(3, () => engine.projectLineage(principal))
  const linSizes = payloadSizes(linCold.value)
  results.push({
    name: 'engine.projectLineage (52 models + 204 metrics)',
    coldMs: linCold.ms,
    warm: linWarm.summary,
    payloadBytes: linSizes.bytes,
    gzipBytes: linSizes.gzipBytes,
    notes: `tables=${linCold.value.tables.length}`,
    memory: memory.record(),
  })

  const caller = mcpCallerFor(principal)
  const mcpCtx = {
    engine,
    caller,
    signal: new AbortController().signal,
    now: new Date(),
    querySlot: <T>(work: () => Promise<T>) => work(),
  }

  const wsCold = await measureOnce(() => getWorkspaceContextTool.execute({}, mcpCtx))
  const wsWarm = await measureRepeated(5, () => getWorkspaceContextTool.execute({}, mcpCtx))
  const wsSizes = payloadSizes(wsCold.value)
  results.push({
    name: 'MCP get_workspace_context (52 models, 204 metrics, 8KB context)',
    coldMs: wsCold.ms,
    warm: wsWarm.summary,
    payloadBytes: wsSizes.bytes,
    gzipBytes: wsSizes.gzipBytes,
    estTokens: wsSizes.estTokens,
    memory: memory.record(),
  })

  const lmAllCold = await measureOnce(() => listMetricsTool.execute({}, mcpCtx))
  const lmAllWarm = await measureRepeated(5, () => listMetricsTool.execute({}, mcpCtx))
  const lmSizes = payloadSizes(lmAllCold.value)
  results.push({
    name: 'MCP list_metrics (all 204)',
    coldMs: lmAllCold.ms,
    warm: lmAllWarm.summary,
    payloadBytes: lmSizes.bytes,
    gzipBytes: lmSizes.gzipBytes,
    estTokens: lmSizes.estTokens,
    memory: memory.record(),
  })

  const agentTools = toolsFor(engine, principal, { keepsThemes: false })
  const getProject = agentTools.get_project.execute
  if (getProject) {
    const runGetProject = async (toolCallId: string) =>
      await getProject(
        {},
        { toolCallId, messages: [], abortSignal: new AbortController().signal, context: {} },
      )
    const gpCold = await measureOnce(() => runGetProject('stress-gp-0'))
    const gpWarm = await measureRepeated(5, (index) => runGetProject(`stress-gp-${index + 1}`))
    const gpSizes = payloadSizes(gpCold.value)
    results.push({
      name: 'Agent get_project (52 models, 204 metrics, 5 dashboards)',
      coldMs: gpCold.ms,
      warm: gpWarm.summary,
      payloadBytes: gpSizes.bytes,
      gzipBytes: gpSizes.gzipBytes,
      estTokens: gpSizes.estTokens,
      memory: memory.record(),
    })
  }

  return results
}

interface MetricQueryCase {
  name: string
  input: MetricQueryInput
  captureExplain?: boolean
}

const QUERY_CASES: readonly MetricQueryCase[] = [
  {
    name: 'queryMetric: 10M clustered scalar KPI (last_90_days)',
    input: { metric: 'net_revenue', period: 'last_90_days', grain: null },
    captureExplain: true,
  },
  {
    name: 'queryMetric: 10M unclustered scalar KPI (last_90_days)',
    input: { metric: 'net_revenue_unclustered', period: 'last_90_days', grain: null },
    captureExplain: true,
  },
  {
    name: 'queryMetric: 10M clustered monthly + compare previous',
    input: { metric: 'net_revenue', period: 'last_12_months', grain: 'month', compare: 'previous' },
    captureExplain: true,
  },
  {
    name: 'queryMetric: 10M unclustered monthly + compare previous',
    input: {
      metric: 'net_revenue_unclustered',
      period: 'last_12_months',
      grain: 'month',
      compare: 'previous',
    },
  },
  {
    name: 'queryMetric: timeMode latest scalar KPI (1M snapshots)',
    input: { metric: 'ending_arr', period: 'last_12_months', grain: null },
    captureExplain: true,
  },
  {
    name: 'queryMetric: timeMode latest monthly grain (1M wide snapshots)',
    input: { metric: 'ending_arr', period: 'last_12_months', grain: 'month' },
    captureExplain: true,
  },
  {
    name: 'queryMetric: timeMode latest monthly grain (10M wide events)',
    input: { metric: 'latest_event_revenue_10m', period: 'last_12_months', grain: 'month' },
    captureExplain: true,
  },
  {
    name: 'queryMetric: 10M single-model high-card breakdown (account_id 50k, limit 1000)',
    input: {
      metric: 'net_revenue',
      period: 'last_12_months',
      grain: null,
      breakdown: 'account_id',
      limit: 1000,
    },
    captureExplain: true,
  },
  {
    name: 'queryMetric: depth-1 ROAS (10M + 2M FULL OUTER JOIN) monthly',
    input: { metric: 'roas', period: 'last_12_months', grain: 'month', compare: 'previous' },
    captureExplain: true,
  },
  {
    name: 'queryMetric: depth-4 North Star (6 legs, 13M rows) monthly + compare',
    input: { metric: 'd4_north_star_index', period: 'last_12_months', grain: 'month', compare: 'previous' },
    captureExplain: true,
  },
  {
    name: 'queryMetric: depth-4 North Star high-card breakdown (account_id 50k)',
    input: {
      metric: 'd4_north_star_index',
      period: 'last_90_days',
      grain: null,
      breakdown: 'account_id',
      limit: 1000,
    },
    captureExplain: true,
  },
]

export async function runMetricQueryWorkloads(
  engine: Engine,
  principal: Principal,
  memory: PeakMemoryTracker,
): Promise<QueryWorkloadResult> {
  const measurements: BenchmarkMeasurement[] = []
  const capturedSql: { name: string; sql: string }[] = []

  for (const spec of QUERY_CASES) {
    const cold = await measureOnce(() => engine.queryMetric(principal, spec.input))
    const warm = await measureRepeated(5, () => engine.queryMetric(principal, spec.input))
    const sizes = payloadSizes(cold.value)
    measurements.push({
      name: spec.name,
      coldMs: cold.ms,
      warm: warm.summary,
      payloadBytes: sizes.bytes,
      rows: cold.value.rowCount,
      notes: `duckdbMs=${cold.value.durationMs}, cachedCold=${cold.value.cached}, cachedWarm=${warm.last?.cached ?? false}, truncated=${cold.value.truncated}`,
      memory: memory.record(),
    })
    if (spec.captureExplain) {
      capturedSql.push({ name: spec.name, sql: cold.value.sql })
    }
  }

  return { measurements, capturedSql }
}

async function measureExploreCut(
  engine: Engine,
  principal: Principal,
  memory: PeakMemoryTracker,
  name: string,
  metricId: string,
  input: Parameters<Engine['exploreMetric']>[2],
  warmRuns: number,
  extraNotes: (cold: Awaited<ReturnType<Engine['exploreMetric']>>) => string,
) {
  const cold = await measureOnce(() => engine.exploreMetric(principal, metricId, input))
  const warm = await measureRepeated(warmRuns, () => engine.exploreMetric(principal, metricId, input))
  const cachedWarm = warm.last ? warm.last.widget.cached : false
  const measurement: BenchmarkMeasurement = {
    name,
    coldMs: cold.ms,
    warm: warm.summary,
    payloadBytes: payloadSizes(cold.value).bytes,
    notes: `${extraNotes(cold.value)}, cachedWarm=${cachedWarm}`,
    memory: memory.record(),
  }
  return { cold: cold.value, measurement }
}

async function runExploreCutCases(
  engine: Engine,
  principal: Principal,
  memory: PeakMemoryTracker,
): Promise<{
  measurements: BenchmarkMeasurement[]
  capturedSql: { name: string; sql: string }[]
  sampleBucket: string
  legs: string[]
}> {
  const expSingle = await measureExploreCut(
    engine,
    principal,
    memory,
    'exploreMetric: single-model net_revenue (default cut + filter options)',
    'net_revenue',
    {},
    5,
    (v) => `filterCount=${v.dashboard.filters?.length ?? 0}`,
  )
  const expD4 = await measureExploreCut(
    engine,
    principal,
    memory,
    'exploreMetric: depth-4 derived default cut (incl. standalone filter options)',
    'd4_north_star_index',
    {},
    5,
    (v) => `legs=${v.rowsLegs.length}`,
  )
  const expHighCard = await measureExploreCut(
    engine,
    principal,
    memory,
    'exploreMetric: derived ROAS high-card breakdown (account_id 50k -> top-5 + Other)',
    'roas',
    { breakdown: 'account_id' },
    3,
    (v) => `otherGrouped=${v.otherGrouped}`,
  )

  const rows = expD4.cold.widget.result?.rows ?? []
  const lastRow = rows.at(-1)
  const sampleBucket = String(lastRow?.period ?? '2026-11-01')
  const legs = expD4.cold.rowsLegs.map((leg) => leg.id)
  return {
    measurements: [expSingle.measurement, expD4.measurement, expHighCard.measurement],
    capturedSql: [{ name: 'exploreMetric: ROAS account_id top-5 + Other', sql: expHighCard.cold.sql }],
    sampleBucket,
    legs,
  }
}

async function runExploreNarrowAndRowsCases(
  engine: Engine,
  principal: Principal,
  memory: PeakMemoryTracker,
  sampleBucket: string,
  legs: readonly string[],
): Promise<BenchmarkMeasurement[]> {
  const measurements: BenchmarkMeasurement[] = []
  const expNarrowCold = await measureOnce(() =>
    engine.exploreMetric(principal, 'd4_north_star_index', {
      breakdown: 'channel',
      narrowings: [{ column: 'region', value: 'NA' }],
    }),
  )
  const expNarrowWarm = await measureRepeated(3, () =>
    engine.exploreMetric(principal, 'd4_north_star_index', {
      breakdown: 'channel',
      narrowings: [{ column: 'region', value: 'NA' }],
    }),
  )
  measurements.push({
    name: 'exploreMetric: depth-4 narrowed (region=NA) + breakdown channel (12 -> top-5 + Other)',
    coldMs: expNarrowCold.ms,
    warm: expNarrowWarm.summary,
    payloadBytes: payloadSizes(expNarrowCold.value).bytes,
    notes: `otherGrouped=${expNarrowCold.value.otherGrouped}, cachedWarm=${expNarrowWarm.last?.widget.cached ?? false}`,
    memory: memory.record(),
  })

  const expCompCold = await measureOnce(() =>
    engine.exploreMetric(principal, 'd4_north_star_index', {
      narrowings: [{ column: 'region', value: 'NA' }],
      comparison: 'previous',
    }),
  )
  const expCompWarm = await measureRepeated(3, () =>
    engine.exploreMetric(principal, 'd4_north_star_index', {
      narrowings: [{ column: 'region', value: 'NA' }],
      comparison: 'previous',
    }),
  )
  measurements.push({
    name: 'exploreMetric: depth-4 narrowed (region=NA) + comparison previous',
    coldMs: expCompCold.ms,
    warm: expCompWarm.summary,
    payloadBytes: payloadSizes(expCompCold.value).bytes,
    notes: `cachedWarm=${expCompWarm.last?.widget.cached ?? false}`,
    memory: memory.record(),
  })

  const firstLeg = legs[0] ?? 'net_revenue'
  const rowsPage1 = await measureOnce(() =>
    engine.exploreMetricRows(principal, 'd4_north_star_index', {
      point: { x: sampleBucket },
      leg: firstLeg,
      browse: { limit: 50, offset: 0 },
    }),
  )
  const rowsDeepOffset = await measureOnce(() =>
    engine.exploreMetricRows(principal, 'd4_north_star_index', {
      point: { x: sampleBucket },
      leg: firstLeg,
      browse: { limit: 50, offset: 50_000 },
    }),
  )
  measurements.push({
    name: `exploreMetricRows: derived leg "${firstLeg}" page 1 vs offset 50k`,
    coldMs: rowsPage1.ms,
    notes: `totalRows=${rowsPage1.value.total}, page1Ms=${rowsPage1.ms}, offset50kMs=${rowsDeepOffset.ms}`,
    memory: memory.record(),
  })

  const fanout = await measureRepeated(3, async () =>
    Promise.all(
      legs.map((leg) =>
        engine.exploreMetricRows(principal, 'd4_north_star_index', {
          point: { x: sampleBucket },
          leg,
          browse: { limit: 50, offset: 0 },
        }),
      ),
    ),
  )
  measurements.push({
    name: `exploreMetricRows: eager all-${legs.length}-legs fan-out (MultiLegRowsBehind pattern)`,
    latency: fanout.summary,
    notes: `legs=[${legs.join(', ')}]`,
    memory: memory.record(),
  })
  return measurements
}

export async function runExploreWorkloads(
  engine: Engine,
  principal: Principal,
  memory: PeakMemoryTracker,
): Promise<QueryWorkloadResult> {
  const cuts = await runExploreCutCases(engine, principal, memory)
  const rest = await runExploreNarrowAndRowsCases(engine, principal, memory, cuts.sampleBucket, cuts.legs)
  return { measurements: [...cuts.measurements, ...rest], capturedSql: cuts.capturedSql }
}

export async function runExplainAnalyzeSuite(
  databasePath: string,
  queries: readonly { name: string; sql: string }[],
): Promise<{ name: string; explainMs: number; topOperators: string[] }[]> {
  const instance = await DuckDBInstance.create(databasePath)
  const conn = await instance.connect()
  try {
    await installLocalTimeFunctions(conn, UTC)
    const reports: { name: string; explainMs: number; topOperators: string[] }[] = []
    for (const item of queries) {
      const started = performance.now()
      const reader = await conn.runAndReadAll(`EXPLAIN ANALYZE ${item.sql}`)
      const explainMs = Math.round((performance.now() - started) * 100) / 100
      const rows = reader.getRowObjects() as Record<string, unknown>[]
      const explainText = rows.map((row) => String(row.explain_value ?? '')).join('\n')
      reports.push({
        name: item.name,
        explainMs,
        topOperators: extractExplainOperators(explainText, 10),
      })
    }
    return reports
  } finally {
    conn.closeSync()
    instance.closeSync()
  }
}
