import { tokenAuthenticator, type Principal } from '../../src/auth/principal.ts'
import type { Engine } from '../../src/engine.ts'
import { serve } from '../../src/http/server.ts'
import {
  measureOnce,
  measureRepeated,
  payloadSizes,
  summarizeLatencies,
  type BenchmarkMeasurement,
  type PeakMemoryTracker,
} from './stats.ts'

interface StreamAccumulator {
  ttffMs: number
  frameCount: number
  widgetTimes: number[]
  cacheHits: number
  cacheMisses: number
}

function recordStreamLine(acc: StreamAccumulator, line: string, elapsed: number): void {
  if (line.trim() === '') return
  if (acc.frameCount === 0) acc.ttffMs = elapsed
  acc.frameCount += 1
  const parsed = JSON.parse(line) as {
    type?: string
    widgets?: { cached?: boolean }[]
    widget?: { cached?: boolean }
  }
  const list =
    parsed.type === 'meta' && Array.isArray(parsed.widgets)
      ? parsed.widgets
      : parsed.type === 'widget' && parsed.widget
        ? [parsed.widget]
        : []
  for (const item of list) {
    acc.widgetTimes.push(elapsed)
    if (item.cached) acc.cacheHits += 1
    else acc.cacheMisses += 1
  }
}

async function readNdjsonStream(
  response: Response,
  started = performance.now(),
): Promise<{
  ttffMs: number
  halfMs: number
  doneMs: number
  frameCount: number
  widgetCount: number
  cacheHits: number
  cacheMisses: number
  bytes: number
}> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Expected NDJSON stream body')
  const decoder = new TextDecoder()
  let buffer = ''
  let totalBytes = 0
  const acc: StreamAccumulator = {
    ttffMs: 0,
    frameCount: 0,
    widgetTimes: [],
    cacheHits: 0,
    cacheMisses: 0,
  }

  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    totalBytes += chunk.value.byteLength
    buffer += decoder.decode(chunk.value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    const elapsed = performance.now() - started
    for (const line of lines) recordStreamLine(acc, line, elapsed)
  }
  const doneMs = performance.now() - started
  const halfIdx = Math.floor(acc.widgetTimes.length / 2)
  const halfMs = acc.widgetTimes[halfIdx] ?? doneMs
  return {
    ttffMs: Math.round(acc.ttffMs * 100) / 100,
    halfMs: Math.round(halfMs * 100) / 100,
    doneMs: Math.round(doneMs * 100) / 100,
    frameCount: acc.frameCount,
    widgetCount: acc.widgetTimes.length,
    cacheHits: acc.cacheHits,
    cacheMisses: acc.cacheMisses,
    bytes: totalBytes,
  }
}

export async function runWriteAndLifecycleWorkloads(
  engine: Engine,
  principal: Principal,
  memory: PeakMemoryTracker,
): Promise<BenchmarkMeasurement[]> {
  const results: BenchmarkMeasurement[] = []

  const readersCold = await measureRepeated(5, () => engine.metricReaders(principal, 'net_revenue'))
  results.push({
    name: 'metricReaders(net_revenue) (204 metrics, 5 dashboards)',
    latency: readersCold.summary,
    notes: `readers=${readersCold.last?.length ?? 0}`,
    memory: memory.record(),
  })

  const saveSingle = await measureOnce(() =>
    engine.saveMetric(principal, {
      id: 'bench_temp_single',
      label: 'Bench Temp Single',
      model: 'events_clustered',
      sql: 'SUM(amount)',
      rows: "status = 'won'",
      category: 'Revenue',
      defaultGrain: 'month',
      defaultPeriod: 'last_12_months',
    }),
  )
  const postSaveCatalog = await measureOnce(() => engine.metricCatalog(principal))
  results.push({
    name: 'saveMetric (single-model) + post-save metricCatalog cache rebuild',
    coldMs: saveSingle.ms,
    notes: `saveMs=${saveSingle.ms}, nextCatalogColdMs=${postSaveCatalog.ms} (validationCache.clear() invalidates all 204 metrics)`,
    memory: memory.record(),
  })

  const saveDerived = await measureOnce(() =>
    engine.saveMetric(principal, {
      id: 'bench_temp_derived',
      label: 'Bench Temp Derived',
      metrics: { a: 'bench_temp_single', b: 'total_ad_spend' },
      sql: 'a / NULLIF(b, 0)',
      category: 'Efficiency',
    }),
  )
  const postDerivedCatalog = await measureOnce(() => engine.metricCatalog(principal))
  results.push({
    name: 'saveMetric (derived) + post-save metricCatalog cache rebuild',
    coldMs: saveDerived.ms,
    notes: `saveMs=${saveDerived.ms}, nextCatalogColdMs=${postDerivedCatalog.ms}`,
    memory: memory.record(),
  })

  await engine.deleteMetric(principal, 'bench_temp_derived', { readers: [] })
  await engine.deleteMetric(principal, 'bench_temp_single', { readers: [] })

  const metaEdit = await measureOnce(() =>
    engine.saveModel(principal, 'events_clustered', 'SELECT * FROM raw_sales.events', {
      description: 'Clustered 10M-row revenue events (metadata-only edit benchmark)',
    }),
  )
  results.push({
    name: 'saveModel: metadata-only edit on 10M-row model (no SQL change)',
    coldMs: metaEdit.ms,
    notes: `rebuiltModels=${metaEdit.value.work.models.length}, snapshotWidgets=${metaEdit.value.work.widgets.length}`,
    memory: memory.record(),
  })

  const smallSqlRebuild = await measureOnce(() =>
    engine.saveModel(
      principal,
      'domain_rollup_01',
      [
        'SELECT',
        "  date_trunc('day', created_at) AS metric_day,",
        '  region,',
        '  channel,',
        '  segment,',
        '  COUNT(*) AS event_count,',
        '  SUM(amount) AS total_amount,',
        '  SUM(cost) AS total_cost',
        'FROM raw_sales.events',
        'WHERE event_id % 500 = 1 AND amount >= 0',
        'GROUP BY 1, 2, 3, 4',
      ].join('\n'),
    ),
  )
  results.push({
    name: 'saveModel: SQL change rebuild (domain_rollup_01 + rebuildAfterCommit)',
    coldMs: smallSqlRebuild.ms,
    notes: `rebuiltModels=${smallSqlRebuild.value.work.models.length}, snapshotWidgets=${smallSqlRebuild.value.work.widgets.length}`,
    memory: memory.record(),
  })

  const turnId = `stress-turn-${Date.now()}`
  const turnStart = performance.now()
  await engine.beginAgentTurn(principal, turnId)
  const editInTurn = await measureOnce(() =>
    engine.saveMetric(
      principal,
      {
        id: 'net_revenue',
        label: 'Net Revenue',
        model: 'events_clustered',
        sql: 'SUM(amount) * 1.001',
        rows: "status = 'won' AND NOT refunded",
        description: 'Won non-refunded revenue over clustered 10M-row events',
        synonyms: ['revenue', 'bookings', 'net sales'],
        category: 'Revenue',
        defaultGrain: 'month',
        defaultPeriod: 'last_12_months',
        target: 50_000_000,
        format: 'currency',
        decimals: 0,
        compact: true,
      },
      { changes: engine.turnChanges },
    ),
  )
  const diffInTurn = await measureOnce(() => engine.turnValueChanges(principal))
  const endInTurn = await measureOnce(() =>
    engine.endAgentTurn(principal, turnId, 'Stress benchmark edit net_revenue'),
  )
  const totalTurnMs = Math.round((performance.now() - turnStart) * 100) / 100
  results.push({
    name: 'TurnValues: edit heavily-read metric (net_revenue) + Value Changes diff',
    coldMs: totalTurnMs,
    notes: `saveInTurnMs=${editInTurn.ms} (incl. beforeChange snapshot), valueChangesSoFarMs=${diffInTurn.ms}, endTurnMs=${endInTurn.ms}, changedWidgets=${diffInTurn.value.changed.length + diffInTurn.value.notListed}, unchanged=${diffInTurn.value.unchanged}`,
    memory: memory.record(),
  })

  await engine.saveMetric(principal, {
    id: 'net_revenue',
    label: 'Net Revenue',
    model: 'events_clustered',
    sql: 'SUM(amount)',
    rows: "status = 'won' AND NOT refunded",
    description: 'Won non-refunded revenue over clustered 10M-row events',
    synonyms: ['revenue', 'bookings', 'net sales'],
    category: 'Revenue',
    defaultGrain: 'month',
    defaultPeriod: 'last_12_months',
    target: 50_000_000,
    format: 'currency',
    decimals: 0,
    compact: true,
  })

  return results
}

async function callMcpTool(
  baseUrl: string,
  token: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ status: number; isError: boolean; text: string; ms: number }> {
  const started = performance.now()
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 1_000_000),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  })
  const raw = await response.text()
  const ms = Math.round((performance.now() - started) * 100) / 100
  const isError = !response.ok || raw.includes('"isError":true')
  return { status: response.status, isError, text: raw, ms }
}

export async function runHttpAndConcurrencyWorkloads(
  engine: Engine,
  principal: Principal,
  memory: PeakMemoryTracker,
): Promise<BenchmarkMeasurement[]> {
  const results: BenchmarkMeasurement[] = []
  const authToken = 'stress-bearer-token'
  const server = serve(
    { engines: new Map([['default', engine]]), defaultId: 'default' },
    {
      port: 0,
      authenticator: tokenAuthenticator(authToken, principal.subject),
      dev: true,
      mcpServer: true,
    },
  )
  const baseUrl = `http://127.0.0.1:${server.port}`
  const authHeaders = {
    authorization: `Bearer ${authToken}`,
    'content-type': 'application/json',
    'accept-encoding': 'gzip',
  }

  try {
    const streamUrl = (filters: Record<string, unknown>, priority?: string[]) => {
      const params = new URLSearchParams({ filters: JSON.stringify(filters) })
      if (priority && priority.length > 0) params.set('priority', priority.join(','))
      return `${baseUrl}/api/dashboards/exec_dense/stream?${params.toString()}`
    }

    const coldStarted = performance.now()
    const streamColdRes = await fetch(streamUrl({ region: 'EMEA' }, ['w_01', 'w_02', 'w_03', 'w_04']), {
      method: 'GET',
      headers: { authorization: `Bearer ${authToken}`, 'accept-encoding': 'gzip' },
    })
    const streamCold = await readNdjsonStream(streamColdRes, coldStarted)
    results.push({
      name: 'HTTP dashboard stream (28 metric/multi-metric widgets, cold filter)',
      coldMs: streamCold.doneMs,
      payloadBytes: streamCold.bytes,
      cacheHits: streamCold.cacheHits,
      cacheMisses: streamCold.cacheMisses,
      errors: streamColdRes.ok ? 0 : 1,
      notes: `status=${streamColdRes.status}, ttffMs=${streamCold.ttffMs}, p50WidgetsMs=${streamCold.halfMs}, doneMs=${streamCold.doneMs}, frames=${streamCold.frameCount}, widgets=${streamCold.widgetCount}`,
      memory: memory.record(),
    })

    const warmSamples: number[] = []
    let warmHits = 0
    let warmMisses = 0
    for (let i = 0; i < 5; i++) {
      const warmStarted = performance.now()
      const res = await fetch(streamUrl({ region: 'EMEA' }, ['w_01', 'w_02', 'w_03', 'w_04']), {
        method: 'GET',
        headers: { authorization: `Bearer ${authToken}`, 'accept-encoding': 'gzip' },
      })
      const stat = await readNdjsonStream(res, warmStarted)
      warmSamples.push(stat.doneMs)
      warmHits = stat.cacheHits
      warmMisses = stat.cacheMisses
    }
    results.push({
      name: 'HTTP dashboard stream (28 widgets, warm cache hit)',
      warm: summarizeLatencies(warmSamples),
      cacheHits: warmHits,
      cacheMisses: warmMisses,
      memory: memory.record(),
    })

    const mixedBurstStarted = performance.now()
    const mixedPromises: Promise<{ kind: string; ms: number; ok: boolean }>[] = []
    for (let i = 0; i < 3; i++) {
      mixedPromises.push(
        (async () => {
          const t0 = performance.now()
          const res = await fetch(streamUrl({ region: i % 2 === 0 ? 'NA' : 'APAC' }), {
            method: 'GET',
            headers: { authorization: `Bearer ${authToken}`, 'accept-encoding': 'gzip' },
          })
          await readNdjsonStream(res)
          return { kind: 'stream', ms: performance.now() - t0, ok: res.ok }
        })(),
      )
    }
    for (let i = 0; i < 4; i++) {
      mixedPromises.push(
        (async () => {
          const t0 = performance.now()
          const res = await fetch(`${baseUrl}/api/metrics/d4_north_star_index/explore`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ breakdown: i % 2 === 0 ? 'region' : 'segment' }),
          })
          await res.text()
          return { kind: 'explore', ms: performance.now() - t0, ok: res.ok }
        })(),
      )
    }
    for (let i = 0; i < 4; i++) {
      mixedPromises.push(
        (async () => {
          const t0 = performance.now()
          const res = await fetch(`${baseUrl}/api/metrics/roas/explore/rows`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              leg: i % 2 === 0 ? 'net_revenue' : 'total_ad_spend',
              point: { x: '2025-11-01' },
              browse: { limit: 50, offset: 0 },
            }),
          })
          await res.text()
          return { kind: 'rows', ms: performance.now() - t0, ok: res.ok }
        })(),
      )
    }
    const mixedOutcomes = await Promise.all(mixedPromises)
    const mixedWallMs = Math.round((performance.now() - mixedBurstStarted) * 100) / 100
    results.push({
      name: 'Concurrent HTTP burst (3 streams + 4 Explore + 4 Rows behind)',
      coldMs: mixedWallMs,
      latency: summarizeLatencies(mixedOutcomes.map((o) => o.ms)),
      errors: mixedOutcomes.filter((o) => !o.ok).length,
      notes: `wallMs=${mixedWallMs}, count=${mixedOutcomes.length}`,
      memory: memory.record(),
    })

    const singleToken = engine.createAccessToken(principal, 'stress-single-tok', 'local').token
    const sameTokBurst = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        callMcpTool(baseUrl, singleToken, 'query_metric', {
          metric: idx % 2 === 0 ? 'roas' : 'd4_north_star_index',
          period: 'last_90_days',
          grain: 'month',
          filters: { region: ['NA', 'EMEA', 'APAC', 'LATAM', 'ANZ'][idx % 5] ?? 'NA' },
        }),
      ),
    )
    const capRefused = sameTokBurst.filter((r) => r.text.includes('already has 2 queries running')).length
    results.push({
      name: 'MCP query_metric burst: 8 parallel calls on 1 token (slot cap = 2)',
      latency: summarizeLatencies(sameTokBurst.map((r) => r.ms)),
      errors: sameTokBurst.filter((r) => r.isError).length,
      notes: `queryCapRefused=${capRefused}/${sameTokBurst.length}`,
      memory: memory.record(),
    })

    const multiTokens = Array.from(
      { length: 6 },
      (_, idx) => engine.createAccessToken(principal, `stress-multi-${idx}`, 'local').token,
    )
    const multiBurstStart = performance.now()
    const multiBurst = await Promise.all(
      Array.from({ length: 12 }, (_, idx) => {
        const tok = multiTokens[idx % multiTokens.length] ?? singleToken
        return callMcpTool(baseUrl, tok, 'query_metric', {
          metric: idx % 3 === 0 ? 'd4_north_star_index' : idx % 3 === 1 ? 'roas' : 'ending_arr',
          period: 'last_12_months',
          grain: 'month',
          filters: { channel: `ch_${idx % 12}` },
        })
      }),
    )
    const multiWallMs = Math.round((performance.now() - multiBurstStart) * 100) / 100
    const mcpAvgBytes = Math.round(
      multiBurst.reduce((acc, item) => acc + payloadSizes(item.text).bytes, 0) / multiBurst.length,
    )
    results.push({
      name: 'MCP query_metric burst: 12 parallel calls across 6 tokens (uncached)',
      coldMs: multiWallMs,
      latency: summarizeLatencies(multiBurst.map((r) => r.ms)),
      payloadBytes: mcpAvgBytes,
      errors: multiBurst.filter((r) => r.isError).length,
      notes: `wallMs=${multiWallMs}, avgRespBytes=${mcpAvgBytes}`,
      memory: memory.record(),
    })
  } finally {
    await server.stop(true)
  }

  return results
}
