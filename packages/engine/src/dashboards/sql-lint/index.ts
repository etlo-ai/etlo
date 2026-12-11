import type { SqlAstStatement } from '../../db/sql-ast.ts'
import { ident } from '../../db/sql.ts'
import type { SingleModelMetricDef } from '../../shared/metrics.ts'
import { isMetricWidget, type BlockDef, type DashboardDef, type WidgetDef } from '../../shared/types.ts'
import { isWidget } from '../layout.ts'
import type { ColumnSemanticType } from './ast.ts'
import {
  clusteredColumnForModel,
  compileWidgetForLint,
  compileWidgetForProfile,
  explainReadOnlySelect,
  loadLintSharedContext,
  loadStorageForStatements,
  mapConcurrent,
  outputColumnsOfModel,
  redactWarnings,
  widgetTableUsageOf,
  type LintModelSqlInput,
  type LintSharedContext,
  type SqlExplainWarehouse,
  type SqlLintEnv,
} from './context.ts'
import {
  checkDashboardDuplicateScan,
  checkMissingPartitionBy,
  checkPartitionByFallback,
  checkUnboundedKpiPeriod,
  checkUnusedWideColumns,
  checkWidgetHotJson,
  type WidgetTableUsage,
} from './etlo-rules.ts'
import { checkWidgetExplore } from './explore-rules.ts'
import { checkMissingTableReference, checkRedundantCountDistinct } from './extra-rules.ts'
import {
  checkClusteringFilterMismatch,
  checkSharedStagingCandidate,
  checkUseExistingBaseModel,
} from './model-graph-rules.ts'
import { checkPhysicalPlanRules, type PhysicalPlanRuleOptions } from './plan-rules.ts'
import {
  checkLowCompressionRollup,
  checkNonAdditiveRollupReagg,
  checkRollupCandidate,
  checkUseExistingRollup,
} from './rollup-rules.ts'
import {
  checkJoinFanout,
  checkMissingDeletedFilter,
  checkNonSargableTimeWhere,
  checkRowNumberDedup,
  checkUtcTimestampBucket,
  checkWideSelectStar,
  type SqlLintWarning,
} from './rules.ts'
import { checkOrderByDisablesClustering, checkUnclusteredRangeFilter } from './storage-rules.ts'
import { checkPreferMetricWidget } from './metric-widget-rule.ts'
import {
  checkBareFilterPlaceholder,
  checkExcessiveTextBlocks,
  checkGrainAutoDefault,
  checkIgnoresFiltersDefaults,
  checkMissingClock,
  checkMissingTimeOrder,
  checkRedundantFilterMap,
  checkSelectBlankDefault,
  checkShortTableHeight,
  checkSlowJoinPlan,
  checkUnboundedChartRows,
  checkUnboundedTable,
} from './widget-rules.ts'

export interface LintDashboardOptions {
  touchedWidgetIds?: ReadonlySet<string>
}

export {
  compileWidgetForProfile,
  explainReadOnlySelect,
  type LintModelSqlInput,
  type SqlExplainWarehouse,
  type SqlLintEnv,
  type SqlLintWarning,
}

const WIDGET_LINT_CONCURRENCY = 4

interface WidgetLintOutcome {
  warnings: SqlLintWarning[]
  usage: WidgetTableUsage | null
  statements: readonly SqlAstStatement[] | null
}

function runCoreQueryRules(
  statements: readonly SqlAstStatement[],
  planJson: string | null,
  ctx: LintSharedContext,
  where: string,
  planOptions?: PhysicalPlanRuleOptions,
  builtRows?: number,
): SqlLintWarning[] {
  return [
    ...checkMissingTableReference(statements, ctx.catalog, where),
    ...checkMissingDeletedFilter(statements, ctx.catalog, where),
    ...checkUtcTimestampBucket(statements, ctx.catalog, ctx.timezone, where),
    ...checkNonSargableTimeWhere(statements, ctx.catalog, where, planJson),
    ...checkSlowJoinPlan(planJson, statements, where, builtRows),
    ...checkRowNumberDedup(statements, ctx.catalog, where, planJson),
    ...checkRedundantCountDistinct(statements, ctx.catalog, where),
    ...checkPhysicalPlanRules(planJson, statements, ctx.catalog, where, planOptions),
  ]
}

function runRollupQueryRules(
  statements: readonly SqlAstStatement[],
  ctx: LintSharedContext,
  where: string,
  excludeModel?: string,
): SqlLintWarning[] {
  if (!ctx.graph) return []
  const existingRollup = checkUseExistingRollup({
    statements,
    catalog: ctx.catalog,
    graph: ctx.graph,
    modelAsts: ctx.modelAsts,
    where,
    excludeModel,
  })
  const existingBase =
    existingRollup.length > 0
      ? []
      : checkUseExistingBaseModel({
          statements,
          catalog: ctx.catalog,
          graph: ctx.graph,
          modelAsts: ctx.modelAsts,
          where,
          excludeModel,
        })
  return [
    ...existingRollup,
    ...existingBase,
    ...checkNonAdditiveRollupReagg({
      statements,
      catalog: ctx.catalog,
      graph: ctx.graph,
      modelAsts: ctx.modelAsts,
      where,
    }),
  ]
}

async function lintWidgetWithContext(
  env: SqlLintEnv,
  ctx: LintSharedContext,
  filters: DashboardDef['filters'],
  widget: WidgetDef,
  checkExplore = false,
  metricAsts?: ReadonlyMap<string, readonly SqlAstStatement[]>,
): Promise<WidgetLintOutcome> {
  const where = `widget:${widget.id}`
  const layoutWarnings = checkShortTableHeight(widget, where)
  if (isMetricWidget(widget)) {
    return {
      warnings: [
        ...layoutWarnings,
        ...checkRedundantFilterMap(widget, filters, where),
        ...checkIgnoresFiltersDefaults(widget, filters, where),
      ],
      usage: null,
      statements: null,
    }
  }
  const compiled = compileWidgetForLint(widget, filters)
  if (compiled === null) return { warnings: layoutWarnings, usage: null, statements: null }
  const parsed = await env.parseSqlAst(compiled.sql)
  if (parsed.kind !== 'parsed') return { warnings: layoutWarnings, usage: null, statements: null }
  const [planJson, storage, preferMetric] = await Promise.all([
    env.explainPlanJson(compiled.sql),
    loadStorageForStatements(env, parsed.statements, ctx.catalog),
    checkPreferMetricWidget({
      statements: parsed.statements,
      catalog: ctx.catalog,
      widget,
      filters,
      metricAsts,
      parseSqlAst: (sql) => env.parseSqlAst(sql),
      where,
    }),
  ])
  const rawWidgetSql = [widget.rows ?? '', widget.sql ?? ''].join('\n')
  const warnings = [
    ...layoutWarnings,
    ...runCoreQueryRules(parsed.statements, planJson, ctx, where),
    ...checkUnclusteredRangeFilter(planJson, parsed.statements, ctx.catalog, storage, where),
    ...checkMissingClock(parsed.statements, ctx.catalog, widget, where),
    ...(checkExplore
      ? checkWidgetExplore(parsed.statements, ctx.catalog, ctx.catalogEntries, widget, where)
      : []),
    ...checkMissingTimeOrder(parsed.statements, widget, compiled.hasGrainPlaceholder, where),
    ...checkUnboundedTable(parsed.statements, ctx.catalog, widget, where, planJson),
    ...checkUnboundedChartRows(parsed.statements, ctx.catalog, widget, where, planJson),
    ...checkUnboundedKpiPeriod(rawWidgetSql, parsed.statements, ctx.catalog, where),
    ...checkBareFilterPlaceholder(rawWidgetSql, filters, where),
    ...preferMetric,
    ...checkIgnoresFiltersDefaults(widget, filters, where),
    ...checkWidgetHotJson(parsed.statements, ctx.catalog, where),
    ...runRollupQueryRules(parsed.statements, ctx, where),
  ]
  return {
    warnings,
    usage: widgetTableUsageOf(widget.id, parsed.statements, ctx.catalog),
    statements: parsed.statements,
  }
}

function runModelGraphRules(
  input: LintModelSqlInput,
  ctx: LintSharedContext,
  outputColumns: ReadonlyMap<string, ColumnSemanticType>,
  clusteredColumn: string | null,
  declaredDimensions: readonly string[],
  where: string,
): SqlLintWarning[] {
  if (!ctx.graph) return []
  const target = `models.${input.name}`.toLowerCase()
  const modelCols = ctx.catalogEntries.find((entry) => entry.table.toLowerCase() === target)?.columns ?? []
  return [
    ...checkUnusedWideColumns({
      modelName: input.name,
      builtRows: input.builtRows,
      columns: modelCols,
      graph: ctx.graph,
      declaredDimensions,
      where,
    }),
    ...checkClusteringFilterMismatch({
      modelName: input.name,
      builtRows: input.builtRows,
      outputColumns,
      clusteredColumn,
      graph: ctx.graph,
      where,
    }),
    ...checkSharedStagingCandidate({
      modelName: input.name,
      graph: ctx.graph,
      modelAsts: ctx.modelAsts,
      catalog: ctx.catalog,
      where,
    }),
  ]
}

export async function lintModelSql(env: SqlLintEnv, input: LintModelSqlInput): Promise<SqlLintWarning[]> {
  try {
    const [ctx, parsed] = await Promise.all([loadLintSharedContext(env, true), env.parseSqlAst(input.sql)])
    if (parsed.kind !== 'parsed') return []
    const [planJson, storage, declaredDimensions] = await Promise.all([
      env.explainPlanJson(input.sql),
      loadStorageForStatements(env, parsed.statements, ctx.catalog, [`models.${input.name}`]),
      env.modelDimensions ? env.modelDimensions(input.name).catch(() => []) : Promise.resolve([]),
    ])
    const where = `models.${input.name}`
    const outputColumns = outputColumnsOfModel(input.name, parsed.statements, ctx.catalog)
    const clusteredColumn = clusteredColumnForModel(input.name, outputColumns, storage, input.partitionBy)
    const warnings = [
      ...runCoreQueryRules(parsed.statements, planJson, ctx, where, { allowApprox: false }, input.builtRows),
      ...checkWideSelectStar(parsed.statements, ctx.catalog, where),
      ...checkJoinFanout(parsed.statements, ctx.catalog, input.builtRows, where),
      ...checkOrderByDisablesClustering(parsed.statements, ctx.catalog, input.builtRows, where),
      ...checkUnclusteredRangeFilter(planJson, parsed.statements, ctx.catalog, storage, where),
      ...checkPartitionByFallback({
        parsed,
        partitionBy: input.partitionBy,
        tableColumns: ctx.tableColumns,
        diagnosePartitionSafety: env.diagnosePartitionSafety,
        where,
      }),
      ...checkMissingPartitionBy({
        parsed,
        partitionBy: input.partitionBy,
        builtRows: input.builtRows,
        outputColumns,
        tableColumns: ctx.tableColumns,
        diagnosePartitionSafety: env.diagnosePartitionSafety,
        where,
      }),
      ...checkLowCompressionRollup({
        statements: parsed.statements,
        catalog: ctx.catalog,
        builtRows: input.builtRows,
        where,
      }),
      ...runRollupQueryRules(parsed.statements, ctx, where, input.name),
      ...runModelGraphRules(input, ctx, outputColumns, clusteredColumn, declaredDimensions, where),
    ]
    return redactWarnings(env, warnings)
  } catch {
    return []
  }
}

function runDashboardRollupCandidates(
  ctx: LintSharedContext,
  dashboardId: string,
  usages: readonly WidgetTableUsage[],
  readerAsts: ReadonlyMap<string, readonly SqlAstStatement[]>,
  widgetDurationsMs: ReadonlyMap<string, number> | undefined,
): SqlLintWarning[] {
  if (!ctx.graph) return []
  const tables = new Set<string>()
  for (const usage of usages) {
    for (const table of usage.tables) tables.add(table.toLowerCase())
  }
  const where = `dashboard:${dashboardId}`
  const warnings: SqlLintWarning[] = []
  for (const subjectTable of [...tables].sort()) {
    warnings.push(
      ...checkRollupCandidate({
        graph: ctx.graph,
        catalog: ctx.catalog,
        subjectTable,
        readerAsts,
        widgetDurationsMs,
        where,
      }),
    )
  }
  return warnings
}

async function dashboardDurationMap(
  env: SqlLintEnv,
  dashboardId: string,
): Promise<ReadonlyMap<string, number> | undefined> {
  if (!env.widgetDurationsMs) return undefined
  const raw = await env.widgetDurationsMs(dashboardId)
  if (raw.size === 0) return undefined
  const keyed = new Map<string, number>()
  for (const [widgetId, ms] of raw) keyed.set(`${dashboardId}:${widgetId}`, ms)
  return keyed
}

function collectDashboardReaders(
  dashboardId: string,
  widgets: readonly WidgetDef[],
  outcomes: readonly WidgetLintOutcome[],
  metricAsts: ReadonlyMap<string, readonly SqlAstStatement[]> | undefined,
) {
  const usages: WidgetTableUsage[] = []
  const readerAsts = new Map<string, readonly SqlAstStatement[]>(metricAsts ?? [])
  for (let index = 0; index < widgets.length; index++) {
    const outcome = outcomes[index]
    const widget = widgets[index]
    if (!outcome || !widget) continue
    if (outcome.usage) usages.push(outcome.usage)
    if (outcome.statements) readerAsts.set(`widget:${dashboardId}:${widget.id}`, outcome.statements)
  }
  return { usages, readerAsts }
}

function checkFilterOptionsPlaceholders(filters: DashboardDef['filters']): SqlLintWarning[] {
  const warnings: SqlLintWarning[] = []
  for (const filter of filters ?? []) {
    if (filter.type !== 'select' || typeof filter.options !== 'string') continue
    warnings.push(...checkBareFilterPlaceholder(filter.options, filters, `filter:${filter.id}`))
  }
  return warnings
}

export async function lintDashboard(
  env: SqlLintEnv,
  dashboard: DashboardDef,
  options?: LintDashboardOptions,
): Promise<SqlLintWarning[]> {
  try {
    const filterWarnings = [
      ...checkFilterOptionsPlaceholders(dashboard.filters),
      ...checkSelectBlankDefault(dashboard.filters),
      ...checkGrainAutoDefault(dashboard.filters),
      ...checkExcessiveTextBlocks(dashboard),
    ]
    const widgets = dashboard.blocks.filter(isWidget)
    if (widgets.length === 0) return redactWarnings(env, filterWarnings)
    const [ctx, metricAsts, widgetDurationsMs] = await Promise.all([
      loadLintSharedContext(env, false),
      env.metricAsts ? env.metricAsts() : Promise.resolve(undefined),
      dashboardDurationMap(env, dashboard.id),
    ])
    const outcomes = await mapConcurrent(widgets, WIDGET_LINT_CONCURRENCY, (widget) =>
      lintWidgetWithContext(
        env,
        ctx,
        dashboard.filters,
        widget,
        options?.touchedWidgetIds?.has(widget.id) ?? false,
        metricAsts,
      ),
    )
    const { usages, readerAsts } = collectDashboardReaders(dashboard.id, widgets, outcomes, metricAsts)
    const warnings = [
      ...filterWarnings,
      ...outcomes.flatMap((outcome) => outcome.warnings),
      ...checkDashboardDuplicateScan(usages, ctx.catalog, dashboard.id),
      ...runDashboardRollupCandidates(ctx, dashboard.id, usages, readerAsts, widgetDurationsMs),
    ]
    return redactWarnings(env, warnings)
  } catch {
    return []
  }
}

export async function lintWidgetBlock(
  env: SqlLintEnv,
  dashboard: DashboardDef,
  block: BlockDef,
  options?: { checkExplore?: boolean },
): Promise<SqlLintWarning[]> {
  if (!isWidget(block)) return []
  try {
    const [ctx, metricAsts] = await Promise.all([
      loadLintSharedContext(env, false),
      env.metricAsts ? env.metricAsts() : Promise.resolve(undefined),
    ])
    const outcome = await lintWidgetWithContext(
      env,
      ctx,
      dashboard.filters,
      block,
      options?.checkExplore ?? false,
      metricAsts,
    )
    return redactWarnings(env, outcome.warnings)
  } catch {
    return []
  }
}

export async function lintAdHocSql(env: SqlLintEnv, sql: string, where = 'query'): Promise<SqlLintWarning[]> {
  try {
    const [ctx, parsed] = await Promise.all([loadLintSharedContext(env, false), env.parseSqlAst(sql)])
    if (parsed.kind !== 'parsed') return []
    const [planJson, storage] = await Promise.all([
      env.explainPlanJson(sql),
      loadStorageForStatements(env, parsed.statements, ctx.catalog),
    ])
    const warnings = [
      ...runCoreQueryRules(parsed.statements, planJson, ctx, where),
      ...checkUnclusteredRangeFilter(planJson, parsed.statements, ctx.catalog, storage, where),
      ...checkWidgetHotJson(parsed.statements, ctx.catalog, where),
      ...runRollupQueryRules(parsed.statements, ctx, where),
    ]
    return redactWarnings(env, warnings)
  } catch {
    return []
  }
}

export async function lintMetricDef(
  env: SqlLintEnv,
  metric: SingleModelMetricDef,
  where = `metric:${metric.id}`,
): Promise<SqlLintWarning[]> {
  try {
    const filter = metric.rows?.trim()
    const whereSql = filter ? ` WHERE ${filter}` : ''
    const sql = `SELECT ${metric.sql} AS _v FROM models.${ident(metric.model)}${whereSql}`
    const [ctx, parsed] = await Promise.all([loadLintSharedContext(env, false), env.parseSqlAst(sql)])
    if (parsed.kind !== 'parsed') return []
    const planJson = await env.explainPlanJson(sql)
    const warnings = [
      ...runCoreQueryRules(parsed.statements, planJson, ctx, where),
      ...runRollupQueryRules(parsed.statements, ctx, where),
    ]
    return redactWarnings(env, warnings)
  } catch {
    return []
  }
}
