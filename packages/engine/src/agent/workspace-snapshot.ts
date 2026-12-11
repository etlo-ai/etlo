import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import { isDerivedMetric, type MetricDef } from '../shared/metrics.ts'
import type { ModelChecksDetail } from '../shared/model-checks.ts'

const MAX_MODELS = 20
const MAX_METRICS = 25
const MAX_SOURCE_TABLES = 30
const MAX_DASHBOARDS = 25
const MAX_COLUMNS_PER_MODEL = 16
const MAX_METRIC_SQL_CHARS = 80
const MAX_SNAPSHOT_CHARS = 3_000
const CLOSING_WORKSPACE_TAG = /<\/workspace\s*>/gi

type CatalogEntry = Awaited<ReturnType<Engine['catalog']>>[number]

function columnName(entry: string) {
  return entry.split(' ')[0] ?? entry
}

function cappedList(items: readonly string[], limit: number) {
  if (items.length <= limit) return items.join(', ')
  return `${items.slice(0, limit).join(', ')} (+${items.length - limit} more)`
}

function formatModelLine(entry: CatalogEntry, detail: ModelChecksDetail | undefined) {
  const cols = entry.columns.map(columnName)
  const parts: string[] = [`${entry.rows} rows`]
  if (detail?.timeColumn) parts.push(`time: ${detail.timeColumn}`)
  const dims = detail?.dimensions ? Object.keys(detail.dimensions).sort() : []
  if (dims.length > 0) parts.push(`dims: ${dims.join(', ')}`)
  if (cols.length > 0) parts.push(`cols: ${cappedList(cols, MAX_COLUMNS_PER_MODEL)}`)
  return `- ${entry.table} (${parts.join('; ')})`
}

function formatMetricLine(metric: MetricDef) {
  const source = isDerivedMetric(metric)
    ? `derived(${Object.values(metric.metrics).join(', ')})`
    : metric.model
  const parts = [source]
  if (metric.format) parts.push(metric.format)
  if (!isDerivedMetric(metric) && metric.rows) parts.push(`where ${metric.rows}`)
  if (metric.defaultPeriod) parts.push(metric.defaultPeriod)
  if (metric.defaultGrain) parts.push(`grain:${metric.defaultGrain}`)
  const sql = metric.sql.replace(/\s+/g, ' ').trim().slice(0, MAX_METRIC_SQL_CHARS)
  return `- ${metric.id} (${parts.join('; ')}): ${sql}`
}

function modelsSection(catalog: readonly CatalogEntry[], checks: readonly ModelChecksDetail[]) {
  const models = catalog.filter((entry) => entry.table.startsWith('models.'))
  if (models.length === 0) return []
  const byName = new Map(checks.map((detail) => [`models.${detail.model}`, detail]))
  const lines = models.slice(0, MAX_MODELS).map((entry) => formatModelLine(entry, byName.get(entry.table)))
  if (models.length > MAX_MODELS) {
    lines.push(`(+${models.length - MAX_MODELS} more models; call list_tables({ schema: "models" }))`)
  }
  return ['Models:', ...lines]
}

function metricsSection(metrics: readonly MetricDef[]) {
  if (metrics.length === 0) return []
  const lines = metrics.slice(0, MAX_METRICS).map(formatMetricLine)
  if (metrics.length > MAX_METRICS) {
    lines.push(`(+${metrics.length - MAX_METRICS} more metrics; call list_metrics)`)
  }
  return ['Metrics:', ...lines]
}

function sourceTablesSection(catalog: readonly CatalogEntry[]) {
  const tables = catalog
    .filter((entry) => !entry.table.startsWith('models.'))
    .map((entry) => `${entry.table} (${entry.rows})`)
  if (tables.length === 0) return []
  return [`Source tables: ${cappedList(tables, MAX_SOURCE_TABLES)}`]
}

function dashboardsSection(dashboardIds: readonly string[]) {
  if (dashboardIds.length === 0) return []
  return [`Dashboards: ${cappedList(dashboardIds, MAX_DASHBOARDS)}`]
}

function clipSnapshot(text: string) {
  if (text.length <= MAX_SNAPSHOT_CHARS) return text
  return `${text.slice(0, MAX_SNAPSHOT_CHARS - 48).trimEnd()}\n(truncated; call get_project or list_tables)`
}

async function dashboardIdsOf(root: string): Promise<string[]> {
  const names = await readdir(join(root, 'dashboards')).catch(() => [])
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .sort()
}

export async function buildWorkspaceSnapshot(
  engine: Engine,
  principal: Principal,
  mask: MaskSecrets,
): Promise<string | undefined> {
  try {
    const [catalog, checks, metricFiles, dashboardIds] = await Promise.all([
      engine.catalog(principal),
      engine.allModelChecks(principal),
      engine.metricList(principal),
      dashboardIdsOf(engine.root),
    ])
    if (catalog.length === 0) return undefined
    const sections = [
      ...modelsSection(catalog, checks),
      ...metricsSection(metricFiles.metrics),
      ...sourceTablesSection(catalog),
      ...dashboardsSection(dashboardIds),
    ]
    if (sections.length === 0) return undefined
    const header =
      'Live workspace index (already current; skip get_project, list_tables, and list_metrics for items shown here):'
    const raw = clipSnapshot([header, ...sections].join('\n'))
    const [masked] = await mask([raw])
    if (masked === undefined) return undefined
    return masked.replace(CLOSING_WORKSPACE_TAG, '&lt;/workspace&gt;')
  } catch {
    return undefined
  }
}
