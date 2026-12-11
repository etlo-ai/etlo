import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import { isDerivedMetric, type MetricDef } from '../shared/metrics.ts'
import type { ModelChecksDetail } from '../shared/model-checks.ts'

const MAX_MODELS = 35
const MAX_METRICS = 30
const MAX_SOURCE_TABLES = 35
const MAX_DASHBOARDS = 35
const COMPACT_MODEL_THRESHOLD = 10
const COMPACT_METRIC_THRESHOLD = 12
const MAX_COLUMNS_PER_MODEL = 16
const MAX_METRIC_SQL_CHARS = 80
const MAX_MODELS_CHARS = 1_900
const MAX_METRICS_CHARS = 1_200
const MAX_LINE_CHARS = 500
const MAX_SNAPSHOT_CHARS = 4_000
const CLOSING_WORKSPACE_TAG = /<\/workspace\s*>/gi

type CatalogEntry = Awaited<ReturnType<Engine['catalog']>>[number]

function columnName(entry: string) {
  return entry.split(' ')[0] ?? entry
}

function cappedList(items: readonly string[], limit: number) {
  if (items.length <= limit) return items.join(', ')
  return `${items.slice(0, limit).join(', ')} (+${items.length - limit} more)`
}

function formatModelLine(entry: CatalogEntry, detail: ModelChecksDetail | undefined, includeCols: boolean) {
  const parts: string[] = [`${entry.rows} rows`]
  if (detail?.timeColumn) parts.push(`time: ${detail.timeColumn}`)
  const dims = detail?.dimensions ? Object.keys(detail.dimensions).sort() : []
  if (dims.length > 0) parts.push(`dims: ${dims.join(', ')}`)
  if (includeCols && entry.columns.length > 0) {
    parts.push(`cols: ${cappedList(entry.columns.map(columnName), MAX_COLUMNS_PER_MODEL)}`)
  }
  return `- ${entry.table} (${parts.join('; ')})`
}

function formatMetricLine(metric: MetricDef, compact: boolean) {
  const source = isDerivedMetric(metric)
    ? `derived(${Object.values(metric.metrics).join(', ')})`
    : metric.model
  const parts = [source]
  if (metric.format) parts.push(metric.format)
  if (compact) return `- ${metric.id} (${parts.join('; ')})`
  if (!isDerivedMetric(metric) && metric.rows) parts.push(`where ${metric.rows}`)
  if (metric.defaultPeriod) parts.push(metric.defaultPeriod)
  if (metric.defaultGrain) parts.push(`grain:${metric.defaultGrain}`)
  const sql = metric.sql.replace(/\s+/g, ' ').trim().slice(0, MAX_METRIC_SQL_CHARS)
  return `- ${metric.id} (${parts.join('; ')}): ${sql}`
}

function capSectionLines(
  title: string,
  lines: readonly string[],
  totalCount: number,
  maxChars: number,
  overflowHint: string,
): string[] {
  const kept: string[] = []
  let used = title.length
  for (const line of lines) {
    if (kept.length > 0 && used + line.length + 1 > maxChars) break
    kept.push(line)
    used += line.length + 1
  }
  const omitted = totalCount - kept.length
  if (omitted > 0) kept.push(`(+${omitted} more; ${overflowHint})`)
  return [title, ...kept]
}

function capCommaLine(label: string, items: readonly string[], maxItems: number, maxChars: number) {
  const kept: string[] = []
  let used = label.length + 2
  const slice = items.slice(0, maxItems)
  for (const item of slice) {
    const added = kept.length === 0 ? item.length : item.length + 2
    if (kept.length > 0 && used + added > maxChars) break
    kept.push(item)
    used += added
  }
  const omitted = items.length - kept.length
  const tail = omitted > 0 ? ` (+${omitted} more)` : ''
  return `${label}: ${kept.join(', ')}${tail}`
}

function modelsSection(catalog: readonly CatalogEntry[], checks: readonly ModelChecksDetail[]) {
  const models = catalog.filter((entry) => entry.table.startsWith('models.'))
  if (models.length === 0) return []
  const byName = new Map(checks.map((detail) => [`models.${detail.model}`, detail]))
  const includeCols = models.length <= COMPACT_MODEL_THRESHOLD
  const lines = models
    .slice(0, MAX_MODELS)
    .map((entry) => formatModelLine(entry, byName.get(entry.table), includeCols))
  return capSectionLines(
    'Models:',
    lines,
    models.length,
    MAX_MODELS_CHARS,
    'call list_tables({ schema: "models" })',
  )
}

function metricsSection(metrics: readonly MetricDef[]) {
  if (metrics.length === 0) return []
  const compact = metrics.length > COMPACT_METRIC_THRESHOLD
  const lines = metrics.slice(0, MAX_METRICS).map((metric) => formatMetricLine(metric, compact))
  return capSectionLines('Metrics:', lines, metrics.length, MAX_METRICS_CHARS, 'call list_metrics')
}

function sourceTablesSection(catalog: readonly CatalogEntry[]) {
  const tables = catalog
    .filter((entry) => !entry.table.startsWith('models.'))
    .map((entry) => `${entry.table} (${entry.rows})`)
  if (tables.length === 0) return []
  return [capCommaLine('Source tables', tables, MAX_SOURCE_TABLES, MAX_LINE_CHARS)]
}

function dashboardsSection(dashboardIds: readonly string[]) {
  if (dashboardIds.length === 0) return []
  return [capCommaLine('Dashboards', dashboardIds, MAX_DASHBOARDS, MAX_LINE_CHARS)]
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
