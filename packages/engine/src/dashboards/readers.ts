import { bindCheckThis } from '../db/model-staging.ts'
import { astTableDependencies, type SqlAstParser } from '../db/sql-ast.ts'
import { isDerivedMetric, leafModelsOfMetric, type MetricDef } from '../shared/metrics.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import {
  readerKey,
  UnconfirmedReaders,
  type Reader,
  type Readers as ReadersContract,
} from '../shared/readers.ts'
import { isMetricWidget, widgetMetricIds, type DashboardDef } from '../shared/types.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { compileWidgetForAnalysis } from './compile/index.ts'
import { queryBlocks } from './layout.ts'

export interface ReadersOptions {
  workspace: Workspace
  warehouse: SqlAstParser
}

function dashboardQueries(dashboard: DashboardDef) {
  const queries = queryBlocks(dashboard)
    .filter((widget) => !isMetricWidget(widget))
    .map((widget) => compileWidgetForAnalysis(widget, dashboard.filters))
  for (const filter of dashboard.filters ?? []) {
    if (typeof filter.options === 'string') queries.push(filter.options)
  }
  return queries
}

function dashboardMetricTables(
  dashboard: DashboardDef,
  metricsById: ReadonlyMap<string, MetricDef>,
): Set<string> {
  const tables = new Set<string>()
  for (const widget of queryBlocks(dashboard)) {
    for (const metricId of widgetMetricIds(widget)) {
      const metric = metricsById.get(metricId)
      if (!metric) continue
      for (const model of leafModelsOfMetric(metric, metricsById)) {
        tables.add(`models.${model.toLowerCase()}`)
      }
    }
  }
  return tables
}

function compareReaders(a: Reader, b: Reader): number {
  return a.kind !== b.kind ? a.kind.localeCompare(b.kind) : a.id.localeCompare(b.id)
}

function collectDerivedMetricReaders(metrics: readonly MetricDef[], target: Record<string, Reader[]>) {
  for (const metric of metrics) {
    if (!isDerivedMetric(metric)) continue
    for (const legId of new Set(Object.values(metric.metrics))) {
      target[legId]?.push({ kind: 'metric', id: metric.id })
    }
  }
}

function collectDashboardMetricReaders(
  dashboards: readonly DashboardDef[],
  target: Record<string, Reader[]>,
) {
  for (const dashboard of dashboards) {
    const seen = new Set(queryBlocks(dashboard).flatMap(widgetMetricIds))
    for (const metricId of seen) {
      target[metricId]?.push({ kind: 'dashboard', id: dashboard.id })
    }
  }
}

export class Readers implements ReadersContract {
  private readonly workspace: Workspace
  private readonly warehouse: SqlAstParser

  constructor(options: ReadersOptions) {
    this.workspace = options.workspace
    this.warehouse = options.warehouse
  }

  async of(tables: string[]) {
    const [models, metrics, dashboards] = await Promise.all([
      this.workspace.modelFiles(),
      this.workspace.metrics(),
      this.workspace.dashboards(),
    ])
    const tableSet = new Set(tables.map((table) => table.toLowerCase()))
    const metricsById = new Map(metrics.map((metric) => [metric.id, metric]))
    const [modelHits, dashboardHits] = await Promise.all([
      Promise.all(models.map(async (model) => ({ model, reads: await this.modelReadsAny(model, tables) }))),
      Promise.all(
        dashboards.map(async (dashboard) => ({
          dashboard,
          reads: await this.dashboardReadsAny(dashboard, tables, tableSet, metricsById),
        })),
      ),
    ])
    const readers: Reader[] = []
    for (const { model, reads } of modelHits) {
      if (reads) readers.push({ kind: 'model', id: model.name })
    }
    for (const metric of metrics) {
      if (!isDerivedMetric(metric) && tableSet.has(`models.${metric.model.toLowerCase()}`)) {
        readers.push({ kind: 'metric', id: metric.id })
      }
    }
    for (const { dashboard, reads } of dashboardHits) {
      if (reads) readers.push({ kind: 'dashboard', id: dashboard.id })
    }
    return readers
  }

  private async modelReadsAny(model: ModelFile, tables: string[]) {
    if ((await astTableDependencies(this.warehouse, model.sql, tables)).length > 0) return true
    if (model.sidecar.kind !== 'valid') return false
    for (const check of model.sidecar.checks) {
      if (check.kind !== 'sql') continue
      const bound = bindCheckThis(check.sql, model.name)
      if ((await astTableDependencies(this.warehouse, bound, tables)).length > 0) return true
    }
    return false
  }

  private async dashboardReadsAny(
    dashboard: DashboardDef,
    tables: string[],
    tableSet: ReadonlySet<string>,
    metricsById: ReadonlyMap<string, MetricDef>,
  ) {
    for (const metricTable of dashboardMetricTables(dashboard, metricsById)) {
      if (tableSet.has(metricTable)) return true
    }
    for (const sql of dashboardQueries(dashboard)) {
      if ((await astTableDependencies(this.warehouse, sql, tables)).length > 0) return true
    }
    return false
  }

  async ofMetric(metricId: string): Promise<Reader[]> {
    const all = await this.ofAllMetrics([metricId])
    return all[metricId] ?? []
  }

  async ofAllMetrics(
    metricIds: readonly string[],
    preloadedMetrics?: readonly MetricDef[],
  ): Promise<Record<string, Reader[]>> {
    const result: Record<string, Reader[]> = Object.fromEntries(metricIds.map((id) => [id, []]))
    if (metricIds.length === 0) return result
    const [metrics, dashboards] = await Promise.all([
      preloadedMetrics !== undefined ? Promise.resolve(preloadedMetrics) : this.workspace.metrics(),
      this.workspace.dashboards(),
    ])
    collectDerivedMetricReaders(metrics, result)
    collectDashboardMetricReaders(dashboards, result)
    for (const list of Object.values(result)) list.sort(compareReaders)
    return result
  }

  async requireConfirmedMetric(metricId: string, confirmed: Reader[] | undefined) {
    const current = await this.ofMetric(metricId)
    const expected = new Set((confirmed ?? []).map(readerKey))
    const sameSize = current.length === expected.size
    const same = sameSize && current.every((reader) => expected.has(readerKey(reader)))
    if (!same) throw new UnconfirmedReaders(`metric ${metricId}`, current, confirmed !== undefined)
  }

  async requireConfirmed(what: string, tables: string[], confirmed: Reader[] | undefined) {
    const current = await this.of(tables)
    const expected = new Set((confirmed ?? []).map(readerKey))
    const sameSize = current.length === expected.size
    const same = sameSize && current.every((reader) => expected.has(readerKey(reader)))
    if (!same) throw new UnconfirmedReaders(what, current, confirmed !== undefined)
  }
}
