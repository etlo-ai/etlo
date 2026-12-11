import { redact } from '@etlo/connector-sdk'
import type { Principal } from '../auth/principal.ts'
import type { QueryProfileSummary } from '../dashboards/query-profile.ts'
import type { SaveCost } from '../dashboards/save-cost.ts'
import type { SqlLintWarning } from '../dashboards/sql-lint/index.ts'
import type { Engine } from '../engine.ts'
import type { MetricDef } from '../shared/metrics.ts'
import type { ModelCheckInput, ModelDimensions } from '../shared/model-checks.ts'
import { truncateCells } from '../shared/truncate-cells.ts'
import type { DashboardDef } from '../shared/types.ts'
import { type DashboardFile, normalizeBlocks, withInferredBlockClock } from '../workspace/dashboard-file.ts'
import { PROJECT_CONTEXT_FILE } from '../workspace/project-context.ts'

const VALUE_CHANGE_CELL_CHARS = 200
const SLOW_MODEL_PROFILE_MS = 5_000
const SLOW_WIDGET_WARN_MS = 500
const SLOW_MODEL_WARN_MS = 30_000

interface TurnChangeOptions {
  changes: Engine['turnChanges']
}

export interface SaveModelInput {
  name: string
  sql: string
  checks?: readonly ModelCheckInput[] | null
  partitionBy?: string | null
  description?: string | null
  timeColumn?: string | null
  dimensions?: ModelDimensions | null
  notes?: string | null
}

function redactAdvisoryWarnings(warnings: readonly SqlLintWarning[]): SqlLintWarning[] {
  return warnings.map((warning) => ({
    code: warning.code,
    where: redact(warning.where, {}),
    message: redact(warning.message, {}),
    fix: redact(warning.fix, {}),
  }))
}

async function existingModelChecks(engine: Engine, principal: Principal, name: string) {
  const details = await engine.allModelChecks(principal).catch(() => [])
  return details.find((detail) => detail.model === name)?.definitions ?? []
}

function omitUndefined<T extends Record<string, unknown>>(entries: T) {
  const result: Partial<T> = {}
  for (const key of Object.keys(entries) as (keyof T)[]) {
    if (entries[key] !== undefined) result[key] = entries[key]
  }
  return result
}

function modelCheckWarnings(
  name: string,
  before: readonly { id: string; onFail: string }[],
  after: readonly { id: string; onFail: string }[],
): SqlLintWarning[] {
  const warnings: SqlLintWarning[] = []
  if (after.length === 0) {
    warnings.push({
      code: 'missing-model-checks',
      where: `models.${name}`,
      message: `models.${name} has no checks.`,
      fix: 'Attach a blocking unique check on the grain key and not_null on key columns via checks: [{ id, kind, columns: [...] }].',
    })
  }
  const afterById = new Map(after.map((check) => [check.id, check]))
  const weakened: string[] = []
  for (const prev of before) {
    const next = afterById.get(prev.id)
    if (!next) {
      weakened.push(`${prev.id} (removed)`)
    } else if (prev.onFail === 'block' && next.onFail !== 'block') {
      weakened.push(`${prev.id} (downgraded to ${next.onFail})`)
    }
  }
  if (weakened.length > 0) {
    warnings.push({
      code: 'model-checks-weakened',
      where: `models.${name}`,
      message: `Existing model check(s) were removed or downgraded: ${weakened.join(', ')}.`,
      fix: 'Restore blocking checks unless the user explicitly asked to remove or downgrade them.',
    })
  }
  return warnings
}

function slowModelWarnings(name: string, cost: SaveCost): SqlLintWarning[] {
  const own = cost.models.find((entry) => entry.name === name)
  if (!own || own.buildMs <= SLOW_MODEL_WARN_MS) return []
  return [
    {
      code: 'slow-model',
      where: `models.${name}`,
      message: `models.${name} took ${own.buildMs} ms to build (threshold ${SLOW_MODEL_WARN_MS} ms).`,
      fix: 'Optimize the model SQL (or add partitionBy/rollups) and prove equivalence with verify_query_rewrite, or note why it stays slow.',
    },
  ]
}

function slowWidgetWarnings(dashboardId: string, cost: SaveCost): SqlLintWarning[] {
  return cost.widgets.slowest
    .filter((entry) => entry.dashboard.id === dashboardId && entry.queryMs > SLOW_WIDGET_WARN_MS)
    .map((entry) => ({
      code: 'slow-widget',
      where: `widget:${entry.widget.id}`,
      message: `Widget "${entry.widget.id}" took ${entry.queryMs} ms (threshold ${SLOW_WIDGET_WARN_MS} ms).`,
      fix: 'Optimize the widget SQL or back it with a rollup model, proving equivalence with verify_query_rewrite.',
    }))
}

async function kpiValuesPreview(engine: Engine, principal: Principal, dashboard: DashboardDef) {
  const kpiIds = new Set(dashboard.blocks.filter((block) => block.type === 'kpi').map((block) => block.id))
  if (kpiIds.size === 0) return undefined
  const read = await engine.dashboard(principal, dashboard.id).catch(() => null)
  if (!read) return undefined
  const out: Record<string, { value: unknown; previous?: unknown }> = {}
  for (const widget of read.widgets) {
    if (!kpiIds.has(widget.id)) continue
    const last = widget.result?.rows.at(-1)
    if (!last || !('value' in last)) continue
    out[widget.id] =
      'previous' in last ? { value: last.value, previous: last.previous } : { value: last.value }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

async function profileSlowModel(
  engine: Engine,
  principal: Principal,
  name: string,
  sql: string,
  cost: SaveCost,
): Promise<QueryProfileSummary | null> {
  const own = cost.models.find((entry) => entry.name === name)
  if (!own || own.buildMs < SLOW_MODEL_PROFILE_MS) return null
  return engine.profileSql(principal, sql, 5_000).catch(() => null)
}

function normalizeSqlText(text: string) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

function metricContextDuplication(markdown: string, normalizedMd: string, metric: MetricDef): string | null {
  const sqlNorm = normalizeSqlText(metric.sql)
  if (sqlNorm.length >= 6 && normalizedMd.includes(sqlNorm)) {
    return `${metric.id} (SQL formula)`
  }
  if (metric.target === undefined) return null
  const mentionsMetric =
    normalizedMd.includes(metric.id.toLowerCase()) || normalizedMd.includes(metric.label.toLowerCase())
  if (!mentionsMetric) return null
  const targetStr = String(metric.target)
  const commaTarget = metric.target.toLocaleString('en-US')
  if (markdown.includes(targetStr) || markdown.includes(commaTarget)) {
    return `${metric.id} (target ${targetStr})`
  }
  return null
}

function contextMetricWarnings(markdown: string, metrics: readonly MetricDef[]): SqlLintWarning[] {
  if (markdown.trim() === '' || metrics.length === 0) return []
  const normalizedMd = normalizeSqlText(markdown)
  const hits: string[] = []
  for (const metric of metrics) {
    const hit = metricContextDuplication(markdown, normalizedMd, metric)
    if (hit) hits.push(hit)
  }
  if (hits.length === 0) return []
  return [
    {
      code: 'context-duplicates-metric',
      where: PROJECT_CONTEXT_FILE,
      message: `context.md duplicates governed metric definitions or targets: ${hits.join(', ')}.`,
      fix: 'Remove governed metric formulas, filters, and targets from context.md; they belong in metrics/<id>.json.',
    },
  ]
}

export async function withValueChanges<T extends object>(engine: Engine, principal: Principal, result: T) {
  const valueChanges = structuredClone(await engine.turnValueChanges(principal))
  for (const widget of valueChanges.changed) {
    for (const change of widget.changes) {
      if (change.kind !== 'rows') continue
      const rows = change.differing.map((differing) => differing.row)
      truncateCells(rows, VALUE_CHANGE_CELL_CHARS, { nested: false })
    }
  }
  return { ...result, valueChanges }
}

export async function saveModelWithFeedback(
  engine: Engine,
  principal: Principal,
  inTurn: TurnChangeOptions,
  { name, sql, checks, partitionBy, description, timeColumn, dimensions, notes }: SaveModelInput,
) {
  const beforeChecks = await existingModelChecks(engine, principal, name)
  const options = {
    ...inTurn,
    ...omitUndefined({ checks, partitionBy, description, timeColumn, dimensions, notes }),
  }
  const saved = await engine.saveModel(principal, name, sql, options)
  const [afterChecks, rowCount] = await Promise.all([
    existingModelChecks(engine, principal, name),
    engine.turnRowCount(principal, saved.result.table),
  ])
  const cost = engine.turnSaveCost(principal, saved.work)
  const [reported, sqlWarnings, profile] = await Promise.all([
    withValueChanges(engine, principal, { ...saved.result, rowCount }),
    engine.lintModelSql(principal, {
      name,
      sql,
      builtRows: saved.result.rows,
      partitionBy: saved.result.partitionBy,
    }),
    profileSlowModel(engine, principal, name, sql, cost),
  ])
  const advisory = redactAdvisoryWarnings([
    ...modelCheckWarnings(name, beforeChecks, afterChecks),
    ...slowModelWarnings(name, cost),
  ])
  const lintWarnings = [...sqlWarnings, ...advisory]
  return {
    ...reported,
    cost,
    ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
    ...(profile ? { profile } : {}),
  }
}

function touchedSqlWidgetIds(previous: DashboardDef | null | undefined, next: DashboardDef): Set<string> {
  const prevById = new Map<string, { sql?: string; rows?: string }>()
  for (const block of previous?.blocks ?? []) {
    if (block.type !== 'text') prevById.set(block.id, { sql: block.sql, rows: block.rows })
  }
  const touched = new Set<string>()
  for (const block of next.blocks) {
    if (block.type === 'text') continue
    const prev = prevById.get(block.id)
    if (!prev || prev.sql !== block.sql || prev.rows !== block.rows) {
      touched.add(block.id)
    }
  }
  return touched
}

export async function saveDashboardWithFeedback(
  engine: Engine,
  principal: Principal,
  inTurn: TurnChangeOptions,
  dashboard: DashboardFile,
) {
  const base = normalizeBlocks(dashboard)
  const normalized = { ...base, blocks: base.blocks.map(withInferredBlockClock) }
  const previous = await engine.dashboardDefinition(principal, normalized.id).catch(() => null)
  const touchedWidgetIds = touchedSqlWidgetIds(previous, normalized)
  const saved = await engine.saveDashboard(principal, normalized, {
    ...inTurn,
    unresolvedWritten: 'refuse',
  })
  if (!('work' in saved)) return saved.result
  const cost = engine.turnSaveCost(principal, saved.work)
  const [reported, sqlWarnings, profiles, kpiValues] = await Promise.all([
    withValueChanges(engine, principal, saved.result),
    engine.lintDashboard(principal, normalized, { touchedWidgetIds }),
    engine.profileSlowDashboardWidgets(principal, normalized, cost),
    kpiValuesPreview(engine, principal, normalized),
  ])
  const lintWarnings = [...sqlWarnings, ...redactAdvisoryWarnings(slowWidgetWarnings(normalized.id, cost))]
  return {
    ...reported,
    ...(kpiValues ? { kpiValues } : {}),
    cost,
    ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
    ...(profiles.length > 0 ? { profiles } : {}),
  }
}

export async function saveProjectContextWithFeedback(
  engine: Engine,
  principal: Principal,
  inTurn: TurnChangeOptions,
  markdown: string,
) {
  const saved = await engine.saveProjectContext(principal, markdown, inTurn)
  const { metrics } = await engine.metricList(principal).catch(() => ({ metrics: [] }))
  const maskedMarkdown = saved.result.kind === 'present' ? saved.result.markdown : ''
  const lintWarnings = redactAdvisoryWarnings(contextMetricWarnings(maskedMarkdown, metrics))
  return {
    path: PROJECT_CONTEXT_FILE,
    status: saved.result.kind === 'present' ? ('saved' as const) : ('cleared' as const),
    bytes: saved.result.bytes,
    ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
  }
}
