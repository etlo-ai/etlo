import type { Day, Weekday } from '@etlo/calendar'
import type { MetaDatabase } from '../db/meta/index.ts'
import type { Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { ModelStatus } from '../models/model-builder.ts'
import type { ModelRuntime, ProjectCatchUp } from '../models/model-runtime.ts'
import type { RunClock } from '../shared/clock.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import { isMetricWidget, type DashboardDef, type EngineEvent, type WidgetDef } from '../shared/types.ts'
import type { ProjectClock } from '../workspace/project-clock.ts'
import type { Workspace } from '../workspace/workspace.ts'
import type { ModelDefinition } from './change-causes.ts'
import {
  collectDashboardSourcesById,
  resolveDashboardDependencies,
  resolveStandaloneFilterOptions,
  snapshotAllDashboards,
  upstreamSourcesOf,
} from './dashboard-deps.ts'
import { DashboardPrewarmer, DEFAULT_PREWARM_DELAY_MS, prewarmTargetKey } from './dashboard-prewarm.ts'
import { type DashboardStreamTailFrame, planDashboardStream } from './dashboard-stream.ts'
import { cachedWidgets, checkDashboard, computeWidgets, type CheckDashboardOptions } from './dashboards.ts'
import { exploreWidget, type ExploreInput } from './explore-result.ts'
import { dashboardFilterCapabilities } from './filter-capabilities.ts'
import { cachedFilterOptions, filterOptions } from './filter-options.ts'
import { normalizeFilterValues, type FilterValues } from './filters.ts'
import { queryBlocks } from './layout.ts'
import type { MetricResolutionContext } from '../metrics/index.ts'
import type { ProjectSnapshot, TableSnapshot } from './value-changes.ts'
import { RowsBehindCache, withRowsBehind } from './rows-behind/index.ts'
import {
  applyKnownToSnapshot,
  canCacheFrame0,
  dashboardObjectId,
  DashboardStreamCache,
  hasHourlyWidget,
} from './stream-plan-cache.ts'
import { type ForgetTarget, WidgetCache, type WidgetScope } from './widgets.ts'

export type SnapshotTaken = { kind: 'taken'; snapshot: ProjectSnapshot } | { kind: 'engine-closing' }

export interface DashboardRuntimeOptions {
  workspace: Workspace
  db: Warehouse
  meta: MetaDatabase
  revisions: Revisions
  projectClock: ProjectClock
  models: ModelRuntime
  mask: MaskSecrets
  emit: (event: EngineEvent) => void
  catchUp: ProjectCatchUp
  loadMetrics: () => Promise<MetricResolutionContext>
  prewarmDelayMs?: number | null
}

export class DashboardRuntime {
  private closing = false
  private readonly computing = new Set<Promise<ProjectSnapshot>>()
  private readonly workspace: Workspace
  private readonly db: Warehouse
  private readonly meta: MetaDatabase
  private readonly revisions: Revisions
  private readonly clock: RunClock
  private readonly models: ModelRuntime
  private readonly mask: MaskSecrets
  private readonly cache: WidgetCache
  readonly streamCache = new DashboardStreamCache()
  private readonly rowsBehindCache = new RowsBehindCache()
  private readonly emit: (event: EngineEvent) => void
  private readonly catchUp: ProjectCatchUp
  private readonly loadMetrics: () => Promise<MetricResolutionContext>
  private readonly prewarmer: DashboardPrewarmer

  constructor(options: DashboardRuntimeOptions) {
    this.workspace = options.workspace
    this.db = options.db
    this.meta = options.meta
    this.revisions = options.revisions
    this.clock = options.projectClock.moment
    this.models = options.models
    this.mask = options.mask
    this.cache = new WidgetCache(options.db, options.meta.widgetCache, () => options.projectClock.localTime)
    this.emit = options.emit
    this.catchUp = options.catchUp
    this.loadMetrics = options.loadMetrics
    this.prewarmer = new DashboardPrewarmer({
      db: this.db,
      cache: this.cache,
      streamCache: this.streamCache,
      revisions: this.revisions,
      clock: this.clock,
      models: this.models,
      metricContextForDashboard: (dashboard) => this.metricContextForDashboard(dashboard),
      streamSnapshotKey: (dashboard, values, tag) => this.streamSnapshotKey(dashboard, values, tag),
      isBusy: () => this.isBusy,
      isClosing: () => this.closing,
      delayMs: options.prewarmDelayMs === undefined ? DEFAULT_PREWARM_DELAY_MS : options.prewarmDelayMs,
    })
  }

  metricContext(): Promise<MetricResolutionContext> {
    return this.loadMetrics()
  }

  metricContextForDashboard(dashboard: DashboardDef): Promise<MetricResolutionContext | undefined> {
    if (!queryBlocks(dashboard).some(isMetricWidget)) return Promise.resolve(undefined)
    return this.metricContext()
  }

  metricContextForWidget(widget: WidgetDef): Promise<MetricResolutionContext | undefined> {
    if (!isMetricWidget(widget)) return Promise.resolve(undefined)
    return this.metricContext()
  }

  get isBusy(): boolean {
    return this.models.isBusy || this.computing.size > 0
  }

  async catchUpRefresh(changedTables: string[], onModelsBuilt: () => void): Promise<void> {
    const statuses = await this.models.buildModels()
    onModelsBuilt()
    const rebuilt = statuses.filter((status) => status.rebuilt).map((status) => `models.${status.name}`)
    if (changedTables.length === 0 && rebuilt.length === 0) return
    const taken = await this.everyWidgetWhileOpen(statuses)
    if (taken.kind === 'engine-closing' || this.closing) return
    this.emit({ type: 'data-changed', tables: [...new Set([...changedTables, ...rebuilt])] })
  }

  async refresh(changedTables: readonly string[] = []): Promise<SnapshotTaken> {
    return this.refreshAfterBuild(await this.models.buildModels('retry'), changedTables)
  }

  async refreshIfModelsRebuilt(): Promise<SnapshotTaken | null> {
    const statuses = await this.models.buildModels('retry')
    if (!statuses.some((status) => status.rebuilt)) return null
    return this.refreshAfterBuild(statuses)
  }

  async refreshAfterBuild(
    statuses: ModelStatus[],
    changedTables: readonly string[] = [],
  ): Promise<SnapshotTaken> {
    const taken = await this.everyWidgetWhileOpen(statuses)
    if (taken.kind === 'engine-closing' || this.closing) return { kind: 'engine-closing' }
    const rebuilt = statuses.filter((status) => status.rebuilt).map((status) => `models.${status.name}`)
    const tables = [...new Set([...changedTables, ...rebuilt])]
    if (tables.length > 0) this.emit({ type: 'data-changed', tables })
    return taken
  }

  async snapshot(before?: ProjectSnapshot, changedPaths?: readonly string[]): Promise<SnapshotTaken> {
    return this.everyWidgetWhileOpen(await this.models.buildModels(), before, changedPaths)
  }

  private async everyWidgetWhileOpen(
    statuses: ModelStatus[],
    before?: ProjectSnapshot,
    changedPaths?: readonly string[],
  ): Promise<SnapshotTaken> {
    this.prewarmer.cancel()
    if (this.closing) return { kind: 'engine-closing' }
    const computing = this.everyWidget(statuses, before, changedPaths)
    this.computing.add(computing)
    try {
      const snapshot = await computing
      return this.closing ? { kind: 'engine-closing' } : { kind: 'taken', snapshot }
    } finally {
      this.computing.delete(computing)
    }
  }

  private async everyWidget(
    statuses: ModelStatus[],
    before?: ProjectSnapshot,
    changedPaths?: readonly string[],
  ): Promise<ProjectSnapshot> {
    const [tables, dashboards] = await Promise.all([this.tables(), this.workspace.dashboards()])
    const metrics = dashboards.some((dashboard) => queryBlocks(dashboard).some(isMetricWidget))
      ? await this.metricContext()
      : undefined
    return snapshotAllDashboards({
      cache: this.cache,
      revisions: this.revisions,
      clock: this.clock,
      dashboards,
      tables,
      statuses,
      lastBuild: this.models.statuses,
      metrics,
      before,
      changedPaths,
      isClosing: () => this.closing,
      loadModelFiles: () => this.workspace.modelFiles(),
    })
  }

  async modelDefinitions(): Promise<ModelDefinition[]> {
    const dependencies = new Map(this.models.statuses.map((status) => [status.name, status.dependencies]))
    const models = await this.workspace.models()
    return models.map((model) => ({ ...model, dependencies: dependencies.get(model.name) ?? [] }))
  }

  async tables(): Promise<TableSnapshot[]> {
    const tables = this.meta.tables.tables()
    return tables.map((table) => ({
      table: table.name,
      revision: table.revision,
      fingerprint: table.fingerprint,
      rows: table.rowCount,
    }))
  }

  private async readDashboardState(dashboard: DashboardDef, values?: FilterValues, scope?: WidgetScope) {
    this.prewarmer.cancel(prewarmTargetKey(dashboard.id, values ?? {}))
    const settled = this.models.settledStateWhenBusy()
    if (settled !== null) {
      const metrics = await this.metricContextForDashboard(dashboard)
      const hit = await cachedWidgets(
        this.cache,
        settled.revisions,
        this.clock,
        dashboard,
        values,
        scope,
        metrics,
      )
      if (hit !== null) {
        return {
          results: hit,
          revisions: settled.revisions,
          fingerprints: settled.fingerprints,
          metrics,
        }
      }
    }
    await this.catchUp.waitForInterrupted()
    await this.models.buildModels()
    const [{ revisions, fingerprints }, metrics] = await Promise.all([
      this.revisions.snapshot(),
      this.metricContextForDashboard(dashboard),
    ])
    const results = await computeWidgets(
      this.cache,
      { all: () => Promise.resolve(revisions) },
      this.clock,
      dashboard,
      values,
      scope,
      metrics,
    )
    return { results, revisions, fingerprints, metrics }
  }

  async readDashboard(dashboard: DashboardDef, values?: FilterValues, scope?: WidgetScope) {
    return (await this.readDashboardState(dashboard, values, scope)).results
  }

  async widgets(dashboard: DashboardDef, values?: FilterValues, scope?: WidgetScope) {
    await this.catchUp.waitForInterrupted()
    const metrics = await this.metricContextForDashboard(dashboard)
    return computeWidgets(this.cache, this.revisions, this.clock, dashboard, values, scope, metrics)
  }

  async readDashboardWithRowsBehind(dashboard: DashboardDef, values: FilterValues) {
    const { results, revisions, fingerprints, metrics } = await this.readDashboardState(dashboard, values)
    const [widgets, dependencies] = await Promise.all([
      withRowsBehind(this.db, dashboard, values, this.clock().today, results, fingerprints, metrics),
      resolveDashboardDependencies(
        this.db,
        this.models.statuses,
        dashboard,
        [...revisions.keys()],
        async () => metrics?.metricsById ?? new Map(),
      ),
    ])
    this.prewarmer.schedule(dashboard, values, this.mask)
    return { widgets, dependencies, filterCapabilities: dashboardFilterCapabilities(dashboard) }
  }

  private async streamSnapshotKey(
    dashboard: DashboardDef,
    values: FilterValues,
    stateTag: string,
  ): Promise<string> {
    const moment = this.clock()
    const hasMetrics = queryBlocks(dashboard).some(isMetricWidget)
    const [metricsStamp, modelsStamp] = await Promise.all([
      hasMetrics ? this.workspace.metricsStamp() : Promise.resolve(''),
      this.workspace.modelsStamp(),
    ])
    const hour = hasHourlyWidget(dashboard) ? moment.now.toISOString().slice(0, 13) : ''
    return [
      dashboard.id,
      dashboardObjectId(dashboard),
      stateTag,
      this.meta.widgetCache.version,
      metricsStamp,
      modelsStamp,
      moment.today,
      moment.timezone,
      moment.weekStart,
      hour,
      JSON.stringify(values),
    ].join('\0')
  }

  private streamPlanFromSnapshot(
    snapshot: ReturnType<DashboardStreamCache['getSnapshot']>,
    known: Readonly<Record<string, string>>,
  ) {
    if (!snapshot) return null
    const { widgets, unchanged, cacheKeys } = applyKnownToSnapshot(snapshot, known)
    return {
      widgets,
      unchanged,
      cacheKeys,
      pendingCount: 0,
      dependencies: snapshot.dependencies,
      snapshotKey: snapshot.snapshotKey,
      stream: async (onFrame: (frame: { type: 'done' }) => void, signal?: AbortSignal) => {
        if (!signal?.aborted) onFrame({ type: 'done' })
      },
    }
  }

  private cacheFrame0IfComplete(
    snapshotKey: string,
    plan: Awaited<ReturnType<typeof planDashboardStream>>,
    dependencies: Awaited<ReturnType<typeof resolveDashboardDependencies>>,
    known: Readonly<Record<string, string>>,
  ): string | null {
    if (plan.pendingCount !== 0 || Object.keys(known).length > 0 || !canCacheFrame0(plan.widgets)) {
      return null
    }
    this.streamCache.setSnapshot(snapshotKey, {
      snapshotKey,
      widgets: plan.widgets,
      cacheKeys: plan.cacheKeys,
      dependencies,
    })
    return snapshotKey
  }

  private async planSettledStream(
    settled: NonNullable<ReturnType<ModelRuntime['settledStateWhenBusy']>>,
    dashboard: DashboardDef,
    values: FilterValues,
    priority: readonly string[],
    known: Readonly<Record<string, string>>,
    mask: MaskSecrets,
  ) {
    const settledKey = await this.streamSnapshotKey(dashboard, values, `settled:${this.revisions.version}`)
    const cachedSettled = this.streamPlanFromSnapshot(this.streamCache.getSnapshot(settledKey), known)
    if (cachedSettled !== null) return cachedSettled
    const metrics = await this.metricContextForDashboard(dashboard)
    const context = {
      db: this.db,
      cache: this.cache,
      clock: this.clock,
      mask,
      fingerprints: settled.fingerprints,
      metrics,
    }
    const plan = await planDashboardStream(context, dashboard, values, settled.revisions, priority, known)
    if (plan.pendingCount !== 0) return null
    const dependencies = await resolveDashboardDependencies(
      this.db,
      this.models.statuses,
      dashboard,
      [...settled.revisions.keys()],
      async () => metrics?.metricsById ?? new Map(),
    )
    const snapshotKey = this.cacheFrame0IfComplete(settledKey, plan, dependencies, known)
    return { ...plan, dependencies, snapshotKey }
  }

  async planDashboardStream(
    dashboard: DashboardDef,
    values: FilterValues,
    priority: readonly string[],
    known: Readonly<Record<string, string>>,
    mask: MaskSecrets,
  ) {
    this.prewarmer.cancel(prewarmTargetKey(dashboard.id, values))
    const settled = this.models.settledStateWhenBusy()
    if (settled !== null) {
      const fromSettled = await this.planSettledStream(settled, dashboard, values, priority, known, mask)
      if (fromSettled !== null) return fromSettled
    }
    await this.catchUp.waitForInterrupted()
    await this.models.buildModels()
    const liveKey = await this.streamSnapshotKey(dashboard, values, `live:${this.revisions.version}`)
    const cachedLive = this.streamPlanFromSnapshot(this.streamCache.getSnapshot(liveKey), known)
    if (cachedLive !== null) {
      this.prewarmer.schedule(dashboard, values, mask)
      return cachedLive
    }
    const [{ revisions, fingerprints }, metrics] = await Promise.all([
      this.revisions.snapshot(),
      this.metricContextForDashboard(dashboard),
    ])
    const context = { db: this.db, cache: this.cache, clock: this.clock, mask, fingerprints, metrics }
    const [plan, dependencies] = await Promise.all([
      planDashboardStream(context, dashboard, values, revisions, priority, known),
      resolveDashboardDependencies(
        this.db,
        this.models.statuses,
        dashboard,
        [...revisions.keys()],
        async () => metrics?.metricsById ?? new Map(),
      ),
    ])
    const snapshotKey = this.cacheFrame0IfComplete(liveKey, plan, dependencies, known)
    if (plan.pendingCount === 0) {
      this.prewarmer.schedule(dashboard, values, mask)
      return { ...plan, dependencies, snapshotKey }
    }
    const baseStream = plan.stream
    return {
      ...plan,
      dependencies,
      snapshotKey,
      stream: async (onFrame: (frame: DashboardStreamTailFrame) => void, signal?: AbortSignal) => {
        await baseStream(onFrame, signal)
        if (!signal?.aborted) this.prewarmer.schedule(dashboard, values, mask)
      },
    }
  }

  async exploreWidget(
    dashboard: DashboardDef,
    widget: WidgetDef,
    input: ExploreInput,
    providedMetrics?: MetricResolutionContext,
  ) {
    this.prewarmer.cancel()
    const settled = this.models.settledStateWhenBusy()
    if (settled === null) {
      await this.catchUp.waitForInterrupted()
      await this.models.buildModels()
    }
    const metrics = providedMetrics ?? (await this.metricContextForWidget(widget))
    const revisions = settled !== null ? { all: () => Promise.resolve(settled.revisions) } : this.revisions
    return exploreWidget(
      {
        db: this.db,
        cache: this.cache,
        revisions,
        clock: this.clock,
        metrics,
        mask: this.mask,
      },
      dashboard,
      widget,
      input,
    )
  }

  async checkDashboard(dashboard: DashboardDef, options?: CheckDashboardOptions) {
    await this.catchUp.waitForInterrupted()
    const metrics = await this.metricContextForDashboard(dashboard)
    return checkDashboard(
      {
        db: this.db,
        cache: this.cache,
        revisions: this.revisions,
        clock: this.clock,
        metrics,
      },
      dashboard,
      options,
    )
  }

  forgetWidgets(target: ForgetTarget) {
    this.prewarmer.cancel()
    this.streamCache.clear()
    return this.cache.forget(target)
  }

  async filterOptions(dashboard: DashboardDef, values?: FilterValues) {
    const normalized = normalizeFilterValues(dashboard.filters ?? [], values)
    const settled = this.models.settledStateWhenBusy()
    if (settled !== null) {
      const hit = await cachedFilterOptions(this.cache, settled.revisions, this.clock, dashboard, normalized)
      if (hit !== null) return hit
    }
    await this.catchUp.waitForInterrupted()
    return filterOptions(this.cache, this.revisions, this.clock, dashboard, normalized)
  }

  async standaloneFilterOptions(
    dashboard: DashboardDef,
    dependencies: readonly string[],
    maxRows = 500,
  ): Promise<DashboardDef> {
    const revisions = await this.revisions.all()
    const { timezone } = this.clock()
    return resolveStandaloneFilterOptions(this.cache, dashboard, dependencies, revisions, timezone, maxRows)
  }

  async browseRowsBehind<T>(
    input: { sql: string; params: Record<string, string | number | boolean>; browse: unknown },
    today: Day,
    execute: () => Promise<T>,
    weekStart?: Weekday,
    settledRevisions?: ReadonlyMap<string, number>,
  ): Promise<T> {
    const revisions = settledRevisions ?? (await this.revisions.all())
    return this.rowsBehindCache.run(
      this.db,
      input,
      {
        today,
        timezone: this.clock().timezone,
        weekStart,
        revisions,
      },
      execute,
    )
  }

  async knownTables() {
    const revisions = await this.revisions.all()
    return [...revisions.keys()]
  }

  async dashboardDependencies(dashboard: DashboardDef) {
    const knownTables = await this.knownTables()
    return resolveDashboardDependencies(
      this.db,
      this.models.statuses,
      dashboard,
      knownTables,
      async () => (await this.metricContext()).metricsById,
    )
  }

  dashboardSourcesById(dashboards: readonly DashboardDef[], knownTables: string[]) {
    return collectDashboardSourcesById(this.db, this.models.statuses, dashboards, knownTables, () =>
      this.workspace.metrics(),
    )
  }

  upstreamSources(tables: readonly string[]) {
    return upstreamSourcesOf(this.models.statuses, tables)
  }

  async close() {
    this.closing = true
    await this.prewarmer.close()
    await this.models.close()
    await Promise.allSettled(this.computing)
  }
}
