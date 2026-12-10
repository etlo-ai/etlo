import type { Day, Timezone } from '@etlo/calendar'
import type { Revisions } from '../db/revisions.ts'
import { astTableDependencies } from '../db/sql-ast.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { ModelStatus } from '../models/model-builder.ts'
import type { RunClock, RunMoment } from '../shared/clock.ts'
import { isDerivedMetric, leafModelsOfMetric, type MetricDef } from '../shared/metrics.ts'
import type { ModelChecksSnapshot } from '../shared/model-checks.ts'
import type { WidgetTime } from '../shared/timings.ts'
import { isMetricWidget, widgetMetricIds, type DashboardDef, type WidgetDef } from '../shared/types.ts'
import { computeKeyedWidgets } from './dashboards.ts'
import { compileWidgetForAnalysis } from './compile/index.ts'
import { compileSqlForAnalysis } from './filters.ts'
import { queryBlocks } from './layout.ts'
import type { MetricResolutionContext } from '../metrics/index.ts'
import { widgetTimes } from './save-cost.ts'
import type { ProjectSnapshot, TableSnapshot, WidgetOutcome, WidgetSnapshot } from './value-changes.ts'
import { pairKey } from './widget-pair.ts'
import type { KeyedWidget, WidgetCache, WidgetResult } from './widgets.ts'

function collectMetricWidgetTables(
  metricWidgets: readonly WidgetDef[],
  metricsById: ReadonlyMap<string, MetricDef>,
  knownByLower: ReadonlyMap<string, string>,
  tables: Set<string>,
) {
  for (const block of metricWidgets) {
    for (const metricId of widgetMetricIds(block)) {
      const metric = metricsById.get(metricId)
      if (!metric) continue
      for (const model of leafModelsOfMetric(metric, metricsById)) {
        const matched = knownByLower.get(`models.${model.toLowerCase()}`)
        if (matched !== undefined) tables.add(matched)
      }
    }
  }
}

function sqlQueriesForAnalysis(dashboard: DashboardDef, blocks: readonly WidgetDef[]): string[] {
  return [
    ...blocks
      .filter((block) => !isMetricWidget(block))
      .map((block) => compileWidgetForAnalysis(block, dashboard.filters))
      .filter((sql) => sql !== ''),
    ...(dashboard.filters ?? []).flatMap((filter) =>
      typeof filter.options === 'string' ? [compileSqlForAnalysis(filter.options, dashboard.filters)] : [],
    ),
  ]
}

interface DashboardDependencySet {
  tables: string[]
  models: string[]
  sources: string[]
}

async function collectDashboardTables(
  db: Warehouse,
  dashboard: DashboardDef,
  knownTables: string[],
  loadMetricsById: () => Promise<ReadonlyMap<string, MetricDef>>,
): Promise<string[]> {
  const blocks = queryBlocks(dashboard)
  const knownByLower = new Map(knownTables.map((table) => [table.toLowerCase(), table]))
  const tables = new Set<string>()
  const metricWidgets = blocks.filter(isMetricWidget)
  const sqlQueries = sqlQueriesForAnalysis(dashboard, blocks)
  const [metricsById, perQuery] = await Promise.all([
    metricWidgets.length > 0
      ? loadMetricsById()
      : Promise.resolve<ReadonlyMap<string, MetricDef> | null>(null),
    Promise.all(sqlQueries.map((sql) => astTableDependencies(db, sql, knownTables))),
  ])
  if (metricsById !== null) collectMetricWidgetTables(metricWidgets, metricsById, knownByLower, tables)
  for (const deps of perQuery) {
    for (const table of deps) tables.add(table)
  }
  return [...tables].sort()
}

export async function collectDashboardSourcesById(
  db: Warehouse,
  modelStatuses: readonly ModelStatus[],
  dashboards: readonly DashboardDef[],
  knownTables: string[],
  loadMetrics: () => Promise<readonly MetricDef[]>,
): Promise<Map<string, string[]>> {
  const needsMetrics = dashboards.some((dashboard) => queryBlocks(dashboard).some(isMetricWidget))
  const metricsList = needsMetrics ? await loadMetrics() : []
  const metricsById = new Map(metricsList.map((metric) => [metric.id, metric]))
  const getMetrics = async () => metricsById
  const entries = await Promise.all(
    dashboards.map(async (dashboard) => {
      const tables = await collectDashboardTables(db, dashboard, knownTables, getMetrics)
      return [dashboard.id, upstreamSourcesOf(modelStatuses, tables)] as const
    }),
  )
  return new Map(entries)
}

export async function resolveDashboardDependencies(
  db: Warehouse,
  modelStatuses: readonly ModelStatus[],
  dashboard: DashboardDef,
  knownTables: string[],
  loadMetricsById: () => Promise<ReadonlyMap<string, MetricDef>>,
): Promise<DashboardDependencySet> {
  const knownSet = new Set(knownTables)
  const allKnown = new Set(knownTables)
  for (const status of modelStatuses) allKnown.add(`models.${status.name}`)
  const referenced = await collectDashboardTables(db, dashboard, [...allKnown], loadMetricsById)
  const tables = referenced.filter((table) => knownSet.has(table))
  return {
    tables,
    models: upstreamModelsFrom(modelStatuses, referenced),
    sources: upstreamSourcesOf(modelStatuses, tables),
  }
}

export function upstreamSourcesOf(statuses: readonly ModelStatus[], tables: readonly string[]): string[] {
  const deps = new Map(statuses.map((status) => [`models.${status.name}`, status.dependencies]))
  const sources = new Set<string>()
  const seen = new Set<string>()
  function visit(table: string) {
    if (seen.has(table)) return
    seen.add(table)
    const dot = table.indexOf('.')
    const schema = dot === -1 ? table : table.slice(0, dot)
    if (schema === 'models') deps.get(table)?.forEach(visit)
    else sources.add(schema)
  }
  tables.forEach(visit)
  return [...sources]
}

function upstreamModelsFrom(statuses: readonly ModelStatus[], tables: readonly string[]): string[] {
  const deps = new Map(statuses.map((status) => [`models.${status.name}`, status.dependencies]))
  const models = new Set<string>()
  const seen = new Set<string>()
  function visit(table: string) {
    if (seen.has(table)) return
    seen.add(table)
    if (!table.startsWith('models.')) return
    models.add(table.slice('models.'.length))
    deps.get(table)?.forEach(visit)
  }
  tables.forEach(visit)
  return [...models].sort()
}

export async function resolveStandaloneFilterOptions(
  cache: WidgetCache,
  dashboard: DashboardDef,
  dependencies: readonly string[],
  revisions: ReadonlyMap<string, number>,
  timezone: Timezone,
  maxRows = 500,
): Promise<DashboardDef> {
  const filters = dashboard.filters
  if (!filters || filters.length === 0) return dashboard
  const resolved = await Promise.all(
    filters.map(async (filter) => {
      if (filter.type !== 'select' || typeof filter.options !== 'string') return filter
      try {
        const outcome = await cache.filterOptions({
          dashboardId: dashboard.id,
          filterId: filter.id,
          sql: filter.options,
          revisions,
          timezone,
          dependencies,
          maxRows,
        })
        if (!outcome.ok) return { ...filter, options: [] }
        const values = outcome.result.rows
          .map((row) => row.value)
          .filter((value): value is string | number | boolean => value !== null && value !== undefined)
          .map((value) => String(value))
        return { ...filter, options: values }
      } catch {
        return { ...filter, options: [] }
      }
    }),
  )
  return { ...dashboard, filters: resolved }
}

interface ParsedChangedPaths {
  dashboards: Set<string>
  metrics: Set<string>
  models: Set<string>
}

function addScopedPath(path: string, parsed: ParsedChangedPaths): boolean {
  if (path.endsWith('.json')) {
    if (path.startsWith('dashboards/')) {
      parsed.dashboards.add(path.slice('dashboards/'.length, -'.json'.length))
      return true
    }
    if (path.startsWith('metrics/')) {
      parsed.metrics.add(path.slice('metrics/'.length, -'.json'.length))
      return true
    }
    if (path.startsWith('models/')) {
      parsed.models.add(path.slice('models/'.length, -'.json'.length))
      return true
    }
    return false
  }
  if (path.startsWith('models/') && path.endsWith('.sql')) {
    parsed.models.add(path.slice('models/'.length, -'.sql'.length))
    return true
  }
  return false
}

function parseScopedPaths(paths: readonly string[]): ParsedChangedPaths | null {
  if (paths.length === 0) return null
  const parsed: ParsedChangedPaths = { dashboards: new Set(), metrics: new Set(), models: new Set() }
  for (const path of paths) {
    if (!addScopedPath(path, parsed)) return null
  }
  return parsed
}

function expandDownstreamTables(changed: Set<string>, statuses: readonly ModelStatus[]) {
  let grew = true
  while (grew) {
    grew = false
    for (const status of statuses) {
      const table = `models.${status.name}`
      if (changed.has(table)) continue
      if (status.dependencies.some((dep) => changed.has(dep))) {
        changed.add(table)
        grew = true
      }
    }
  }
}

function collectChangedTables(
  before: readonly TableSnapshot[],
  after: readonly TableSnapshot[],
  changedModels: ReadonlySet<string>,
  statuses: readonly ModelStatus[],
): Set<string> {
  const beforeByName = new Map(before.map((t) => [t.table, t]))
  const afterNames = new Set(after.map((t) => t.table))
  const changed = new Set<string>()
  for (const t of after) {
    const prev = beforeByName.get(t.table)
    if (!prev || prev.revision !== t.revision || prev.fingerprint !== t.fingerprint) changed.add(t.table)
  }
  for (const prev of before) {
    if (!afterNames.has(prev.table)) changed.add(prev.table)
  }
  for (const model of changedModels) changed.add(`models.${model}`)
  expandDownstreamTables(changed, statuses)
  return changed
}

function collectAffectedMetrics(
  changedMetrics: ReadonlySet<string>,
  changedTables: ReadonlySet<string>,
  metricsById: ReadonlyMap<string, MetricDef> | undefined,
): Set<string> {
  const affected = new Set(changedMetrics)
  if (!metricsById) return affected
  for (const metric of metricsById.values()) {
    for (const leaf of leafModelsOfMetric(metric, metricsById)) {
      if (changedTables.has(`models.${leaf}`)) affected.add(metric.id)
    }
  }
  let grew = true
  while (grew) {
    grew = false
    for (const metric of metricsById.values()) {
      if (affected.has(metric.id) || !isDerivedMetric(metric)) continue
      if (Object.values(metric.metrics).some((dep) => affected.has(dep))) {
        affected.add(metric.id)
        grew = true
      }
    }
  }
  return affected
}

function hasAny<K>(map: ReadonlyMap<K, unknown> | undefined, targets: ReadonlySet<K>): boolean {
  if (!map || targets.size === 0) return false
  for (const key of map.keys()) {
    if (targets.has(key)) return true
  }
  return false
}

function hashDashboards(dashboards: readonly DashboardDef[]): Map<string, string> {
  return new Map(dashboards.map((dashboard) => [dashboard.id, JSON.stringify(dashboard)]))
}

function clockBucketChanged(previous: string | null, moment: RunMoment): boolean {
  if (previous === null) return false
  const current = previous.includes('/')
    ? `${moment.now.toISOString().slice(0, 13)}/${moment.today}`
    : moment.today
  return previous !== current
}

interface WidgetEvalContext {
  moment: RunMoment
  dayChanged: boolean
  changedTables: ReadonlySet<string>
  changedModels: ReadonlySet<string>
  affectedMetrics: ReadonlySet<string>
}

function keyMovedByClock(
  key: Extract<WidgetSnapshot['key'], { kind: 'compiled' }>,
  ctx: WidgetEvalContext,
): boolean {
  if (key.timezone !== ctx.moment.timezone) return true
  if (clockBucketChanged(key.clockBucket, ctx.moment)) return true
  return ctx.dayChanged && key.filterBounds.size > 0
}

function widgetNeedsEval(
  widget: WidgetDef,
  prev: WidgetSnapshot | undefined,
  ctx: WidgetEvalContext,
): boolean {
  if (!prev || prev.outcome.kind === 'error' || prev.key.kind !== 'compiled') return true
  if (keyMovedByClock(prev.key, ctx)) return true
  if (hasAny(prev.key.tables, ctx.changedTables)) return true
  if (hasAny(prev.key.metricSnapshots, ctx.affectedMetrics)) return true
  if (hasAny(prev.key.modelMetadataSnapshots, ctx.changedModels)) return true
  return widgetMetricIds(widget).some((id) => ctx.affectedMetrics.has(id))
}

interface SnapshotScopeInput {
  before: ProjectSnapshot
  changedPaths: readonly string[]
  dashboards: readonly DashboardDef[]
  dashboardHashes: ReadonlyMap<string, string>
  tables: readonly TableSnapshot[]
  statuses: readonly ModelStatus[]
  moment: RunMoment
  metricsById: ReadonlyMap<string, MetricDef> | undefined
}

interface SnapshotScopePlan {
  beforeByPair: Map<string, WidgetSnapshot>
  evalByDashboard: Map<string, Set<string>>
}

function planScopedSnapshot(input: SnapshotScopeInput): SnapshotScopePlan | null {
  const parsed = parseScopedPaths(input.changedPaths)
  if (!parsed) return null
  const changedTables = collectChangedTables(input.before.tables, input.tables, parsed.models, input.statuses)
  const affectedMetrics = collectAffectedMetrics(parsed.metrics, changedTables, input.metricsById)
  const beforeByPair = new Map(input.before.widgets.map((widget) => [pairKey(widget), widget]))
  const evalCtx: WidgetEvalContext = {
    moment: input.moment,
    dayChanged: input.before.takenDay !== undefined && input.before.takenDay !== input.moment.today,
    changedTables,
    changedModels: parsed.models,
    affectedMetrics,
  }
  const evalByDashboard = new Map<string, Set<string>>()
  for (const dashboard of input.dashboards) {
    const blocks = queryBlocks(dashboard)
    const savedElsewhere =
      input.before.dashboardHashes?.get(dashboard.id) !== input.dashboardHashes.get(dashboard.id)
    if (parsed.dashboards.has(dashboard.id) || savedElsewhere) {
      evalByDashboard.set(dashboard.id, new Set(blocks.map((block) => block.id)))
      continue
    }
    const ids = new Set<string>()
    for (const widget of blocks) {
      const prev = beforeByPair.get(pairKey({ dashboard, widget }))
      if (widgetNeedsEval(widget, prev, evalCtx)) ids.add(widget.id)
    }
    evalByDashboard.set(dashboard.id, ids)
  }
  return { beforeByPair, evalByDashboard }
}

function snapshotOutcome(computed: WidgetResult): WidgetOutcome {
  if (computed.result) return { kind: 'result', result: computed.result }
  return { kind: 'error', error: computed.error ?? 'Widget failed without a message' }
}

function mergeDashboardWidgetSnapshots(
  dashboard: DashboardDef,
  results: readonly KeyedWidget[],
  scoped: SnapshotScopePlan | null,
): WidgetSnapshot[] {
  const evaluated = new Map(results.map((entry) => [entry.widget.id, entry]))
  const snapshots: WidgetSnapshot[] = []
  for (const block of queryBlocks(dashboard)) {
    const entry = evaluated.get(block.id)
    if (!entry) {
      const prev = scoped?.beforeByPair.get(pairKey({ dashboard, widget: block }))
      if (prev) snapshots.push(prev)
      continue
    }
    const title = entry.widget.resolved?.title ?? (block.title !== '' ? block.title : entry.widget.id)
    snapshots.push({
      dashboard: { id: dashboard.id, title: dashboard.title },
      widget: { id: entry.widget.id, title },
      outcome: snapshotOutcome(entry.widget),
      key: entry.key,
    })
  }
  return snapshots
}

function assembleProjectSnapshot(input: {
  widgets: WidgetSnapshot[]
  times: WidgetTime[]
  tables: TableSnapshot[]
  statuses: readonly ModelStatus[]
  lastBuild: readonly ModelStatus[]
  modelFiles: readonly { name: string; sql: string; sidecar: ModelChecksSnapshot['sidecar'] }[]
  takenDay: Day
  dashboardHashes: ReadonlyMap<string, string>
}): ProjectSnapshot {
  const dependencies = new Map(input.lastBuild.map((status) => [status.name, status.dependencies]))
  return {
    widgets: input.widgets,
    models: input.statuses.map((status) => ({ name: status.name, error: status.error })),
    tables: input.tables,
    modelDefinitions: input.modelFiles.map((file) => ({
      name: file.name,
      sql: file.sql,
      dependencies: dependencies.get(file.name) ?? [],
    })),
    modelChecks: input.modelFiles.map((file) => ({ model: file.name, sidecar: file.sidecar })),
    timings: {
      models: input.statuses.map((status) => ({ name: status.name, build: status.build })),
      widgets: input.times,
    },
    takenDay: input.takenDay,
    dashboardHashes: input.dashboardHashes,
  }
}

export async function snapshotAllDashboards(input: {
  cache: WidgetCache
  revisions: Revisions
  clock: RunClock
  dashboards: readonly DashboardDef[]
  tables: TableSnapshot[]
  statuses: readonly ModelStatus[]
  lastBuild: readonly ModelStatus[]
  metrics: MetricResolutionContext | undefined
  before: ProjectSnapshot | undefined
  changedPaths: readonly string[] | undefined
  isClosing: () => boolean
  loadModelFiles: () => Promise<
    readonly { name: string; sql: string; sidecar: ModelChecksSnapshot['sidecar'] }[]
  >
}): Promise<ProjectSnapshot> {
  const dashboardHashes = hashDashboards(input.dashboards)
  const moment = input.clock()
  const scoped =
    input.before && input.changedPaths
      ? planScopedSnapshot({
          before: input.before,
          changedPaths: input.changedPaths,
          dashboards: input.dashboards,
          dashboardHashes,
          tables: input.tables,
          statuses: input.statuses,
          moment,
          metricsById: input.metrics?.metricsById,
        })
      : null
  const revisions = await input.revisions.all()
  const revisionSource = { all: () => Promise.resolve(revisions) }
  const perDashboard = await Promise.all(
    input.dashboards.map(async (dashboard) => {
      if (input.isClosing()) return null
      const toEval = scoped?.evalByDashboard.get(dashboard.id)
      const results =
        toEval?.size === 0
          ? []
          : await computeKeyedWidgets(
              input.cache,
              revisionSource,
              input.clock,
              dashboard,
              {},
              undefined,
              input.metrics,
              toEval,
            )
      const widgets = mergeDashboardWidgetSnapshots(dashboard, results, scoped)
      const times =
        results.length > 0
          ? widgetTimes(
              dashboard,
              results.map((keyed) => keyed.widget),
            )
          : []
      return { widgets, times }
    }),
  )
  const widgets: WidgetSnapshot[] = []
  const times: WidgetTime[] = []
  for (const taken of perDashboard) {
    if (!taken) continue
    widgets.push(...taken.widgets)
    times.push(...taken.times)
  }
  const modelFiles = input.metrics ? [...input.metrics.modelsByName.values()] : await input.loadModelFiles()
  return assembleProjectSnapshot({
    widgets,
    times,
    tables: input.tables,
    statuses: input.statuses,
    lastBuild: input.lastBuild,
    modelFiles,
    takenDay: moment.today,
    dashboardHashes,
  })
}
