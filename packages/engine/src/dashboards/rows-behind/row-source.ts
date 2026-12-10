import { autoGrain, MONDAY, type Day, type Grain, type Weekday } from '@etlo/calendar'
import { ident, stripTrailingSemicolons } from '../../db/sql.ts'
import type { Warehouse } from '../../db/warehouse.ts'
import {
  buildLatestScopeCtes,
  buildLeafPredicates,
  ParamBinder,
  resolveFilterList,
  type LeafNarrowing,
  type ResolvedFilter,
  type ResolvedLeafLeg,
} from '../../metrics/index.ts'
import { periodValue, resolvePeriodRange, type DayRange } from '../../shared/period-bounds.ts'
import type { QueryParams } from '../../shared/query-params.ts'
import type { QueryResult, WidgetDef } from '../../shared/types.ts'
import {
  collectMetricFilterInputs,
  compileResolvedRows,
  effectiveWidget,
  type MetricRowSource,
  type ResolvedWidget,
} from '../compile/index.ts'
import type { CompiledQuery, FilterValues } from '../filters.ts'
import { deduplicateNarrowings, sqlColumnResolver, type ColumnResolver } from './mapping.ts'
import { inspectRowColumns, type SchemaCacheScope } from './schema.ts'
import {
  columnPredicate,
  createParamBinder,
  type CompiledNarrowings,
  type ExploreNarrowing,
  type ParamBinderFn,
} from './schemas.ts'

export interface PointPredicates {
  preLatest: string[]
  postLatest: string[]
}

export interface SqlPreparedSource {
  readonly kind: 'sql'
  readonly widget: WidgetDef
  readonly compiledRows: CompiledQuery
  readonly columns: QueryResult['columns']
  readonly narrowed: CompiledNarrowings
  readonly resolver: ColumnResolver
}

export interface MetricPreparedSource {
  readonly kind: 'metric'
  readonly widget: WidgetDef
  readonly metricSource: MetricRowSource
  readonly leaf: ResolvedLeafLeg
  readonly period: string | null
  readonly grain: Grain | null
  readonly filters: ResolvedFilter[]
  readonly narrowed: CompiledNarrowings
  readonly leafNarrowings: LeafNarrowing[]
  readonly allowPhysicalColumns: boolean
  readonly resolver: ColumnResolver
}

export type PreparedRowSource = SqlPreparedSource | MetricPreparedSource

export function metricMetaResolver(source: MetricRowSource): ColumnResolver | null {
  if (source.leaves.length === 0) return null
  const allowed = new Set(source.allowedDimensions)
  const available = [...source.allowedDimensions]
  return {
    available,
    resolveGrain: () => ({ found: 'period' }),
    resolveX: (x) => (allowed.has(x) ? { found: x } : { missing: x }),
    resolveSeries(widget, query) {
      if (widget.series === undefined) return { kind: 'none' }
      if (query.breakdown !== null && allowed.has(query.breakdown)) {
        return { kind: 'breakdown', column: query.breakdown }
      }
      return { kind: 'none' }
    },
  }
}

function metricLeafResolver(leaf: ResolvedLeafLeg): ColumnResolver {
  const available = [...leaf.dimensions.keys()]
  return {
    available,
    resolveGrain: (grainColumn) =>
      leaf.timeColumn !== null ? { found: leaf.timeColumn } : { missing: grainColumn },
    resolveX(x) {
      const dim = leaf.dimensions.get(x)
      return dim !== undefined ? { found: dim.column } : { missing: x }
    },
    resolveSeries(widget, query) {
      if (widget.series === undefined || query.breakdown === null) return { kind: 'none' }
      const dim = leaf.dimensions.get(query.breakdown)
      return dim !== undefined
        ? { kind: 'breakdown', column: dim.column }
        : { kind: 'missing', role: 'breakdown', column: query.breakdown, sourceRef: query.breakdown }
    },
  }
}

function compileSqlNarrowings(
  narrowings: readonly ExploreNarrowing[] | undefined,
  columns: QueryResult['columns'],
  paramStart: number,
): CompiledNarrowings {
  if (!narrowings || narrowings.length === 0) {
    return { narrowings: [], where: undefined, params: {} }
  }
  const active = deduplicateNarrowings(
    narrowings,
    columns.map((column) => column.name),
    (column, available) =>
      `Cannot narrow by column "${column}": it is not a column in rows (rows selects: ${available}); narrow by one of those, or select "${column}" in rows`,
  )
  const params: QueryParams = {}
  const bind = createParamBinder(paramStart, params)
  const predicates = active.map(({ column, value }) => columnPredicate(bind, column, value))
  return { narrowings: active, where: predicates.join(' AND '), params }
}

export function compileMetricNarrowings(
  narrowings: readonly ExploreNarrowing[] | undefined,
  source: MetricRowSource,
): CompiledNarrowings {
  if (!narrowings || narrowings.length === 0) {
    return { narrowings: [], where: undefined, params: {} }
  }
  const names =
    source.mode === 'single-model'
      ? [...source.allowedDimensions, ...source.narrowableColumns]
      : source.allowedDimensions
  const modelName = source.leaves[0]?.metric.model
  const subject = modelName !== undefined ? `model "${modelName}"` : 'the backing model'
  const active = deduplicateNarrowings(
    narrowings,
    names,
    (column, available) => {
      const hint = available.length > 0 ? available : 'none'
      return source.mode === 'multi-leg'
        ? `Cannot narrow by "${column}": it is not a shared dimension across every leg (shared dimensions: ${hint})`
        : `Cannot narrow by "${column}": it is not a column or dimension on ${subject} (available: ${hint}); narrow by one of those`
    },
    source.mode === 'single-model' ? source.dimensionColumns : undefined,
  )
  return { narrowings: active, where: undefined, params: {} }
}

function selectLeafLeg(
  widgetId: string,
  source: MetricRowSource,
  legId: string | undefined,
): ResolvedLeafLeg {
  const leaf =
    legId === undefined ? source.leaves[0] : source.leaves.find((candidate) => candidate.metric.id === legId)
  if (!leaf) {
    const valid = source.leaves.map((candidate) => candidate.metric.id).join(', ')
    throw new Error(`Unknown leg "${legId ?? ''}" for widget "${widgetId}". Valid legs: ${valid}.`)
  }
  return leaf
}

function resolveConcreteGrain(
  grain: Grain | 'auto' | null,
  period: string | null,
  today: Day,
  weekStart: Weekday = MONDAY,
): Grain | null {
  if (grain === 'auto') return autoGrain(periodValue(period ?? 'all_time'), today, weekStart)
  return grain
}

function toLeafNarrowings(
  leaf: ResolvedLeafLeg,
  narrowings: readonly ExploreNarrowing[],
  allowPhysicalColumns: boolean,
): LeafNarrowing[] {
  return narrowings.map(({ column, value }) => {
    if (leaf.dimensions.has(column)) return { key: column, value }
    const lower = column.toLowerCase()
    for (const dim of leaf.dimensions.values()) {
      if (dim.key.toLowerCase() === lower) return { key: dim.key, value }
    }
    return allowPhysicalColumns ? { key: column, value, physicalColumn: column } : { key: column, value }
  })
}

export async function prepareSqlSource(
  db: Warehouse,
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  narrowings: readonly ExploreNarrowing[] | undefined,
  scope: SchemaCacheScope = { kind: 'none' },
): Promise<SqlPreparedSource> {
  const compiledRows = compileResolvedRows(resolved, values, today, 0)
  if (compiledRows === null) {
    throw new Error(`Widget "${resolved.id}" does not state its rows`)
  }
  const columns = await inspectRowColumns(
    db,
    { kind: 'sql', sql: compiledRows.sql, params: compiledRows.params },
    scope,
  )
  const narrowed = compileSqlNarrowings(narrowings, columns, Object.keys(compiledRows.params).length)
  return {
    kind: 'sql',
    widget: effectiveWidget(resolved),
    compiledRows,
    columns,
    narrowed,
    resolver: sqlColumnResolver(columns),
  }
}

export function prepareMetricSource(
  resolved: ResolvedWidget,
  source: MetricRowSource,
  values: FilterValues,
  today: Day,
  narrowings: readonly ExploreNarrowing[] | undefined,
  legId: string | undefined,
  weekStart: Weekday = MONDAY,
): MetricPreparedSource {
  const leaf = selectLeafLeg(resolved.id, source, legId)
  const narrowed = compileMetricNarrowings(narrowings, source)
  const inputs = collectMetricFilterInputs(resolved, values, today)
  if (inputs === null) throw new Error(`Widget "${resolved.id}" is not a metric widget`)
  const rawDimFilters = inputs.dimFilters.length > 0 ? inputs.dimFilters : undefined
  const { resolved: filters } = resolveFilterList(
    `widget "${resolved.id}"`,
    rawDimFilters,
    source.allowedDimensions,
    source.mode === 'multi-leg',
  )
  const allowPhysicalColumns = source.mode === 'single-model'
  return {
    kind: 'metric',
    widget: effectiveWidget(resolved),
    metricSource: source,
    leaf,
    period: inputs.period,
    grain: resolveConcreteGrain(inputs.grain, inputs.period, today, weekStart),
    filters,
    narrowed,
    leafNarrowings: toLeafNarrowings(leaf, narrowed.narrowings, allowPhysicalColumns),
    allowPhysicalColumns,
    resolver: metricLeafResolver(leaf),
  }
}

export function buildSqlRowsQuery(
  rowsSql: string,
  rowsWhere: string | undefined,
  predicates: readonly string[],
): string {
  const cleanRows = stripTrailingSemicolons(rowsSql).trim()
  const rowsBody = rowsWhere ? `SELECT * FROM (\n${cleanRows}\n) AS _r\nWHERE ${rowsWhere}` : cleanRows
  const pointWhere = predicates.length > 0 ? `\nWHERE ${predicates.join(' AND ')}` : ''
  return `WITH rows AS (\n${rowsBody}\n)\nSELECT * FROM rows${pointWhere}`
}

function buildMetricLegRowsSql(
  leaf: ResolvedLeafLeg,
  prePredicates: readonly string[],
  postPredicates: readonly string[],
): string {
  const table = `models.${ident(leaf.metric.model)}`
  const isLatest = (leaf.metric.timeMode ?? 'period') === 'latest' && leaf.timeColumn !== null
  if (isLatest && leaf.timeColumn !== null) {
    const scoped = buildLatestScopeCtes({
      from: table,
      timeColumn: leaf.timeColumn,
      predicates: prePredicates,
    })
    const postWhere = postPredicates.length > 0 ? `\nWHERE ${postPredicates.join(' AND ')}` : ''
    return `WITH ${scoped.ctes.join(',\n')}\nSELECT * FROM ${scoped.latestCte}${postWhere}`
  }
  const all = [...prePredicates, ...postPredicates]
  const where = all.length > 0 ? `\nWHERE ${all.join(' AND ')}` : ''
  return `SELECT * FROM ${table}${where}`
}

export function openSourceBinding(
  source: PreparedRowSource,
  range: DayRange | null,
): {
  params: QueryParams
  bind: ParamBinderFn
  buildSql: (predicates: PointPredicates) => string
} {
  if (source.kind === 'sql') {
    const params: QueryParams = { ...source.compiledRows.params, ...source.narrowed.params }
    const bind = createParamBinder(Object.keys(params).length, params)
    return {
      params,
      bind,
      buildSql: (predicates) =>
        buildSqlRowsQuery(source.compiledRows.sql, source.narrowed.where, [
          ...predicates.preLatest,
          ...predicates.postLatest,
        ]),
    }
  }
  const binder = new ParamBinder()
  const basePreds = buildLeafPredicates(
    source.leaf,
    range,
    source.filters,
    binder,
    source.leafNarrowings,
    source.allowPhysicalColumns,
  )
  return {
    params: binder.params,
    bind: (value) => binder.bind(value),
    buildSql: (predicates) =>
      buildMetricLegRowsSql(source.leaf, [...basePreds, ...predicates.preLatest], predicates.postLatest),
  }
}

export function activeRangeOf(
  source: PreparedRowSource,
  today: Day,
  weekStart: Weekday = MONDAY,
): DayRange | null {
  if (source.kind !== 'metric') return null
  if (source.period === null || source.period === 'all_time') return null
  return resolvePeriodRange(source.period, today, null, undefined, false, weekStart)
}

export async function resolvePreparedColumns(
  db: Warehouse,
  source: PreparedRowSource,
  sql: string,
  params: QueryParams,
): Promise<QueryResult['columns']> {
  if (source.kind === 'sql') return source.columns
  const known = source.metricSource.leafColumnsByModel.get(source.leaf.metric.model)
  return inspectRowColumns(db, {
    kind: 'metric',
    knownColumns: known,
    fallbackSql: sql,
    fallbackParams: params,
  })
}
