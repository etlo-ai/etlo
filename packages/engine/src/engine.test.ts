import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SyncLine } from './sync/sync-line.ts'
import {
  cleanup,
  demoEngine,
  openTestEngine,
  owner,
  recordingLogger,
  workspaceOf,
  onceForAllTests,
} from './testing/harness.ts'

afterEach(cleanup)

const sharedDemo = onceForAllTests(() => demoEngine())

describe('the limits the engine runs with', () => {
  test('are the warehouse’s and the sync service’s, logged once at start', async () => {
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({
      duckdb: { memoryLimit: '64MiB', threads: 2 },
      syncLineOfTheProcess: new SyncLine(3),
      log,
    })
    expect(await engine.limits(owner)).toEqual({ memoryLimit: '64.0 MiB', threads: 2, maxSyncs: 3 })
    const started = lines.filter((line) => line.message.startsWith('DuckDB runs with'))
    expect(started.map((line) => line.message)).toEqual([
      'DuckDB runs with 64.0 MiB of memory and 2 threads; up to 3 syncs at once (ETLO_MEMORY_LIMIT, ETLO_THREADS, ETLO_MAX_SYNCS)',
    ])
  })
})

describe('demo project', () => {
  test('syncs, builds models and serves a cached dashboard', async () => {
    const engine = await openTestEngine({ blank: false })
    const first = await engine.sync(owner, 'demo')
    expect(first.status).toBe('succeeded')
    expect(first.changedTables).toEqual(['demo.owner', 'demo.company', 'demo.deal'])

    const view = await engine.dashboard(owner, 'sales')
    for (const widget of view.widgets) {
      expect(widget.error).toBeNull()
      expect(widget.cached).toBe(true)
    }
    const openPipeline = view.widgets.find((w) => w.id === 'open_pipeline')!
    expect(openPipeline.result!.rows[0]!.value).toBeGreaterThan(0)
    expect(view.sources.map((s) => s.id)).toEqual(['demo'])
  })

  test("the overview names each dashboard's sources, the same ones its view reports", async () => {
    const engine = await sharedDemo()

    const overview = await engine.overview(owner)
    const sales = overview.dashboards.find((d) => d.id === 'sales')
    expect(sales).toBeDefined()
    const view = await engine.dashboard(owner, 'sales')
    expect(sales!.sources).toEqual(view.sources.map((s) => s.id))
    expect(sales!.sources).toEqual(['demo'])
  })

  test('a sync whose inclusive cursor re-reads unchanged records changes no revisions and recomputes nothing', async () => {
    const engine = await openTestEngine({ blank: false })
    await engine.sync(owner, 'demo')
    const before = await engine.overview(owner)
    const dashboardBefore = await engine.dashboard(owner, 'sales')

    const second = await engine.sync(owner, 'demo')
    expect(second.status).toBe('succeeded')
    expect(second.records).toBeGreaterThan(0)
    expect(second.changedTables).toEqual([])

    const after = await engine.overview(owner)
    const lastFinished = after.sources[0]!.lastRun!.finishedAt
    expect(after.sources[0]!.tables).toEqual(
      before.sources[0]!.tables.map((table) => ({ ...table, updatedAt: lastFinished })),
    )
    expect(after.models.every((m) => !m.rebuilt)).toBe(true)
    const dashboardAfter = await engine.dashboard(owner, 'sales')
    expect(dashboardAfter.widgets.map((w) => w.computedAt)).toEqual(
      dashboardBefore.widgets.map((w) => w.computedAt),
    )
  })

  test('editing a model file rebuilds it and invalidates dependent widgets', async () => {
    const engine = await demoEngine()
    const path = join(workspaceOf(engine).root, 'models', 'deals.sql')
    await writeFile(path, `select * from demo.deal where amount > 1e12`)

    const view = await engine.dashboard(owner, 'sales')
    const openPipeline = view.widgets.find((w) => w.id === 'open_pipeline')!
    expect(openPipeline.cached).toBe(false)
    expect(openPipeline.result!.rows[0]!.value).toBeNull()
  })
})

describe('reads', () => {
  test('queries are read-only', async () => {
    const engine = await sharedDemo()
    expect((await engine.query(owner, 'select count(*) as n from demo.deal')).rows[0]!.n).toBeGreaterThan(0)
    await expect(engine.query(owner, 'delete from demo.deal')).rejects.toThrow('Only SELECT')
    await expect(engine.query(owner, 'select 1; drop table demo.deal')).rejects.toThrow('Only SELECT')
    await expect(engine.query(owner, 'select 1; select 2')).rejects.toThrow('exactly one SELECT')
    await expect(
      engine.query(owner, `copy (select 1) to '${workspaceOf(engine).root}/x.csv'`),
    ).rejects.toThrow('Only SELECT')
    expect((await engine.query(owner, 'select count(*) as n from demo.deal')).rows[0]!.n).toBeGreaterThan(0)
  })

  test('query results are capped', async () => {
    const engine = await sharedDemo()
    const result = await engine.query(owner, 'select * from demo.deal', 10)
    expect(result.rows).toHaveLength(10)
    expect(result.truncated).toBe(true)
  })

  test('catalog lists source tables and models with columns', async () => {
    const engine = await sharedDemo()
    const catalog = await engine.catalog(owner)
    const deals = catalog.find((t) => t.table === 'demo.deal')!
    expect(deals.rows).toBeGreaterThan(0)
    expect(deals.columns).toContain('amount DOUBLE')
    expect(catalog.some((t) => t.table === 'models.monthly_revenue')).toBe(true)
    const internal = catalog.filter((t) => t.table.startsWith('_sync.') || t.table.startsWith('_sync_stage.'))
    expect(internal).toEqual([])
  })

  test('fresh demo workspace seeds project context, model metadata, single-model and cross-model derived metrics, and metric-backed sales widgets cleanly', async () => {
    const engine = await sharedDemo()

    const context = await engine.projectContext(owner)
    expect(context.kind).toBe('present')
    expect(context.markdown).toContain('Won revenue')

    const dealsChecks = await engine.modelChecks(owner, 'deals')
    expect(dealsChecks.timeColumn).toBe('closed_at')
    expect(dealsChecks.description).toBeTruthy()
    expect(Object.keys(dealsChecks.dimensions ?? {}).sort()).toEqual([
      'country',
      'industry',
      'owner',
      'stage',
      'team',
    ])

    const monthlyChecks = await engine.modelChecks(owner, 'monthly_revenue')
    expect(monthlyChecks.timeColumn).toBe('month')
    expect(monthlyChecks.description).toBeTruthy()

    const metrics = await engine.metricCatalog(owner)
    expect(metrics.unreadable).toEqual([])
    expect(metrics.metrics.map((m) => m.id)).toContain('won_revenue')
    expect(metrics.metrics.map((m) => m.id)).toContain('win_rate')
    expect(metrics.metrics.map((m) => m.id)).toContain('revenue_per_closed_deal')
    expect(metrics.leafModels.revenue_per_closed_deal).toEqual(['deals', 'monthly_revenue'])
    expect(metrics.readers.won_revenue).toEqual([
      { kind: 'dashboard', id: 'sales' },
      { kind: 'metric', id: 'revenue_per_closed_deal' },
    ])

    const sales = await engine.dashboard(owner, 'sales')
    expect(sales.widgets.filter((widget) => widget.error !== null)).toEqual([])
    const metricWidgets = sales.widgets.filter((widget) => widget.metricInfo !== undefined)
    expect(metricWidgets.length).toBeGreaterThanOrEqual(4)

    const exploredSingle = await engine.exploreMetric(owner, 'won_revenue', {})
    expect(exploredSingle.widget.error).toBeNull()
    expect(exploredSingle.widget.result?.rows.length).toBeGreaterThan(0)

    const exploredDerived = await engine.exploreMetric(owner, 'revenue_per_closed_deal', {})
    expect(exploredDerived.widget.error).toBeNull()
    expect(exploredDerived.widget.result?.rows.length).toBeGreaterThan(0)
    expect(exploredDerived.rowsLegs?.map((leg) => leg.id)).toEqual(['won_revenue', 'closed_deals'])
  })
})

describe('deleting', () => {
  test('an unknown dashboard says so', async () => {
    const engine = await openTestEngine()
    await expect(engine.deleteDashboard(owner, 'nope')).rejects.toThrow('Unknown dashboard "nope"')
  })
})
