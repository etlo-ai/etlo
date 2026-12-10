import type { ComparisonKind, Day, Weekday } from '@etlo/calendar'
import { ident, stripTrailingSemicolons } from '../../db/sql.ts'
import {
  filterIgnoredIds,
  hasIgnoredFilters,
  isFilterIgnored,
  stripIgnoredFilterValues,
} from '../../shared/ignores-filters.ts'
import type { PeriodLookback } from '../../shared/period-bounds.ts'
import type { QueryParam, QueryParams } from '../../shared/query-params.ts'
import type { BreakdownDef, DashboardFilter, IgnoresFilters, WidgetDef } from '../../shared/types.ts'
import {
  ANALYSIS_DAY,
  compileFilters,
  dummyFilterValues,
  type BreakdownBinding,
  type CompiledQuery,
  type FilterValues,
} from '../filters.ts'

const MAX_BREAKDOWNS = 12
const NO_BREAKDOWN_SQL = 'CAST(NULL AS VARCHAR)'
const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g

function isPlainIdentifier(name: string): boolean {
  return PLAIN_IDENTIFIER.test(name)
}

function hasBreakdownFilter(filters: readonly DashboardFilter[] | undefined): boolean {
  return (filters ?? []).some((filter) => filter.id === 'breakdown')
}

export function placeholderNames(sql: string): string[] {
  const names: string[] = []
  for (const match of sql.matchAll(PLACEHOLDER)) {
    const inner = match[1]
    if (inner === undefined) continue
    const colon = inner.indexOf(':')
    names.push((colon < 0 ? inner : inner.slice(0, colon)).trim())
  }
  return names
}

function hasBreakdownPlaceholder(sql: string): boolean {
  return placeholderNames(sql).some((name) => name === 'breakdown' || name.startsWith('breakdown.'))
}

function readsPeriod(rowsSql: string, filters: readonly DashboardFilter[] | undefined): boolean {
  const names = placeholderNames(rowsSql)
  return (filters ?? []).some((filter) => filter.type === 'date_range' && names.includes(filter.id))
}

const COMPARISON_RELATIONS: Record<ComparisonKind, string> = {
  previous: 'previous_rows',
  year_ago: 'year_ago_rows',
}

export function comparisonRelationsNamed(sql: string): ComparisonKind[] {
  const kinds = Object.keys(COMPARISON_RELATIONS) as ComparisonKind[]
  return kinds.filter((kind) => new RegExp(`(?<![.\\w])${COMPARISON_RELATIONS[kind]}\\b`, 'i').test(sql))
}

function comparisonRelationProblem(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
): string | null {
  if (widget.rows === undefined || readsPeriod(widget.rows, filters)) return null
  const [kind] = comparisonRelationsNamed(widget.sql ?? '')
  if (kind === undefined) return null
  return `sql reads ${COMPARISON_RELATIONS[kind]}, but rows reads no period, so there is no comparison period; read the dashboard's date filter in rows (where {{period: created_at}}), or remove ${COMPARISON_RELATIONS[kind]} from sql`
}

function breakdownListProblem(breakdowns: readonly BreakdownDef[]): string | null {
  if (breakdowns.length === 0) {
    return 'breakdowns is empty; list at least one column or leave breakdowns out'
  }
  if (breakdowns.length > MAX_BREAKDOWNS) {
    return `breakdowns lists ${breakdowns.length} columns; keep it to ${MAX_BREAKDOWNS} or fewer`
  }
  const seen = new Set<string>()
  for (const entry of breakdowns) {
    if (!isPlainIdentifier(entry.column)) {
      return `breakdowns column "${entry.column}" must be a plain column name (letters, digits, underscores, starting with a letter or underscore)`
    }
    const lower = entry.column.toLowerCase()
    if (seen.has(lower)) {
      return `breakdowns lists "${entry.column}" more than once; name each column once`
    }
    seen.add(lower)
  }
  return null
}

function breakdownDefaultProblem(widget: WidgetDef): string | null {
  if (widget.breakdown === undefined) return null
  const list = widget.breakdowns
  if (!list || list.length === 0) {
    return `breakdown "${widget.breakdown}" requires a breakdowns list; declare breakdowns or remove breakdown`
  }
  if (!list.some((entry) => entry.column === widget.breakdown)) {
    const allowed = list.map((entry) => entry.column).join(', ')
    return `breakdown "${widget.breakdown}" is not in breakdowns (${allowed}); pick one from breakdowns or leave breakdown unset`
  }
  return null
}

function breakdownPlaceholderProblem(widget: WidgetDef): string | null {
  const usesPlaceholder = hasBreakdownPlaceholder(widget.sql ?? '')
  if (widget.breakdowns !== undefined && !usesPlaceholder) {
    return 'breakdowns is declared, so the query must use {{breakdown}} where the breakdown column goes'
  }
  if (usesPlaceholder && widget.breakdowns === undefined) {
    return '{{breakdown}} needs a breakdowns list on the widget; declare breakdowns or remove {{breakdown}}'
  }
  if (widget.breakdowns !== undefined && !widget.series) {
    return 'breakdowns requires series to name the result column that {{breakdown}} fills'
  }
  return null
}

function breakdownUsageProblem(widget: WidgetDef, filterNamedBreakdown: boolean): string | null {
  if (filterNamedBreakdown) {
    const declaresBreakdown = widget.breakdowns !== undefined || widget.breakdown !== undefined
    if (!declaresBreakdown) return null
    return 'This dashboard has a filter with id "breakdown"; rename that filter before declaring breakdowns on a widget'
  }
  if (widget.rows !== undefined && hasBreakdownPlaceholder(widget.rows)) {
    return "{{breakdown}} belongs in the widget's sql, not in rows"
  }
  return breakdownPlaceholderProblem(widget)
}

export function declarationStructureProblem(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
): string | null {
  const usage = breakdownUsageProblem(widget, hasBreakdownFilter(filters))
  if (usage) return usage
  if (widget.breakdowns !== undefined) {
    const listProblem = breakdownListProblem(widget.breakdowns)
    if (listProblem) return listProblem
  }
  const defaultProblem = breakdownDefaultProblem(widget)
  if (defaultProblem) return defaultProblem
  if (widget.rows !== undefined && widget.rows.trim() === '') {
    return 'rows is empty; write one SELECT query or remove rows'
  }
  return comparisonRelationProblem(widget, filters)
}

function assertNoBreakdownFilterConflict(widget: WidgetDef, breakdown: string | null) {
  if (widget.breakdowns !== undefined || widget.breakdown !== undefined || breakdown !== null) {
    throw new Error(
      'This dashboard has a filter with id "breakdown"; rename that filter before declaring breakdowns on a widget',
    )
  }
}

function pickAllowedBreakdown(
  breakdowns: readonly BreakdownDef[],
  chosen: string | null,
  overrideSql?: string,
): BreakdownBinding {
  if (chosen === null) return { column: null, sql: NO_BREAKDOWN_SQL }
  const allowed = breakdowns.map((entry) => entry.column)
  if (!allowed.includes(chosen) || !isPlainIdentifier(chosen)) {
    throw new Error(`Breakdown "${chosen}" is not in breakdowns (${allowed.join(', ')})`)
  }
  return { column: chosen, sql: overrideSql ?? ident(chosen) }
}

export function ownBreakdown(widget: WidgetDef): string | null {
  return widget.breakdowns === undefined ? null : (widget.breakdown ?? null)
}

export function resolveBreakdown(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  breakdown: string | null,
  overrideSql?: string,
): BreakdownBinding | undefined {
  if (hasBreakdownFilter(filters)) {
    assertNoBreakdownFilterConflict(widget, breakdown)
    return undefined
  }
  if (widget.breakdowns === undefined) {
    if (breakdown !== null) {
      throw new Error(`This widget has no breakdowns list; breakdown "${breakdown}" is not allowed`)
    }
    return undefined
  }
  return pickAllowedBreakdown(widget.breakdowns, breakdown, overrideSql)
}

export interface ComparisonRelation {
  kind: ComparisonKind
  name: string
  query: CompiledQuery
}

function composeRowsQuery(
  rowsSql: string,
  widgetSql: string,
  rowsWhere?: string,
  comparisons: readonly ComparisonRelation[] = [],
): string {
  const relation = (name: string, sql: string) => {
    const clean = stripTrailingSemicolons(sql).trim()
    const body = rowsWhere ? `SELECT * FROM (\n${clean}\n) AS _r WHERE ${rowsWhere}` : clean
    return `${name} AS (\n${body}\n)`
  }
  const relations = [
    relation('rows', rowsSql),
    ...comparisons.map((comparison) => relation(comparison.name, comparison.query.sql)),
  ]
  const cleanSql = stripTrailingSemicolons(widgetSql).trim()
  return `WITH ${relations.join(', ')}\nSELECT * FROM (\n${cleanSql}\n) AS _q`
}

export interface PeriodCompileOptions {
  periodAs?: ComparisonKind
  periodLookback?: PeriodLookback
  unclippedComparison?: boolean
  periodFilterId?: string
  weekStart?: Weekday
}

export function compileWidgetRows(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  values: FilterValues,
  today: Day,
  paramStart = 0,
  periodOptions?: PeriodCompileOptions,
): CompiledQuery {
  if (widget.rows === undefined || widget.rows.trim() === '') {
    throw new Error('rows is empty; write one SELECT query or remove rows')
  }
  if (!hasBreakdownFilter(filters) && hasBreakdownPlaceholder(widget.rows)) {
    throw new Error("{{breakdown}} belongs in the widget's sql, not in rows")
  }
  const effectiveValues = stripIgnoredFilterValues(widget.ignoresFilters, values)
  return compileFilters(widget.rows, filters ? [...filters] : undefined, effectiveValues, today, {
    paramStart,
    ...periodOptions,
  })
}

export function compileComparisonRows(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  values: FilterValues,
  today: Day,
  kind: ComparisonKind,
  paramStart: number,
  weekStart?: Weekday,
): ComparisonRelation | null {
  if (widget.rows === undefined || !readsPeriod(widget.rows, filters)) return null
  const effectiveValues = stripIgnoredFilterValues(widget.ignoresFilters, values)
  const query = compileFilters(widget.rows, filters ? [...filters] : undefined, effectiveValues, today, {
    paramStart,
    periodAs: kind,
    weekStart,
  })
  return { kind, name: COMPARISON_RELATIONS[kind], query }
}

function compileComparisonsNamed(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  values: FilterValues,
  today: Day,
  paramStart: number,
  weekStart?: Weekday,
): { relations: ComparisonRelation[]; params: QueryParams } {
  const relations: ComparisonRelation[] = []
  let params: QueryParams = {}
  for (const kind of comparisonRelationsNamed(widget.sql ?? '')) {
    const start = paramStart + Object.keys(params).length
    const relation = compileComparisonRows(widget, filters, values, today, kind, start, weekStart)
    if (relation === null) continue
    relations.push(relation)
    params = { ...params, ...relation.query.params }
  }
  return { relations, params }
}

type BreakdownSqlBuilder = (bind: (value: QueryParam) => string) => string

export interface WidgetCompileOptions extends PeriodCompileOptions {
  breakdown: string | null
  breakdownSql?: string | BreakdownSqlBuilder
  grainSql?: string
  rowsWhere?: string
  rowsParams?: QueryParams
  narrowings?: readonly { column: string; value: string | number | boolean | null }[]
}

function resolveBreakdownSql(
  breakdownSql: string | BreakdownSqlBuilder | undefined,
  paramStart: number,
): { sql: string | undefined; params: QueryParams; nextParam: number } {
  if (typeof breakdownSql !== 'function') {
    return { sql: breakdownSql, params: {}, nextParam: paramStart }
  }
  let count = paramStart
  const params: QueryParams = {}
  const sql = breakdownSql((value) => {
    const name = `p${++count}`
    params[name] = value
    return `$${name}`
  })
  return { sql, params, nextParam: count }
}

function applyIgnoredMetadata(
  query: CompiledQuery,
  ignoresFilters: IgnoresFilters | undefined,
): CompiledQuery {
  if (!hasIgnoredFilters(ignoresFilters)) return query
  return {
    ...query,
    filters: filterIgnoredIds(ignoresFilters, query.filters),
    grainFilter:
      query.grainFilter !== null && isFilterIgnored(ignoresFilters, query.grainFilter)
        ? null
        : query.grainFilter,
  }
}

function mergeComposedQueries(
  rowsQuery: CompiledQuery,
  comparisons: readonly ComparisonRelation[],
  sqlQuery: CompiledQuery,
  extraParams: QueryParams,
  rowsWhere: string | undefined,
  ignoresFilters: IgnoresFilters | undefined,
): CompiledQuery {
  const mergedFilters = [...new Set([...rowsQuery.filters, ...sqlQuery.filters])].sort()
  return applyIgnoredMetadata(
    {
      sql: composeRowsQuery(rowsQuery.sql, sqlQuery.sql, rowsWhere, comparisons),
      params: { ...rowsQuery.params, ...extraParams, ...sqlQuery.params },
      filters: mergedFilters,
      grain: sqlQuery.grain ?? rowsQuery.grain,
      grainFilter: sqlQuery.grainFilter ?? rowsQuery.grainFilter,
      grainColumn: sqlQuery.grainColumn ?? rowsQuery.grainColumn,
      comparison: sqlQuery.comparison ?? rowsQuery.comparison ?? comparisons[0]?.query.comparison ?? null,
      breakdown: sqlQuery.breakdown,
      boundsByPlaceholder: new Map([
        ...rowsQuery.boundsByPlaceholder,
        ...comparisons.flatMap((comparison) => [...comparison.query.boundsByPlaceholder]),
        ...sqlQuery.boundsByPlaceholder,
      ]),
    },
    ignoresFilters,
  )
}

function compileStandaloneQuery(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  effectiveValues: FilterValues,
  today: Day,
  options: WidgetCompileOptions,
): CompiledQuery {
  const built = resolveBreakdownSql(options.breakdownSql, 0)
  const breakdown = resolveBreakdown(widget, filters, options.breakdown, built.sql)
  const compiled = compileFilters(
    widget.sql ?? '',
    filters ? [...filters] : undefined,
    effectiveValues,
    today,
    {
      breakdown,
      grainSql: options.grainSql,
      paramStart: built.nextParam,
      periodAs: options.periodAs,
      periodLookback: options.periodLookback,
      unclippedComparison: options.unclippedComparison,
      periodFilterId: options.periodFilterId,
      weekStart: options.weekStart,
    },
  )
  const params = { ...built.params, ...compiled.params }
  return applyIgnoredMetadata({ ...compiled, params }, widget.ignoresFilters)
}

function compileComposedQuery(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  effectiveValues: FilterValues,
  today: Day,
  options: WidgetCompileOptions,
): CompiledQuery {
  const rowsQuery = compileWidgetRows(widget, filters, effectiveValues, today, 0, options)
  const rowsParams = options.rowsParams ?? {}
  const afterRows = Object.keys(rowsQuery.params).length + Object.keys(rowsParams).length
  const comparisons = compileComparisonsNamed(
    widget,
    filters,
    effectiveValues,
    today,
    afterRows,
    options.weekStart,
  )
  const afterComparisons = afterRows + Object.keys(comparisons.params).length
  const built = resolveBreakdownSql(options.breakdownSql, afterComparisons)
  const breakdown = resolveBreakdown(widget, filters, options.breakdown, built.sql)
  const sqlQuery = compileFilters(
    widget.sql ?? '',
    filters ? [...filters] : undefined,
    effectiveValues,
    today,
    {
      breakdown,
      grainSql: options.grainSql,
      paramStart: built.nextParam,
      periodAs: options.periodAs,
      periodLookback: options.periodLookback,
      unclippedComparison: options.unclippedComparison,
      periodFilterId: options.periodFilterId,
      weekStart: options.weekStart,
    },
  )
  return mergeComposedQueries(
    rowsQuery,
    comparisons.relations,
    sqlQuery,
    { ...rowsParams, ...comparisons.params, ...built.params },
    options.rowsWhere,
    widget.ignoresFilters,
  )
}

export function compileWidgetQuery(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  values: FilterValues,
  today: Day,
  options: WidgetCompileOptions = { breakdown: ownBreakdown(widget) },
): CompiledQuery {
  const effectiveValues = stripIgnoredFilterValues(widget.ignoresFilters, values)
  if (widget.rows === undefined) {
    return compileStandaloneQuery(widget, filters, effectiveValues, today, options)
  }
  return compileComposedQuery(widget, filters, effectiveValues, today, options)
}

function sampleBreakdownForAnalysis(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
): string | null {
  const firstBreakdown = widget.breakdowns?.[0]?.column
  if (firstBreakdown === undefined || hasBreakdownFilter(filters)) return ownBreakdown(widget)
  return widget.breakdown ?? firstBreakdown
}

export function compileWidgetForAnalysis(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
): string {
  const filterList = filters ? [...filters] : undefined
  const values = dummyFilterValues(filterList)
  const sampleBreakdown = sampleBreakdownForAnalysis(widget, filters)
  try {
    return compileWidgetQuery(widget, filters, values, ANALYSIS_DAY, { breakdown: sampleBreakdown }).sql
  } catch {
    if (widget.rows !== undefined && widget.rows.trim() !== '') {
      return composeRowsQuery(widget.rows, widget.sql ?? '')
    }
    return widget.sql ?? ''
  }
}
