import { stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Timezone } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import { CliProcesses } from './agent/sign-ins/processes.ts'
import { assertPermission, type Principal } from './auth/principal.ts'
import { ConnectorPids } from './connector-process/connector-pids.ts'
import { UnconfirmedHosts } from './connectors/host-binding.ts'
import { applyDashboardEdits as applyEdits, type DraftEdit } from './dashboards/draft-edits.ts'
import { isWidget } from './dashboards/layout.ts'
import type { QueryRewriteOptions, QueryRewriteVerification } from './dashboards/query-equivalence.ts'
import type { QueryProfileSummary } from './dashboards/query-profile.ts'
import type { SaveCost } from './dashboards/save-cost.ts'
import {
  lintDashboard as runLintDashboard,
  lintMetricDef as runLintMetricDef,
  lintModelSql as runLintModelSql,
  lintWidgetBlock as runLintWidgetBlock,
  type LintDashboardOptions,
  type LintModelSqlInput,
  type SqlLintEnv,
  type SqlLintWarning,
} from './dashboards/sql-lint/index.ts'
import { DuckDB, type DuckDBSettings, UnreadableWarehouseError } from './db/duckdb.ts'
import { MetaDatabase } from './db/meta/index.ts'
import {
  runExploreMetric,
  runExploreMetricRows,
  type MetricExploreInput,
  type MetricExploreResult,
  type MetricExploreRowsInput,
} from './engine-explore.ts'
import {
  runEngineMetricQuery,
  runEngineMetricQueryBatch,
  type MetricBatchItemResult,
  type MetricQueryResult,
} from './engine-metrics.ts'
import {
  createDashboardFolderChange,
  deleteDashboardFolderChange,
  moveDashboardToFolderChange,
  updateDashboardFolderChange,
} from './engine-dashboard-folders.ts'
import { saveProjectSettingsChange, type ProjectSettingsInput } from './engine-project-context.ts'
import { EngineProjectBase, undoPermission, undoTargetSchema } from './engine-project.ts'
import type { SaveModelBatchEntry } from './models/lifecycle.ts'
import {
  buildSqlLintEnv,
  runEngineLintAdHocSql,
  runEngineProfileSlowDashboardWidgets,
  runEngineProfileSql,
  runEngineVerifyQueryRewrite,
  type SqlDiagnosticsDeps,
  type StorageClusteringCache,
} from './engine-sql-diagnostics.ts'
import type { DeletionOptions } from './engine-sync.ts'
import type { EngineOptions, OpenedResources } from './engine-wiring.ts'
import type { MetricCatalog } from './metrics/index.ts'
import { systemClock } from './shared/clock.ts'
import { createLogger, type Logger } from './shared/log.ts'
import { projectTimezoneFor, systemTimezone } from './shared/machine-timezone.ts'
import { isDerivedMetric, type MetricDef, type MetricFiles, type MetricQueryInput } from './shared/metrics.ts'
import type { BlockDef, DashboardDef } from './shared/types.ts'
import { DuckDBDestination } from './sync/duckdb-destination.ts'
import { FS_ON_THE_THREAD_POOL, History, StaleHead, SYSTEM_AUTHOR } from './workspace/history.ts'
import { type ChangeOptions, HeldByAgentTurn } from './workspace/project-change.ts'
import { PROJECT_FILE } from './workspace/project-file.ts'
import { Workspace } from './workspace/workspace.ts'

export type { EngineOptions }
export {
  type AddFromCommunityInput,
  addFromCommunityInputSchema,
  type CreateSourceInput,
  createSourceInputSchema,
  draftInputSchema,
  editSourceInputSchema,
  fieldOptionsInputSchema,
  sourceHostsInputSchema,
} from './sources/lifecycle.ts'
export { HeldByAgentTurn, StaleHead, UnconfirmedHosts, undoPermission, undoTargetSchema }

const defaultLog = createLogger()

export class Engine extends EngineProjectBase {
  private static async openWorkspace(options: EngineOptions) {
    const workspace = new Workspace(options.root)
    if (options.statCoalesceMs) workspace.enableStatCoalescing(options.statCoalesceMs)
    const machineTimezone = projectTimezoneFor(options.machineTimezone ?? systemTimezone)
    await workspace.init(machineTimezone)
    return { workspace, machineTimezone }
  }

  static async open(options: EngineOptions) {
    const log = options.log ?? defaultLog
    const { workspace, machineTimezone } = await Engine.openWorkspace(options)
    const db = options.inMemory
      ? await DuckDB.open(':memory:', options.duckdb)
      : await Engine.openWarehouse(workspace, options.duckdb, log)
    let meta: MetaDatabase | undefined
    try {
      new ConnectorPids(workspace.connectorPidsPath).endLeftovers()
      if (options.cli) CliProcesses.endLeftovers(options.cli)
      const clock = options.clock ?? systemClock
      meta = MetaDatabase.open(options.inMemory ? ':memory:' : workspace.metadataPath, clock)
      if (!options.inMemory) await workspace.restrictDatabaseAccess()
      const interrupted = meta.syncRuns.interruptRunningRuns()
      const history = new History(workspace.root, options.historyFs ?? FS_ON_THE_THREAD_POOL)
      await history.init()
      await Engine.giveMachineTimezone(workspace, history, machineTimezone)
      const tables = meta.tables
      const resources: OpenedResources = {
        workspace,
        db,
        destination: new DuckDBDestination(
          db,
          {},
          clock,
          (table, delta) => tables.recordPendingDelta(table, delta),
          options.failpoints,
        ),
        meta,
        history,
        log,
        interrupted,
      }
      const engine = new Engine(resources, options)
      await db.sweepStagedModels()
      await engine.parts.projectClock.load()
      await engine.modelRuntime.loadSavedState()
      await engine.logLimits()
      await engine.browserHosts.forgetOrphanedTests(
        async (connector) => (await engine.connectors.findEntry(connector)) !== null,
      )
      return engine
    } catch (error) {
      await Promise.allSettled([db.close(), Promise.try(() => meta?.close())])
      throw error
    }
  }

  private static async giveMachineTimezone(workspace: Workspace, history: History, timezone: Timezone) {
    if ((await workspace.projectTimezone()).kind !== 'missing') return
    await history.commitChange(
      `Days now start at midnight in ${timezone}`,
      SYSTEM_AUTHOR,
      { paths: [PROJECT_FILE] },
      () => workspace.saveProjectTimezone(timezone),
    )
  }

  private static async openWarehouse(
    workspace: Workspace,
    settings: DuckDBSettings | undefined,
    log: Logger,
  ) {
    try {
      return await DuckDB.open(workspace.databasePath, settings)
    } catch (error) {
      if (!(error instanceof UnreadableWarehouseError)) throw error
      const aside = await workspace.setAsideDatabase()
      log.warn(
        `${error.message}; moved it to ${basename(aside)} and starting with an empty warehouse. Sources will resync.`,
      )
      return DuckDB.open(workspace.databasePath, settings)
    }
  }

  get root() {
    return this.workspace.root
  }

  async limits(principal: Principal) {
    assertPermission(principal, 'read')
    return this.resourceLimits()
  }

  async saveModels(
    principal: Principal,
    entries: readonly SaveModelBatchEntry[],
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return this.parts.models.saveBatch(entries, { by: principal.subject, changes })
  }

  async metricList(principal: Principal): Promise<MetricFiles> {
    assertPermission(principal, 'read')
    return this.parts.metrics.list()
  }

  async metricCatalog(principal: Principal): Promise<MetricCatalog> {
    assertPermission(principal, 'read')
    return this.parts.metrics.catalog()
  }

  async metric(principal: Principal, id: string): Promise<MetricDef> {
    assertPermission(principal, 'read')
    return this.parts.metrics.get(id)
  }

  async saveMetric(principal: Principal, input: unknown, { changes = this.direct }: ChangeOptions = {}) {
    assertPermission(principal, 'edit')
    const saved = await this.parts.metrics.save(input, { by: principal.subject, changes })
    this.parts.catalogPrewarmer.schedule()
    return saved
  }

  async deleteMetric(
    principal: Principal,
    id: string,
    { changes = this.direct, readers }: DeletionOptions = {},
  ) {
    assertPermission(principal, 'edit')
    const deleted = await this.parts.metrics.delete(id, { by: principal.subject, changes, readers })
    this.parts.catalogPrewarmer.schedule()
    return deleted
  }

  async metricReaders(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    return this.parts.metrics.readersOf(id)
  }

  async queryMetric(
    principal: Principal,
    input: MetricQueryInput,
    options: { signal?: AbortSignal; now?: Date } = {},
  ): Promise<MetricQueryResult> {
    assertPermission(principal, 'read')
    return runEngineMetricQuery(this, this.parts, principal, input, options)
  }

  async queryMetricBatch(
    principal: Principal,
    inputs: readonly MetricQueryInput[],
    options: { signal?: AbortSignal; now?: Date } = {},
  ): Promise<{ results: MetricBatchItemResult[] }> {
    assertPermission(principal, 'read')
    return runEngineMetricQueryBatch(this, this.parts, principal, inputs, options)
  }

  async exploreMetric(
    principal: Principal,
    id: string,
    input: MetricExploreInput,
  ): Promise<MetricExploreResult> {
    assertPermission(principal, 'read')
    const { metric, context } = await this.parts.metrics.getUnmaskedWithContext(id)
    return runExploreMetric(this.dashboardRuntime, metric, input, this.parts.maskAll, context)
  }

  async exploreMetricRows(principal: Principal, id: string, input: MetricExploreRowsInput) {
    assertPermission(principal, 'read')
    const { metric, context } = await this.parts.metrics.getUnmaskedWithContext(id)
    const { today, weekStart } = this.parts.projectClock.moment()
    return runExploreMetricRows(
      this.db,
      this.modelRuntime,
      this.dashboardRuntime,
      metric,
      today,
      input,
      this.parts.maskAll,
      context,
      weekStart,
    )
  }

  private readonly storageClusteringCache: StorageClusteringCache = new Map()

  private sqlDiagnosticsDeps(): SqlDiagnosticsDeps {
    const { lineage, revisions, projectClock, maskAll } = this.parts
    return {
      db: this.db,
      meta: this.meta,
      workspace: this.workspace,
      lineage,
      revisions,
      projectClock,
      storageCache: this.storageClusteringCache,
      maskAll,
    }
  }

  private sqlLintEnv(): SqlLintEnv {
    return buildSqlLintEnv(this.sqlDiagnosticsDeps())
  }

  async lintModelSql(principal: Principal, input: LintModelSqlInput): Promise<SqlLintWarning[]> {
    assertPermission(principal, 'read')
    return runLintModelSql(this.sqlLintEnv(), input)
  }

  async applyDashboardEdits(principal: Principal, id: string, edits: readonly DraftEdit[]) {
    assertPermission(principal, 'edit')
    const current = await this.dashboardDefinition(principal, id)
    if (!current) {
      const known = (await this.dashboardList(principal)).map((d) => d.id).join(', ') || 'none'
      throw new Error(`Unknown dashboard "${id}". Dashboards: ${known}`)
    }
    return applyEdits(current, id, edits)
  }

  async lintDashboard(
    principal: Principal,
    dashboard: DashboardDef,
    options?: LintDashboardOptions,
  ): Promise<SqlLintWarning[]> {
    assertPermission(principal, 'read')
    return runLintDashboard(this.sqlLintEnv(), dashboard, options)
  }

  async modelBuildTimings(principal: Principal): Promise<ReadonlyMap<string, number>> {
    assertPermission(principal, 'read')
    const records = this.meta.models.all()
    const timings = new Map<string, number>()
    for (const record of records) {
      if (record.error === null) timings.set(record.name, record.durationMs)
    }
    return timings
  }

  async dashboardWidgetTimings(
    principal: Principal,
    dashboardId: string,
  ): Promise<ReadonlyMap<string, number>> {
    assertPermission(principal, 'read')
    return this.meta.widgetCache.dashboardWidgetDurations(dashboardId)
  }

  async lintWidgetBlock(
    principal: Principal,
    dashboard: DashboardDef,
    block: BlockDef,
  ): Promise<SqlLintWarning[]> {
    assertPermission(principal, 'read')
    return runLintWidgetBlock(this.sqlLintEnv(), dashboard, block)
  }

  async lintDraftBlock(
    principal: Principal,
    dashboardId: string,
    blockId: string,
  ): Promise<SqlLintWarning[]> {
    assertPermission(principal, 'edit')
    const definition = await this.draftLifecycle.definition(principal.subject.id, dashboardId)
    const target = definition.blocks.find((candidate) => candidate.id === blockId)
    if (!target || !isWidget(target)) return []
    return runLintWidgetBlock(this.sqlLintEnv(), definition, target, { checkExplore: true })
  }

  async lintDraftDashboard(principal: Principal, dashboardId: string): Promise<SqlLintWarning[]> {
    assertPermission(principal, 'edit')
    const definition = await this.draftLifecycle.definition(principal.subject.id, dashboardId)
    return runLintDashboard(this.sqlLintEnv(), definition)
  }

  async lintAdHocSql(principal: Principal, sql: string): Promise<SqlLintWarning[]> {
    assertPermission(principal, 'read')
    return runEngineLintAdHocSql(this.sqlDiagnosticsDeps(), sql)
  }

  async lintMetricDef(principal: Principal, metric: MetricDef): Promise<SqlLintWarning[]> {
    assertPermission(principal, 'read')
    if (isDerivedMetric(metric)) return []
    return runLintMetricDef(this.sqlLintEnv(), metric)
  }

  async profileSql(
    principal: Principal,
    sql: string,
    timeoutMs?: number,
  ): Promise<QueryProfileSummary | null> {
    assertPermission(principal, 'read')
    return runEngineProfileSql(this.sqlDiagnosticsDeps(), sql, timeoutMs)
  }

  async profileSlowDashboardWidgets(
    principal: Principal,
    dashboard: DashboardDef,
    cost: SaveCost,
  ): Promise<{ widgetId: string; profile: QueryProfileSummary }[]> {
    assertPermission(principal, 'read')
    return runEngineProfileSlowDashboardWidgets(this.sqlDiagnosticsDeps(), dashboard, cost)
  }

  async verifyQueryRewrite(
    principal: Principal,
    originalSql: string,
    candidateSql: string,
    options?: QueryRewriteOptions,
  ): Promise<QueryRewriteVerification> {
    assertPermission(principal, 'read')
    return runEngineVerifyQueryRewrite(this.sqlDiagnosticsDeps(), originalSql, candidateSql, options)
  }

  async projectSettings(principal: Principal) {
    assertPermission(principal, 'read')
    return this.workspace.projectSettings()
  }

  async setProjectSettings(
    principal: Principal,
    input: ProjectSettingsInput,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return saveProjectSettingsChange(
      this.workspace,
      () => this.parts.projectClock.load(),
      this.parts.rebuildAfterCommit,
      changes,
      principal.subject,
      input,
    )
  }

  async renameDashboard(
    principal: Principal,
    id: string,
    title: string,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return this.parts.dashboards.rename(id, title, { by: principal.subject, changes })
  }

  async duplicateDashboard(principal: Principal, id: string, { changes = this.direct }: ChangeOptions = {}) {
    assertPermission(principal, 'edit')
    return this.parts.dashboards.duplicate(id, { by: principal.subject, changes })
  }

  async dashboardFolderList(principal: Principal) {
    assertPermission(principal, 'read')
    return this.workspace.dashboardFolders()
  }

  async createDashboardFolder(
    principal: Principal,
    input: { name: string; color?: string; dashboardId?: string },
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return createDashboardFolderChange(this.workspace, changes, principal.subject, input)
  }

  async updateDashboardFolder(
    principal: Principal,
    id: string,
    patch: { name?: string; color?: string | null },
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return updateDashboardFolderChange(this.workspace, changes, principal.subject, id, patch)
  }

  async deleteDashboardFolder(
    principal: Principal,
    id: string,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return deleteDashboardFolderChange(this.workspace, changes, principal.subject, id)
  }

  async moveDashboardToFolder(
    principal: Principal,
    dashboardId: string,
    folderId: string | null,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return moveDashboardToFolderChange(this.workspace, changes, principal.subject, dashboardId, folderId)
  }

  async storageStats(principal: Principal) {
    assertPermission(principal, 'manage')
    const fileSize = async (name: string) =>
      stat(join(this.workspace.root, name)).then(
        (info) => info.size,
        () => 0,
      )
    const [usage, warehouseFileBytes, metaBytes] = await Promise.all([
      this.db.storageUsage(),
      fileSize('warehouse.duckdb'),
      fileSize('meta.sqlite'),
    ])
    const widgetCache = this.meta.widgetCache.stats()
    return {
      warehouse: {
        fileBytes: warehouseFileBytes || usage.totalBytes,
        usedBytes: usage.usedBytes,
        freeBytes: usage.freeBytes,
        freeRatio: usage.freeRatio,
      },
      metaBytes,
      widgetCache,
    }
  }

  async compactWarehouse(principal: Principal) {
    assertPermission(principal, 'manage')
    if (this.parts.catchUp.isRunning || this.syncs.hasRunningSyncs || this.dashboardRuntime.isBusy) {
      return { status: 'skipped' as const, reason: 'busy' as const }
    }
    return this.db.compact({ force: true, onlyWhenIdle: true })
  }

  async clearWidgetCache(principal: Principal) {
    assertPermission(principal, 'manage')
    const cleared = this.meta.widgetCache.clearAll()
    return { cleared }
  }

  private async resourceLimits() {
    const warehouse = await this.db.limits()
    return { ...warehouse, maxSyncs: this.syncs.maxSyncs }
  }

  private async logLimits() {
    const { memoryLimit, threads, maxSyncs } = await this.resourceLimits()
    this.parts.log.info(
      `DuckDB runs with ${memoryLimit} of memory and ${threads} threads; up to ${maxSyncs} syncs at once (ETLO_MEMORY_LIMIT, ETLO_THREADS, ETLO_MAX_SYNCS)`,
    )
  }

  async reportHttpError(routeLabel: string, status: number, error: unknown): Promise<string> {
    const raw = errorMessage(error)
    let masked: string
    try {
      masked = await this.parts.maskHttpError(raw)
    } catch {
      this.parts.log.warn(
        `${routeLabel} (${status}): error message withheld because reading workspace secrets failed; check permissions on sources/ and connectors/`,
      )
      return 'Request failed; check the engine log for details.'
    }
    if (status >= 500) this.parts.log.error(`${routeLabel} (${status}): ${masked}`)
    else this.parts.log.debug(`${routeLabel} (${status}): ${masked}`)
    return masked
  }

  async close() {
    await this.stopWork()
    await this.closeStores()
  }

  private async stopWork() {
    this.parts.catchUp.stop()
    await this.syncs.close()
    await this.parts.launcher.close()
    await this.parts.inspections.close()
    await this.parts.signIns?.close()
    await this.dashboardRuntime.close()
    await this.parts.catalogPrewarmer.close()
    await this.parts.rollups.close()
    await this.parts.catchUp.waitForAll()
    this.parts.idleGc.close()
    await this.parts.compactor.close()
    await this.history.close()
  }

  private async closeStores() {
    const closed = await Promise.allSettled([this.db.close(), Promise.try(() => this.meta.close())])
    const failed = closed.find((result) => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}
