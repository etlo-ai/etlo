import type { SqlAstExpression, SqlAstQueryNode, SqlAstStatement } from '../../db/sql-ast.ts'
import { isMetricWidget, type DashboardDef, type WidgetDef } from '../../shared/types.ts'
import {
  collectJoinConditions,
  collectSelectContexts,
  isRecord,
  lowerText,
  referencedCatalogTables,
  resolveColumnType,
  stringLiteralText,
  walkAstExpressions,
  type CatalogIndex,
  type SqlLintWarning,
} from './ast.ts'
import { parseExplainPlan, planCardinality, walkPlanNodes, type ExplainPlanNode } from './plan-rules.ts'
import { resolvedPlanCardinality } from './plan-tree.ts'
import { hasAggregateCall } from './storage-rules.ts'

const UNBOUNDED_TABLE_ROW_THRESHOLD = 50
const UNBOUNDED_CHART_ROW_THRESHOLD = 5_000
const SLOW_JOIN_PAIR_THRESHOLD = 10_000_000

const CLOCK_FNS = new Set([
  'now',
  'current_date',
  'current_timestamp',
  'today',
  'get_current_timestamp',
  'transaction_timestamp',
  'localtimestamp',
  'current_localtime',
])
const CLOCK_KEYWORDS = new Set(['current_date', 'current_timestamp', 'localtimestamp', 'current_localtime'])
const RELATIVE_DATE_LITERALS = new Set(['today', 'yesterday', 'tomorrow'])
const TIME_SERIES_TYPES = new Set(['line', 'area', 'bar'])
const UNBOUNDED_CHART_TYPES = new Set(['scatter', 'line', 'bar', 'area'])
const SLOW_PLAN_OPS = new Set(['NESTED_LOOP_JOIN', 'BLOCKWISE_NL_JOIN', 'CROSS_PRODUCT'])
const SINGLE_ROW_PLAN_OPS = new Set(['UNGROUPED_AGGREGATE', 'DUMMY_SCAN', 'EMPTY_RESULT'])
const CARD_ONE_PLAN_OPS = new Set([
  'LIMIT',
  'TOP_N',
  'STREAMING_LIMIT',
  'COLUMN_DATA_SCAN',
  'EXPRESSION_GET',
  'CTE_SCAN',
])
const PASSTHROUGH_PLAN_OPS = new Set(['PROJECTION', 'FILTER'])
const CHART_BOUNDED_OPS = new Set([
  'HASH_GROUP_BY',
  'PERFECT_HASH_GROUP_BY',
  'UNGROUPED_AGGREGATE',
  'LIMIT',
  'TOP_N',
  'STREAMING_LIMIT',
])
const CHART_SPINE_PASSTHROUGH_OPS = new Set(['PROJECTION', 'FILTER', 'ORDER_BY'])
const ORDER_MODIFIERS = new Set(['ORDER_MODIFIER'])
const LIMIT_MODIFIERS = new Set(['LIMIT_MODIFIER', 'LIMIT_PERCENT_MODIFIER'])

function hasNonAsofJoinOrSubquery(statements: readonly SqlAstStatement[]): { asof: boolean; other: boolean } {
  const state = { asof: false, other: false }
  const walk = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (!isRecord(value)) return
    if (value.type === 'JOIN') {
      if (lowerText(value.ref_type) === 'asof') state.asof = true
      else state.other = true
    }
    if (value.class === 'SUBQUERY') state.other = true
    for (const child of Object.values(value)) walk(child)
  }
  walk(statements)
  return state
}

function isSingleRowPlanBranch(node: ExplainPlanNode): boolean {
  if (SINGLE_ROW_PLAN_OPS.has(node.name)) return true
  if (CARD_ONE_PLAN_OPS.has(node.name)) {
    const card = planCardinality(node)
    return card !== null && card <= 1
  }
  if (!PASSTHROUGH_PLAN_OPS.has(node.name)) return false
  const only = node.children.length === 1 ? node.children[0] : undefined
  return only !== undefined && isSingleRowPlanBranch(only)
}

function isScalarCrossProduct(node: ExplainPlanNode): boolean {
  return node.children.some(isSingleRowPlanBranch)
}

const SMALL_MODEL_UNKNOWN_CARD_ROWS = 50_000

function exceedsQuadraticPairThreshold(node: ExplainPlanNode, builtRows?: number): boolean {
  const [left, right] = node.children
  if (!left || !right) return builtRows === undefined || builtRows >= SMALL_MODEL_UNKNOWN_CARD_ROWS
  const leftCard = resolvedPlanCardinality(left)
  const rightCard = resolvedPlanCardinality(right)
  if (leftCard === null || rightCard === null) {
    return builtRows === undefined || builtRows >= SMALL_MODEL_UNKNOWN_CARD_ROWS
  }
  return leftCard * rightCard >= SLOW_JOIN_PAIR_THRESHOLD
}

function shouldReportPlanOp(node: ExplainPlanNode, skipNljForAsof: boolean, builtRows?: number): boolean {
  if (!SLOW_PLAN_OPS.has(node.name)) return false
  if (node.name === 'CROSS_PRODUCT' && isScalarCrossProduct(node)) return false
  if (node.name === 'NESTED_LOOP_JOIN' && skipNljForAsof) return false
  return exceedsQuadraticPairThreshold(node, builtRows)
}

export function checkSlowJoinPlan(
  planJson: string | null,
  statements: readonly SqlAstStatement[],
  where: string,
  builtRows?: number,
): SqlLintWarning[] {
  const roots = parseExplainPlan(planJson)
  if (roots.length === 0) return []
  const joins = hasNonAsofJoinOrSubquery(statements)
  const skipNljForAsof = joins.asof && !joins.other
  const found = new Set<string>()
  walkPlanNodes(roots, (node) => {
    if (shouldReportPlanOp(node, skipNljForAsof, builtRows)) found.add(node.name)
  })
  if (found.size === 0) return []
  const operators = [...found].sort().join(', ')
  return [
    {
      code: 'slow-join-plan',
      where,
      message: `DuckDB query plan uses ${operators}, which scales quadratically on larger inputs.`,
      fix: 'Use ASOF JOIN for timestamp/range lookups, or rewrite as an equi-join or SEMI JOIN (WHERE EXISTS / IN).',
    },
  ]
}

function relativeDateCastLabel(expr: SqlAstExpression): string | null {
  if (expr.class !== 'CAST') return null
  const typeExpr = isRecord(expr.type_expr) ? expr.type_expr : null
  const targetType = lowerText(typeExpr?.type_name)
  if (targetType !== 'date' && !targetType.startsWith('timestamp')) return null
  const lit = stringLiteralText(expr.child)?.trim().toLowerCase()
  return lit !== undefined && RELATIVE_DATE_LITERALS.has(lit) ? `${targetType} '${lit}'` : null
}

function collectClockHitsInExpr(
  expr: SqlAstExpression,
  hasColumn: (name: string) => boolean,
  found: Set<string>,
) {
  if (expr.class === 'FUNCTION' && CLOCK_FNS.has(lowerText(expr.function_name))) {
    found.add(lowerText(expr.function_name))
    return
  }
  const relCast = relativeDateCastLabel(expr)
  if (relCast !== null) {
    found.add(relCast)
    return
  }
  if (expr.class === 'COLUMN_REF' && expr.column_names?.length === 1) {
    const col = lowerText(expr.column_names[0])
    if (CLOCK_KEYWORDS.has(col) && !hasColumn(col)) found.add(col)
  }
}

export function checkMissingClock(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  widget: WidgetDef,
  where: string,
): SqlLintWarning[] {
  if (widget.clock === 'day' || widget.clock === 'hour' || widget.completePeriodsOnly === true) return []
  const found = new Set<string>()
  for (const ctx of collectSelectContexts(statements, catalog)) {
    const joinConditions: SqlAstExpression[] = []
    collectJoinConditions(ctx.node.from_table, joinConditions)
    const parts = [
      ctx.node.select_list,
      ctx.node.where_clause,
      ctx.node.group_expressions,
      ctx.node.having,
      ctx.node.qualify,
      ctx.node.modifiers,
      ...joinConditions,
    ]
    const hasColumn = (name: string) => resolveColumnType([name], ctx.relations) !== null
    walkAstExpressions(parts, (expr) => collectClockHitsInExpr(expr, hasColumn, found), true)
  }
  if (found.size === 0) return []
  const names = [...found].sort().join(', ')
  return [
    {
      code: 'missing-clock',
      where,
      message: `Widget query calls ${names} without clock: "day" or "hour", so cached results can become stale.`,
      fix: 'Set clock: "day" (date-level freshness) or clock: "hour" (intra-day freshness) on the widget.',
    },
  ]
}

function unwrappedRowsSubquery(root: SqlAstQueryNode): SqlAstQueryNode | null {
  const from = root.from_table
  if (!from || from.type !== 'SUBQUERY' || from.alias !== '_q') return null
  return from.subquery?.node ?? null
}

function effectiveWidgetSelectNode(
  statements: readonly SqlAstStatement[],
  widget: WidgetDef,
): SqlAstQueryNode | null {
  const root = statements[0]?.node
  if (!root) return null
  if (!widget.rows?.trim()) return root
  return unwrappedRowsSubquery(root) ?? root
}

function hasTopLevelModifier(
  statements: readonly SqlAstStatement[],
  widget: WidgetDef,
  modifierTypes: ReadonlySet<string>,
): boolean {
  const modifiers = effectiveWidgetSelectNode(statements, widget)?.modifiers
  if (!Array.isArray(modifiers)) return false
  return modifiers.some((mod) => isRecord(mod) && typeof mod.type === 'string' && modifierTypes.has(mod.type))
}

export function checkMissingTimeOrder(
  statements: readonly SqlAstStatement[],
  widget: WidgetDef,
  hasGrainPlaceholder: boolean,
  where: string,
): SqlLintWarning[] {
  if (!TIME_SERIES_TYPES.has(widget.type) || !hasGrainPlaceholder) return []
  if (hasTopLevelModifier(statements, widget, ORDER_MODIFIERS)) return []
  return [
    {
      code: 'missing-time-order',
      where,
      message: `Time-series ${widget.type} widget uses {{grain: ...}} without ORDER BY, so buckets may render out of chronological order.`,
      fix: 'Add ORDER BY 1 (or ORDER BY the time bucket column) at the end of the query.',
    },
  ]
}

function hasGroupBy(node: SqlAstQueryNode): boolean {
  return (node.group_expressions?.length ?? 0) > 0 || node.aggregate_handling === 'FORCE_AGGREGATES'
}

function isSingleRowAggregateQuery(statements: readonly SqlAstStatement[], widget: WidgetDef): boolean {
  const root = effectiveWidgetSelectNode(statements, widget)
  if (!root || root.type !== 'SELECT_NODE') return false
  if (hasGroupBy(root)) return false
  return hasAggregateCall(root.select_list)
}

function isLowCardGroupedPlan(
  statements: readonly SqlAstStatement[],
  widget: WidgetDef,
  planJson: string | null | undefined,
): boolean {
  if (!planJson) return false
  const root = effectiveWidgetSelectNode(statements, widget)
  if (!root || root.type !== 'SELECT_NODE' || !hasGroupBy(root)) return false
  const top = parseExplainPlan(planJson)[0]
  if (!top) return false
  const card = planCardinality(top)
  return card !== null && card < UNBOUNDED_TABLE_ROW_THRESHOLD
}

export function checkUnboundedTable(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  widget: WidgetDef,
  where: string,
  planJson?: string | null,
): SqlLintWarning[] {
  if (widget.type !== 'table' || hasTopLevelModifier(statements, widget, LIMIT_MODIFIERS)) return []
  if (isSingleRowAggregateQuery(statements, widget)) return []
  if (isLowCardGroupedPlan(statements, widget, planJson)) return []
  const large = referencedCatalogTables(statements, catalog).find(
    (info) => info.rows !== null && info.rows >= UNBOUNDED_TABLE_ROW_THRESHOLD,
  )
  if (!large) return []
  return [
    {
      code: 'unbounded-table',
      where,
      message: `Table widget has no LIMIT over ${large.displayName} (${large.rows} rows).`,
      fix: 'Add an explicit ORDER BY ... LIMIT N (for example LIMIT 50 or LIMIT 100) to bound the table query.',
    },
  ]
}

function isCteScanSpine(node: ExplainPlanNode): boolean {
  if (node.name === 'CTE_SCAN') return true
  if (!CHART_SPINE_PASSTHROUGH_OPS.has(node.name) || node.children.length !== 1) return false
  const child = node.children[0]
  return child !== undefined && isCteScanSpine(child)
}

function isBoundedCteNode(node: ExplainPlanNode): boolean {
  const [body, consumer] = node.children
  if (consumer === undefined) return false
  if (isBoundedChartNode(consumer)) return true
  return body !== undefined && isCteScanSpine(consumer) && isBoundedChartNode(body)
}

function isBoundedChartNode(node: ExplainPlanNode): boolean {
  if (CHART_BOUNDED_OPS.has(node.name)) return true
  const card = planCardinality(node)
  if (card !== null && card < UNBOUNDED_CHART_ROW_THRESHOLD) return true
  if (node.name === 'CTE') return isBoundedCteNode(node)
  if (!CHART_SPINE_PASSTHROUGH_OPS.has(node.name) || node.children.length !== 1) return false
  const child = node.children[0]
  return child !== undefined && isBoundedChartNode(child)
}

function isBoundedChartPlan(planJson: string | null | undefined): boolean {
  if (!planJson) return false
  const top = parseExplainPlan(planJson)[0]
  return top !== undefined && isBoundedChartNode(top)
}

export function checkUnboundedChartRows(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  widget: WidgetDef,
  where: string,
  planJson?: string | null,
): SqlLintWarning[] {
  if (!UNBOUNDED_CHART_TYPES.has(widget.type) || hasTopLevelModifier(statements, widget, LIMIT_MODIFIERS)) {
    return []
  }
  if (isBoundedChartPlan(planJson)) return []
  const root = effectiveWidgetSelectNode(statements, widget)
  if (root && root.type === 'SELECT_NODE') {
    if (hasGroupBy(root) || hasAggregateCall(root.select_list)) return []
  }
  const large = referencedCatalogTables(statements, catalog).find(
    (info) => info.rows !== null && info.rows >= UNBOUNDED_CHART_ROW_THRESHOLD,
  )
  if (!large) return []
  return [
    {
      code: 'unbounded-chart-rows',
      where,
      message: `${widget.type} widget plots raw rows from ${large.displayName} (${large.rows} rows) without GROUP BY or LIMIT.`,
      fix: 'Aggregate rows with GROUP BY (e.g. time bucket or bin) or add ORDER BY ... LIMIT to bound the chart.',
    },
  ]
}

export function checkRedundantFilterMap(
  widget: WidgetDef,
  filters: DashboardDef['filters'],
  where: string,
): SqlLintWarning[] {
  if (!isMetricWidget(widget) || !widget.filterMap) return []
  const all = filters ?? []
  const dateIds = all.filter((filter) => filter.type === 'date_range').map((filter) => filter.id)
  const grainIds = all.filter((filter) => filter.type === 'grain').map((filter) => filter.id)
  const nonRedundantIds = new Set<string>([
    ...(widget.period !== undefined || dateIds.length > 1 ? dateIds : []),
    ...(widget.grain !== undefined || grainIds.length > 1 ? grainIds : []),
  ])
  const redundant = Object.entries(widget.filterMap).filter(
    ([key, value]) => key === value && !nonRedundantIds.has(value),
  )
  if (redundant.length === 0) return []
  const pairs = redundant.map(([key, value]) => `${key}: "${value}"`).join(', ')
  return [
    {
      code: 'redundant-filter-map',
      where,
      message: `Metric widget filterMap maps identical key(s) (${pairs}); matching filter IDs map to dimensions automatically.`,
      fix: 'Remove identity entries from filterMap (or omit filterMap when all filter IDs match dimension keys).',
    },
  ]
}

const CONDITION_FILTER_TYPES = new Set(['select', 'text', 'number'])
const COLUMN_REF_PART = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*|"[^"\u0000]+")`
const BARE_FILTER_COMPARISON = new RegExp(
  String.raw`(?:(${COLUMN_REF_PART}(?:\.${COLUMN_REF_PART}){0,3})\s+)?((?<![!<>])=|(?<!\bnot\s+)\bin)\s*\{\{\s*([a-z][a-z0-9_]{0,62})\s*\}\}`,
  'gi',
)

function bareFilterDisabledFeatures(types: ReadonlySet<string>): string {
  const hasSelect = types.has('select')
  const hasCondition = types.has('text') || types.has('number')
  if (hasSelect && hasCondition) return 'Exclude, operators, and blank filtering'
  if (hasCondition) return 'operators and blank filtering'
  return 'Exclude and blank filtering'
}

export function checkBareFilterPlaceholder(
  rawWidgetSql: string,
  filters: DashboardDef['filters'],
  where: string,
): SqlLintWarning[] {
  if (!rawWidgetSql.includes('{{')) return []
  const typesById = new Map(
    (filters ?? [])
      .filter((filter) => CONDITION_FILTER_TYPES.has(filter.type))
      .map((filter) => [filter.id, filter.type]),
  )
  if (typesById.size === 0) return []
  const found = new Map<string, string>()
  const matchedTypes = new Set<string>()
  for (const match of rawWidgetSql.matchAll(BARE_FILTER_COMPARISON)) {
    const column = match[1]
    const id = match[3]
    if (id === undefined || found.has(id)) continue
    const type = typesById.get(id)
    if (type === undefined) continue
    found.set(id, column ?? 'col')
    matchedTypes.add(type)
  }
  if (found.size === 0) return []
  const entries = [...found.entries()]
  const listed = entries.map(([id]) => `{{${id}}}`).join(', ')
  const examples = entries.map(([id, col]) => `{{${id}: ${col}}}`).join(', ')
  const disabled = bareFilterDisabledFeatures(matchedTypes)
  return [
    {
      code: 'bare-filter-placeholder',
      where,
      message: `Bare filter placeholder(s) (${listed}) disable ${disabled} on those filters.`,
      fix: `Rewrite as column-bound placeholder(s) (${examples}) so condition-level filtering unlocks automatically.`,
    },
  ]
}

const TABULAR_WIDGET_TYPES = new Set(['table', 'pivot', 'cohort'])

export function checkShortTableHeight(widget: WidgetDef, where: string): SqlLintWarning[] {
  if (!TABULAR_WIDGET_TYPES.has(widget.type) || widget.height !== 'short') return []
  return [
    {
      code: 'short-table-height',
      where,
      message: `${widget.type[0]?.toUpperCase() ?? ''}${widget.type.slice(1)} widget "${widget.id}" uses height: "short", which clips tabular bodies to ~1 visible row.`,
      fix: 'Use height: "medium" for compact 3–6 row tables or height: "tall" (the default) for larger tables.',
    },
  ]
}

function hasNonEmptyFilterDefault(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  return true
}

export function checkIgnoresFiltersDefaults(
  widget: WidgetDef,
  filters: DashboardDef['filters'],
  where: string,
): SqlLintWarning[] {
  if (widget.ignoresFilters !== true) return []
  const activeDefaults = (filters ?? []).filter(
    (filter) =>
      filter.type !== 'date_range' && filter.type !== 'grain' && hasNonEmptyFilterDefault(filter.default),
  )
  if (activeDefaults.length === 0) return []
  const listed = activeDefaults.map((f) => `${f.id}=${JSON.stringify(f.default)}`).join(', ')
  return [
    {
      code: 'ignores-filters-keeps-defaults',
      where,
      message: `ignoresFilters: true pins ignored filters to their non-empty defaults (${listed}), not unfiltered.`,
      fix: 'If this widget must bypass those defaults completely (unfiltered), use a SQL widget omitting those filter placeholders. If pinning to defaults is intended, keep as-is.',
    },
  ]
}

export function checkSelectBlankDefault(filters: DashboardDef['filters']): SqlLintWarning[] {
  const warnings: SqlLintWarning[] = []
  for (const filter of filters ?? []) {
    if (filter.type !== 'select' || !Array.isArray(filter.default)) continue
    if (filter.default.includes(null) && filter.default.includes('')) {
      warnings.push({
        code: 'select-blank-default',
        where: `filter:${filter.id}`,
        message: 'Select filter default mixes null and "" for blank values.',
        fix: 'Use [null] alone for blank/unassigned select defaults.',
      })
    }
  }
  return warnings
}

export function checkExcessiveTextBlocks(dashboard: DashboardDef): SqlLintWarning[] {
  const texts = dashboard.blocks.filter((block) => block.type === 'text')
  const widgets = dashboard.blocks.filter((block) => block.type !== 'text')
  if (texts.length < 2 || texts.length < widgets.length) return []
  return [
    {
      code: 'excessive-text-blocks',
      where: `dashboard:${dashboard.id}`,
      message: `Dashboard has ${texts.length} text blocks for ${widgets.length} widgets.`,
      fix: 'Use text blocks sparingly for top-level headings or executive summaries, not one per widget.',
    },
  ]
}

export function checkGrainAutoDefault(filters: DashboardDef['filters']): SqlLintWarning[] {
  const all = filters ?? []
  if (!all.some((f) => f.type === 'date_range')) return []
  const warnings: SqlLintWarning[] = []
  for (const filter of all) {
    if (filter.type !== 'grain' || filter.default !== undefined) continue
    warnings.push({
      code: 'grain-missing-auto-default',
      where: `filter:${filter.id}`,
      message: `Grain filter "${filter.id}" has no default alongside a date_range filter.`,
      fix: 'Set default: "auto" on the grain filter so bucket resolution adapts automatically to the selected date range.',
    })
  }
  return warnings
}
