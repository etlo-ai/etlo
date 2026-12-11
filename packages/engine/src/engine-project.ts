import { errorMessage } from '@etlo/connector-sdk'
import { z } from 'zod'
import { assertPermission, type Principal } from './auth/principal.ts'
import {
  openDashboardStream,
  resolveDashboardDependencyMeta,
  type DashboardStreamOptions,
} from './engine-dashboard-stream.ts'
import type { DraftEdit } from './dashboards/draft-edits.ts'
import type { ExploreInput, ExploreResult } from './dashboards/explore-result.ts'
import { runExploreRows, runExploreWidget, type ExploreRowsInput } from './engine-explore.ts'
import { type FilterValues, readFilterValues } from './dashboards/filters.ts'
import { isWidget } from './dashboards/layout.ts'
import type { DashboardEdit } from './dashboards/lifecycle.ts'
import { checkLiveValues, type UnresolvedWritten } from './dashboards/live-values.ts'
import { maskedErrors, maskedProblems } from './dashboards/masked-errors.ts'
import { compiledWidgetSql, readSingleWidget } from './dashboards/widget-read.ts'
import type { TableColumn, TableColumnMisfits } from './db/meta/index.ts'
import { type DeletionOptions, EngineSyncBase } from './engine-sync.ts'
import { ProjectLineage } from './lineage/project-lineage.ts'
import type { QueryColumnLineage } from './lineage/types.ts'
import { buildChecksDetail, maskedModelRepairMessage } from './models/checks-detail.ts'
import type { UpstreamSyncOutcome } from './models/repair.ts'
import * as browse from './query/browse.ts'
import type { BrowseInput } from './query/browse.ts'
import { checkWarehouseReadOnlySelect } from './query/read-only-select.ts'
import { maskTextSafe } from './shared/masking.ts'
import type { ModelChecksDetail } from './shared/model-checks.ts'
import type { DashboardDef } from './shared/types.ts'
import type { UnreadableDashboard } from './workspace/dashboard-file.ts'
import type { ChangeOptions } from './workspace/project-change.ts'
import { maskHistoryDiff } from './engine-masking.ts'
import {
  maskProjectContext,
  saveMaskedProjectContext,
  saveProjectTimezoneChange,
} from './engine-project-context.ts'
import { type SaveModelSidecarInput, unknownIdError } from './workspace/workspace.ts'

export interface SaveModelOptions extends ChangeOptions, SaveModelSidecarInput {}

type InPlaceEditOptions = ChangeOptions & Pick<DashboardEdit, 'ifMatch'>

interface ReadOnlyQueryOptions {
  maxRows: number
  signal: AbortSignal
}

export const undoTargetSchema = z.union([z.object({ id: z.string() }), z.object({ turnId: z.string() })])

export function undoPermission(paths: string[]) {
  return paths.some((p) => p.startsWith('sources/') || p.startsWith('connectors/')) ? 'manage' : 'edit'
}

export class EngineProjectBase extends EngineSyncBase {
  async catalog(principal: Principal, options?: { profiles?: boolean }) {
    assertPermission(principal, 'read')
    await this.parts.catchUp.waitForInterrupted()
    const { maskAll: mask, maskAllFingerprint: maskFingerprint } = this.parts
    return browse.catalog(
      this.db,
      this.meta,
      options?.profiles ? { profiles: { mask, maskFingerprint } } : undefined,
    )
  }

  async schema(principal: Principal) {
    assertPermission(principal, 'read')
    await this.parts.catchUp.waitForInterrupted()
    return browse.schema(this.db)
  }

  async query(principal: Principal, sql: string, maxRows = 100) {
    assertPermission(principal, 'read')
    await this.waitForSqlSources(sql)
    await checkWarehouseReadOnlySelect(this.db, sql, this.parts.maskAll)
    return this.maskErrors(() => this.db.select(sql, maxRows))
  }

  async readOnlyQuery(principal: Principal, sql: string, { maxRows, signal }: ReadOnlyQueryOptions) {
    assertPermission(principal, 'read')
    await this.waitForSqlSources(sql)
    const { warehouseTables, parsed, tables } = await checkWarehouseReadOnlySelect(
      this.db,
      sql,
      this.parts.maskAll,
    )
    const reads = ProjectLineage.queryReads(parsed.statements, warehouseTables, tables)
    return this.maskErrors(async () => ({
      ...(await this.db.select(sql, maxRows, undefined, signal)),
      tables,
      reads,
    }))
  }

  private async maskErrors<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      const message = await maskTextSafe(errorMessage(error), this.parts.maskAll, 'Query failed.')
      throw new Error(message, { cause: error })
    }
  }

  async tableRows(principal: Principal, table: string, input: BrowseInput = {}) {
    assertPermission(principal, 'read')
    await this.waitForTable(table)
    return browse.tableRows(this.db, table, input)
  }

  async lineage(principal: Principal, table: string, column?: string) {
    assertPermission(principal, 'read')
    return this.parts.lineage.lineage(table, column)
  }

  async projectLineage(principal: Principal) {
    assertPermission(principal, 'read')
    return this.parts.lineage.ofEveryTable()
  }

  async queryUpstream(principal: Principal, reads: QueryColumnLineage) {
    assertPermission(principal, 'read')
    return this.parts.lineage.upstreamOfQuery(reads)
  }

  async widgetUpstream(principal: Principal, dashboardId: string, widgetId: string, tablesRead: string[]) {
    assertPermission(principal, 'read')
    return this.parts.lineage.upstreamOfWidget(dashboardId, widgetId, tablesRead)
  }

  async runSql(principal: Principal, sql: string, input: BrowseInput = {}) {
    assertPermission(principal, 'read')
    await this.waitForSqlSources(sql)
    await checkWarehouseReadOnlySelect(this.db, sql, this.parts.maskAll)
    const { timezone } = this.parts.projectClock.moment()
    return this.maskErrors(async () =>
      this.parts.sqlCache.run(this.db, sql, input, await this.parts.revisions.all(), timezone),
    )
  }

  async misfitCounts(principal: Principal, columns: readonly TableColumn[]): Promise<TableColumnMisfits[]> {
    assertPermission(principal, 'read')
    return this.meta.misfitCounts.of(columns)
  }

  private async waitForTable(table: string) {
    if (!this.parts.catchUp.hasPendingSources) return
    const dot = table.indexOf('.')
    if (dot < 1) return
    await this.parts.catchUp.waitForSource(table.slice(0, dot))
  }

  private async waitForSqlSources(sql: string) {
    if (!this.parts.catchUp.hasPendingSources) return
    const lower = sql.toLowerCase()
    for (const sourceId of this.parts.catchUp.pendingSources()) {
      if (lower.includes(sourceId.toLowerCase())) await this.parts.catchUp.waitForSource(sourceId)
    }
  }

  async modelList(principal: Principal) {
    assertPermission(principal, 'read')
    return this.workspace.models()
  }

  async modelStatuses(principal: Principal) {
    assertPermission(principal, 'read')
    return maskedErrors(await this.modelRuntime.currentStatuses(), this.parts.mask)
  }

  async saveModel(
    principal: Principal,
    name: string,
    sql: string,
    { changes = this.direct, ...sidecar }: SaveModelOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return this.parts.models.save(name, sql, { by: principal.subject, changes, ...sidecar })
  }

  async modelChecks(principal: Principal, name: string): Promise<ModelChecksDetail> {
    assertPermission(principal, 'read')
    const file = await this.requireModelFile(name)
    await this.modelRuntime.currentStatuses()
    const run = this.meta.modelChecks.of(name)
    return buildChecksDetail(file, run, this.parts.mask)
  }

  async allModelChecks(principal: Principal): Promise<ModelChecksDetail[]> {
    assertPermission(principal, 'read')
    const files = await this.workspace.modelFiles()
    await this.modelRuntime.currentStatuses()
    const runs = new Map(this.meta.modelChecks.all().map((run) => [run.model, run]))
    return Promise.all(files.map((file) => buildChecksDetail(file, runs.get(file.name), this.parts.mask)))
  }

  async modelRepairRequest(principal: Principal, name: string): Promise<{ message: string }> {
    assertPermission(principal, 'edit')
    const file = await this.requireModelFile(name)
    const statuses = await this.modelRuntime.currentStatuses()
    const status = statuses.find((candidate) => candidate.name === name)
    const run = this.meta.modelChecks.of(name)
    const detail = await buildChecksDetail(file, run, this.parts.mask)
    const upstreamSyncs = await this.upstreamSyncOutcomes(name)
    const message = await maskedModelRepairMessage({
      name,
      detail,
      buildError: status?.error ?? null,
      statusHeldLive: status?.heldLive ?? false,
      upstreamSyncs,
      mask: this.parts.mask,
    })
    return { message }
  }

  private async upstreamSyncOutcomes(modelName: string): Promise<UpstreamSyncOutcome[]> {
    const sourceIds = this.dashboardRuntime.upstreamSources([`models.${modelName}`])
    if (sourceIds.length === 0) return []
    const sources = await this.workspace.sources().catch(() => [])
    const names = new Map(sources.map((source) => [source.id, source.name]))
    return Promise.all(
      sourceIds.sort().map(async (sourceId) => ({
        sourceId,
        sourceName: names.get(sourceId) ?? sourceId,
        runs: await this.syncs.finishedRuns(sourceId, 3),
      })),
    )
  }

  private async requireModelFile(name: string) {
    const file = await this.workspace.modelFile(name)
    if (file) return file
    const models = await this.workspace.models()
    throw unknownIdError(
      'model',
      name,
      models.map((candidate) => candidate.name),
    )
  }

  async deleteModel(
    principal: Principal,
    name: string,
    { changes = this.direct, readers }: DeletionOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return this.parts.models.delete(name, { by: principal.subject, changes, readers })
  }

  async projectTimezone(principal: Principal) {
    assertPermission(principal, 'read')
    return this.workspace.projectTimezone()
  }

  async projectContext(principal: Principal) {
    assertPermission(principal, 'read')
    return maskProjectContext(await this.workspace.projectContext(), this.parts.maskHttpError)
  }

  async saveProjectContext(
    principal: Principal,
    markdown: string,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return saveMaskedProjectContext(
      this.workspace,
      this.parts.maskHttpError,
      changes,
      principal.subject,
      markdown,
    )
  }

  async setProjectTimezone(
    principal: Principal,
    name: string,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'edit')
    return saveProjectTimezoneChange(
      this.workspace,
      this.parts.rebuildAfterCommit,
      changes,
      principal.subject,
      name,
    )
  }

  async dashboardList(principal: Principal) {
    assertPermission(principal, 'read')
    return this.workspace.dashboards()
  }

  async dashboardDefinition(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    return this.workspace.dashboard(id)
  }

  async dashboard(principal: Principal, id: string, filterValues?: FilterValues) {
    assertPermission(principal, 'read')
    const [head, dashboard] = await Promise.all([this.history.head(), this.requireDashboard(id)])
    const { values, problems } = readFilterValues(dashboard.filters ?? [], filterValues)
    const read = await this.dashboardRuntime.readDashboardWithRowsBehind(dashboard, values)
    const { timezone } = this.parts.projectClock.timezone
    const [widgets, filterProblems, depMeta] = await Promise.all([
      maskedErrors(read.widgets, this.parts.maskAll),
      maskedProblems(problems, this.parts.maskAll),
      resolveDashboardDependencyMeta(this.modelRuntime, this.syncs, read.dependencies),
    ])
    return {
      dashboard,
      widgets,
      filterProblems,
      filterCapabilities: read.filterCapabilities,
      ...depMeta,
      head,
      timezone,
    }
  }

  async streamDashboard(principal: Principal, id: string, options: DashboardStreamOptions = {}) {
    assertPermission(principal, 'read')
    const [head, dashboard] = await Promise.all([this.history.head(), this.requireDashboard(id)])
    return openDashboardStream(
      {
        head,
        dashboard,
        modelRuntime: this.modelRuntime,
        dashboardRuntime: this.dashboardRuntime,
        syncs: this.syncs,
        projectClock: this.parts.projectClock,
        mask: this.parts.maskAll,
        verifyMaskReadable: this.parts.verifyMaskReadable,
      },
      options,
    )
  }

  async dashboardLiveValues(principal: Principal, id: string) {
    const read = await this.dashboard(principal, id)
    const written = read.dashboard.blocks.filter((block) => !isWidget(block)).map((block) => block.id)
    const options = { mask: this.parts.mask, written, unresolvedWritten: 'report' as const }
    const { liveValues, unresolved } = await checkLiveValues(read.dashboard, read.widgets, options)
    return { ...read, liveValues, unresolved }
  }

  async widgetRead(principal: Principal, dashboardId: string, widgetId: string, given: FilterValues) {
    assertPermission(principal, 'read')
    const { today, weekStart } = this.parts.projectClock.moment()
    const { timezone } = this.parts.projectClock.timezone
    return readSingleWidget(
      this.dashboardRuntime,
      await this.requireDashboard(dashboardId),
      widgetId,
      given,
      today,
      timezone,
      this.parts.maskAll,
      weekStart,
    )
  }

  async filterOptions(principal: Principal, id: string, filterValues?: FilterValues) {
    assertPermission(principal, 'read')
    const raw = await this.dashboardRuntime.filterOptions(await this.requireDashboard(id), filterValues)
    const entries = Object.entries(raw)
    const masked = await maskedErrors(
      entries.map(([, entry]) => entry),
      this.parts.maskAll,
    )
    return Object.fromEntries(entries.map(([key, entry], i) => [key, masked[i] ?? entry]))
  }

  async widgetSql(principal: Principal, dashboardId: string, widgetId: string, values?: FilterValues) {
    assertPermission(principal, 'read')
    const dashboard = await this.requireDashboard(dashboardId)
    const metrics = await this.dashboardRuntime.metricContextForDashboard(dashboard)
    const { today, weekStart } = this.parts.projectClock.moment()
    return compiledWidgetSql(dashboard, widgetId, values, today, this.parts.maskAll, metrics, weekStart)
  }

  async explore(principal: Principal, dashboardId: string, input: ExploreInput): Promise<ExploreResult> {
    assertPermission(principal, 'read')
    return runExploreWidget(
      this.dashboardRuntime,
      await this.requireDashboard(dashboardId),
      input,
      this.parts.maskAll,
    )
  }

  async exploreRows(principal: Principal, dashboardId: string, input: ExploreRowsInput) {
    assertPermission(principal, 'read')
    const dashboard = await this.requireDashboard(dashboardId)
    const { today, weekStart } = this.parts.projectClock.moment()
    return runExploreRows(
      this.db,
      this.modelRuntime,
      this.dashboardRuntime,
      dashboard,
      today,
      input,
      this.parts.maskAll,
      weekStart,
    )
  }

  async saveDashboard(
    principal: Principal,
    dashboard: DashboardDef,
    {
      changes = this.direct,
      unresolvedWritten = 'report',
    }: ChangeOptions & { unresolvedWritten?: UnresolvedWritten } = {},
  ) {
    assertPermission(principal, 'edit')
    return this.parts.dashboards.save(dashboard, { by: principal.subject, changes, unresolvedWritten })
  }

  async deleteDashboard(principal: Principal, id: string, { changes = this.direct }: ChangeOptions = {}) {
    assertPermission(principal, 'edit')
    return this.parts.dashboards.delete(id, { by: principal.subject, changes })
  }

  async editTextBlock(
    principal: Principal,
    dashboardId: string,
    blockId: string,
    input: { markdown: string },
    { ifMatch, changes = this.direct }: InPlaceEditOptions = {},
  ) {
    assertPermission(principal, 'edit')
    const context = { by: principal.subject, changes, ifMatch }
    return this.parts.dashboards.editText(dashboardId, blockId, input.markdown, context)
  }

  async dashboardDraft(principal: Principal, id: string, filterValues?: FilterValues) {
    assertPermission(principal, 'edit')
    const view = await this.draftLifecycle.read(principal.subject.id, id, filterValues)
    const dependencies = await this.dashboardRuntime.dashboardDependencies(view.dashboard)
    return { ...view, ...(await resolveDashboardDependencyMeta(this.modelRuntime, this.syncs, dependencies)) }
  }

  async replaceDashboardDraft(
    principal: Principal,
    id: string,
    definition: unknown,
    { ifMatch }: Pick<DashboardEdit, 'ifMatch'> = {},
  ) {
    assertPermission(principal, 'edit')
    return this.draftLifecycle.replace(principal.subject.id, id, definition, ifMatch)
  }

  async editDashboardDraft(
    principal: Principal,
    id: string,
    edit: DraftEdit,
    { turnId, unresolvedWritten = 'report' }: { turnId?: string; unresolvedWritten?: UnresolvedWritten } = {},
  ) {
    assertPermission(principal, 'edit')
    return this.draftLifecycle.edit(principal.subject.id, id, edit, { turnId, unresolvedWritten })
  }

  async saveDashboardDraft(principal: Principal, id: string, { changes = this.direct }: ChangeOptions = {}) {
    assertPermission(principal, 'edit')
    return this.draftLifecycle.save(id, { by: principal.subject, changes })
  }

  async discardDashboardDraft(principal: Principal, id: string) {
    assertPermission(principal, 'edit')
    await this.draftLifecycle.discard(principal.subject.id, id)
    return { ok: true as const }
  }

  async historyEntries(principal: Principal) {
    assertPermission(principal, 'read')
    return this.history.timeline(100)
  }

  async keptValueChanges(principal: Principal, turnId: string) {
    assertPermission(principal, 'read')
    return this.turns.turnValueChanges(turnId)
  }

  async historyDiff(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    return maskHistoryDiff(await this.history.diff(id), this.parts.maskAll)
  }

  async undo(principal: Principal, target: z.infer<typeof undoTargetSchema>) {
    assertPermission(principal, 'edit')
    const id = 'id' in target ? target.id : await this.turnCommit(target.turnId)
    const paths = await this.history.changedPaths(id)
    assertPermission(principal, undoPermission(paths))
    const result = await this.direct.undo(id, principal.subject)
    this.workspace.invalidateCaches()
    this.parts.metrics.invalidateCache()
    await this.parts.rebuildAfterCommit(`Undid ${result.undone}`)
    return result
  }

  private async turnCommit(turnId: string) {
    const entries = await this.history.log(500)
    const entry = entries.find((candidate) => candidate.turnId === turnId)
    if (!entry) throw new Error('That turn made no changes')
    return entry.id
  }

  async overview(principal: Principal) {
    assertPermission(principal, 'read')
    const models = await this.modelRuntime.currentStatuses()
    const [sources, files, knownTables, dashboardFolders] = await Promise.all([
      this.syncs.statuses(),
      this.workspace.dashboardFiles(),
      this.dashboardRuntime.knownTables(),
      this.workspace.dashboardFolders(),
    ])
    const sourcesByDashboard = await this.dashboardRuntime.dashboardSourcesById(files.dashboards, knownTables)
    const summaries = files.dashboards.map((dashboard) => ({
      id: dashboard.id,
      title: dashboard.title,
      sources: sourcesByDashboard.get(dashboard.id) ?? [],
      problem: null as string | null,
    }))
    return {
      workspace: this.workspace.root,
      sources,
      dashboards: [...summaries, ...files.unreadable.map(unreadableSummary)],
      dashboardFolders,
      models,
      browserHost: this.browserHosts.connected,
    }
  }
}

function unreadableSummary({ id, problem }: UnreadableDashboard) {
  return { id, title: id, sources: [] as string[], problem: problem as string | null }
}
