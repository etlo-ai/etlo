import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { Principal } from '../src/auth/principal.ts'
import { Engine } from '../src/engine.ts'
import { SyncLine } from '../src/sync/sync-line.ts'
import { memorySecrets } from '../src/testing/memory-secrets.ts'
import { DEFAULT_100X_SCALE, seedStressWorkspace, type SeedScale } from './stress-metrics/seed.ts'
import { measureOnce, PeakMemoryTracker, type BenchmarkMeasurement } from './stress-metrics/stats.ts'
import {
  runDiscoveryWorkloads,
  runExplainAnalyzeSuite,
  runExploreWorkloads,
  runMetricQueryWorkloads,
} from './stress-metrics/workloads-query.ts'
import {
  runHttpAndConcurrencyWorkloads,
  runWriteAndLifecycleWorkloads,
} from './stress-metrics/workloads-write.ts'

const OWNER: Principal = { subject: { id: 'stress-owner', name: 'Stress Owner' }, role: 'owner' }

function parseCli(): {
  scale: SeedScale
  keep: boolean
  out: string | undefined
  workspace: string | undefined
} {
  const { values } = parseArgs({
    options: {
      rows: { type: 'string' },
      'spend-rows': { type: 'string' },
      'snapshot-rows': { type: 'string' },
      'extra-models': { type: 'string' },
      metrics: { type: 'string' },
      widgets: { type: 'string' },
      workspace: { type: 'string' },
      out: { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
  })
  const eventRows = values.rows ? Number(values.rows) : DEFAULT_100X_SCALE.eventRows
  const scaleRatio = eventRows / DEFAULT_100X_SCALE.eventRows
  const scale: SeedScale = {
    eventRows,
    spendRows: values['spend-rows']
      ? Number(values['spend-rows'])
      : Math.max(10_000, Math.round(DEFAULT_100X_SCALE.spendRows * scaleRatio)),
    snapshotRows: values['snapshot-rows']
      ? Number(values['snapshot-rows'])
      : Math.max(10_000, Math.round(DEFAULT_100X_SCALE.snapshotRows * scaleRatio)),
    extraModels: values['extra-models'] ? Number(values['extra-models']) : DEFAULT_100X_SCALE.extraModels,
    targetMetrics: values.metrics ? Number(values.metrics) : DEFAULT_100X_SCALE.targetMetrics,
    denseWidgets: values.widgets ? Number(values.widgets) : DEFAULT_100X_SCALE.denseWidgets,
    extraDashboards: DEFAULT_100X_SCALE.extraDashboards,
  }
  return { scale, keep: values.keep, out: values.out, workspace: values.workspace }
}

async function openStressEngine(root: string): Promise<Engine> {
  return Engine.open({
    root,
    connectors: [],
    secrets: memorySecrets(),
    syncLineOfTheProcess: new SyncLine(4),
  })
}

async function main() {
  const { scale, keep, out, workspace } = parseCli()
  const root = workspace ? resolve(workspace) : await mkdtemp(join(tmpdir(), 'etlo-stress-backend-'))
  const memory = new PeakMemoryTracker()
  const measurements: BenchmarkMeasurement[] = []

  console.error(
    `[stress-backend] Seeding workspace at ${root} (events=${scale.eventRows.toLocaleString()}, spend=${scale.spendRows.toLocaleString()}, snapshots=${scale.snapshotRows.toLocaleString()}, models=${scale.extraModels + 4}, metrics=${scale.targetMetrics})...`,
  )
  const seeded = await seedStressWorkspace(root, scale)
  memory.record()
  console.error(
    `[stress-backend] Seeded in ${seeded.seedDuckDbMs}ms DuckDB + ${seeded.seedFilesMs}ms files. Opening engine & building models...`,
  )

  const initialEngine = await openStressEngine(root)
  const initialBuild = await measureOnce(async () => {
    await initialEngine.refresh()
    return initialEngine.modelStatuses(OWNER)
  })
  measurements.push({
    name: `initial buildModels (${seeded.modelCount} models, incl. 10M clustered + 10M unclustered)`,
    coldMs: initialBuild.ms,
    notes: `rebuilt=${initialBuild.value.filter((s) => s.rebuilt).length}, errors=${initialBuild.value.filter((s) => s.error !== null).length}`,
    memory: memory.record(),
  })
  await initialEngine.close()

  const reopen = await measureOnce(() => openStressEngine(root))
  const engine = reopen.value
  measurements.push({
    name: 'Engine.open cold restart (52 saved models, 204 metrics, 13M rows)',
    coldMs: reopen.ms,
    memory: memory.record(),
  })

  const capturedSql: { name: string; sql: string }[] = []
  try {
    console.error('[stress-backend] Running W1/W2 discovery workloads...')
    measurements.push(...(await runDiscoveryWorkloads(engine, OWNER, memory)))

    console.error('[stress-backend] Running W3 10M-row metric query matrix...')
    const queryRes = await runMetricQueryWorkloads(engine, OWNER, memory)
    measurements.push(...queryRes.measurements)
    capturedSql.push(...queryRes.capturedSql)

    console.error('[stress-backend] Running W4 Explore & per-leg Rows behind workloads...')
    const exploreRes = await runExploreWorkloads(engine, OWNER, memory)
    measurements.push(...exploreRes.measurements)
    capturedSql.push(...exploreRes.capturedSql)

    console.error('[stress-backend] Running W5 write, validation, saveModel & Value Changes workloads...')
    measurements.push(...(await runWriteAndLifecycleWorkloads(engine, OWNER, memory)))

    console.error('[stress-backend] Running W6/W7 HTTP dashboard stream & concurrent MCP bursts...')
    measurements.push(...(await runHttpAndConcurrencyWorkloads(engine, OWNER, memory)))
  } finally {
    await engine.close()
  }

  console.error('[stress-backend] Running DuckDB EXPLAIN ANALYZE on key compiled queries...')
  const explainReports = await runExplainAnalyzeSuite(join(root, 'warehouse.duckdb'), capturedSql)

  const report = {
    timestamp: new Date().toISOString(),
    seeded,
    memory: memory.summary(),
    measurements,
    explainReports,
  }

  const json = `${JSON.stringify(report, null, 2)}\n`
  if (out) {
    const outPath = resolve(out)
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, json, 'utf8')
    console.error(`[stress-backend] Wrote JSON report to ${outPath}`)
  }
  console.log(json)

  if (!keep && !workspace) {
    await rm(root, { recursive: true, force: true })
  }
}

await main()
