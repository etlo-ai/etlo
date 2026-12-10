import { addDays, bucketStarts, MONDAY, type Day, type Grain, type Span, type Weekday } from '@etlo/calendar'
import type { Warehouse } from '../../db/warehouse.ts'
import { resolvePeriodRange, type DayRange } from '../../shared/period-bounds.ts'
import type { QueryResult, WidgetDef } from '../../shared/types.ts'
import {
  comparisonRelationsNamed,
  compileResolvedComparisonRows,
  effectiveWidget,
  type ComparisonRelation,
  type ResolvedWidget,
} from '../compile/index.ts'
import {
  resolvePeriodBounds,
  type ExploreCalculation,
  type ExploreComparison,
} from '../explore-availability.ts'
import {
  extendPaceGrid,
  normalizedBucket,
  planExploreGrid,
  type ExploreGridPlan,
} from '../explore-series-grid.ts'
import type { CompiledQuery, FilterValues } from '../filters.ts'
import { noneMappingError, resolvePointMapping } from './mapping.ts'
import {
  buildSqlRowsQuery,
  openSourceBinding,
  resolvePreparedColumns,
  type MetricPreparedSource,
  type PreparedRowSource,
  type SqlPreparedSource,
} from './row-source.ts'
import {
  bucketPredicate,
  strictBucketValue,
  type ExplorePoint,
  type ExploreRowsRequest,
  type NarrowingValue,
  type PreparedRowsBehind,
} from './schemas.ts'

export type SqlComparisonResult =
  | { kind: 'rows'; relation: ComparisonRelation }
  | { kind: 'none'; reason: string }

const none = (reason: string): SqlComparisonResult => ({ kind: 'none', reason })

export function sqlComparisonRowsBehind(
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  paramStart: number,
): SqlComparisonResult {
  const widget = effectiveWidget(resolved)
  if (widget.type !== 'kpi') {
    return none(
      `Widget "${widget.id}" is a ${widget.type} widget; only a KPI's comparison value has rows behind`,
    )
  }
  const named = comparisonRelationsNamed(widget.sql ?? '')
  if (named.length === 0) {
    return none(
      `KPI "${widget.id}" does not read previous_rows or year_ago_rows; compute its previous column from one of them to list the rows behind its comparison value`,
    )
  }
  if (named.length > 1) {
    return none(
      `KPI "${widget.id}" reads both previous_rows and year_ago_rows, so the rows behind its comparison value can't be told; read one of them`,
    )
  }
  const kind = named[0]
  if (kind === undefined) return none(`KPI "${widget.id}" does not read previous_rows or year_ago_rows`)
  const relation = compileResolvedComparisonRows(resolved, values, today, kind, paramStart)
  if (relation === null) {
    return none(
      `The rows of KPI "${widget.id}" read no period, so there is no comparison period; add a {{period: column}} condition to rows`,
    )
  }
  const range = relation.query.comparison
  if (range === null || range.from === null || range.to === null) {
    return none(
      `The period has no comparison period (all time or open-ended), so the comparison value of KPI "${widget.id}" has no rows behind`,
    )
  }
  return { kind: 'rows', relation }
}

type BucketTarget = { kind: 'empty' } | { kind: 'value'; value: string | null }

function noComparisonPeriodError(widgetId: string): Error {
  return new Error(
    `The period has no comparison period (all time or open-ended), so the comparison value of "${widgetId}" has no rows behind`,
  )
}

function comparisonRangeOrThrow(
  period: string | null,
  today: Day,
  kind: ExploreComparison,
  widgetId: string,
  weekStart: Weekday,
): DayRange {
  if (period === null || period === 'all_time') throw noComparisonPeriodError(widgetId)
  const range = resolvePeriodRange(period, today, kind, undefined, false, weekStart)
  if (range.from === null || range.to === null) throw noComparisonPeriodError(widgetId)
  return range
}

function resolveComparisonBucket(
  gridPlan: ExploreGridPlan,
  compSpan: Span,
  grain: Grain,
  pointX: NarrowingValue,
  weekStart: Weekday,
): BucketTarget {
  if (pointX === null) return { kind: 'value', value: null }
  const normalized = normalizedBucket(pointX, grain, weekStart)
  if (normalized === null || gridPlan.primary.kind !== 'bounded') {
    return { kind: 'value', value: strictBucketValue('period', pointX) }
  }
  const primaryGrid = bucketStarts(gridPlan.primary.span, grain, weekStart)
  const compGrid = bucketStarts(compSpan, grain, weekStart)
  const displayGrid = extendPaceGrid(primaryGrid, compGrid.length, grain, gridPlan.paceTail)
  const idx = displayGrid.indexOf(normalized)
  if (idx >= 0) {
    const mapped = compGrid[idx]
    return mapped === undefined ? { kind: 'empty' } : { kind: 'value', value: mapped }
  }
  if (compGrid.includes(normalized)) return { kind: 'value', value: normalized }
  return { kind: 'value', value: strictBucketValue('period', pointX) }
}

function resolveMetricChartComparisonTarget(
  period: string | null,
  today: Day,
  kind: ExploreComparison,
  grain: Grain,
  calculation: ExploreCalculation | null,
  pointX: NarrowingValue,
  widgetId: string,
  weekStart: Weekday,
): { range: DayRange; bucket: BucketTarget } {
  if (period === null || period === 'all_time') throw noComparisonPeriodError(widgetId)
  const gridPlan = planExploreGrid({
    period: resolvePeriodBounds(period, today, weekStart),
    grain,
    today,
    weekStart,
    comparison: kind,
    calculation,
  })
  if (gridPlan.comparison === null) throw noComparisonPeriodError(widgetId)
  const compSpan = gridPlan.comparison.full ?? gridPlan.comparison.toDate
  const range: DayRange = { from: compSpan.first, to: addDays(compSpan.last, 1) }
  return { range, bucket: resolveComparisonBucket(gridPlan, compSpan, grain, pointX, weekStart) }
}

export interface ComparisonRowsContext {
  db: Warehouse
  resolved: ResolvedWidget
  widget: WidgetDef
  source: PreparedRowSource
  effectiveValues: FilterValues
  today: Day
  weekStart?: Weekday
  baseQuery: CompiledQuery
  input: ExploreRowsRequest
  readKpiResult: () => Promise<QueryResult>
}

async function prepareSqlComparison(
  ctx: ComparisonRowsContext,
  source: SqlPreparedSource,
  point: ExplorePoint,
): Promise<PreparedRowsBehind> {
  const paramStart =
    Object.keys(source.compiledRows.params).length + Object.keys(source.narrowed.params).length
  const behind = sqlComparisonRowsBehind(ctx.resolved, ctx.effectiveValues, ctx.today, paramStart)
  if (behind.kind === 'none') throw new Error(behind.reason)
  if (point.x !== undefined || point.series !== undefined) {
    throw new Error(
      `The comparison value of KPI "${ctx.widget.id}" is one point; send it without "x" or "series"`,
    )
  }
  const shaped = await ctx.readKpiResult()
  const mapping = resolvePointMapping(ctx.widget, ctx.baseQuery, source.resolver, shaped)
  if (mapping.kind === 'none') throw noneMappingError(ctx.widget, mapping, source.resolver.available)
  return {
    sql: buildSqlRowsQuery(behind.relation.query.sql, source.narrowed.where, []),
    params: { ...source.narrowed.params, ...behind.relation.query.params },
    columns: source.columns,
  }
}

async function prepareMetricKpiComparison(
  ctx: ComparisonRowsContext,
  source: MetricPreparedSource,
  point: ExplorePoint,
): Promise<PreparedRowsBehind> {
  if (point.x !== undefined || point.series !== undefined) {
    throw new Error(
      `The comparison value of KPI "${ctx.widget.id}" is one point; send it without "x" or "series"`,
    )
  }
  const compRange = comparisonRangeOrThrow(
    source.period,
    ctx.today,
    'previous',
    ctx.widget.id,
    ctx.weekStart ?? MONDAY,
  )
  const { params, buildSql } = openSourceBinding(source, compRange)
  const sql = buildSql({ preLatest: [], postLatest: [] })
  const columns = await resolvePreparedColumns(ctx.db, source, sql, params)
  return { sql, params, columns }
}

async function prepareMetricChartComparison(
  ctx: ComparisonRowsContext,
  source: MetricPreparedSource,
  point: ExplorePoint,
): Promise<PreparedRowsBehind> {
  const compKind = ctx.input.comparison ?? null
  if (compKind === null) {
    throw new Error(
      `Comparison point on "${ctx.widget.id}" requires a comparison period; pass comparison: "previous" or "year_ago"`,
    )
  }
  if (point.series !== undefined) {
    throw new Error(
      `Cannot narrow by "series": comparison series on "${ctx.widget.id}" does not support a breakdown`,
    )
  }
  if (source.grain === null || source.leaf.timeColumn === null) {
    throw new Error(`Widget "${ctx.widget.id}" has no grain, so a comparison point has no rows behind`)
  }
  if (point.x === undefined) {
    throw new Error(`Point is missing "x" for widget "${ctx.widget.id}"`)
  }
  const { range: compRange, bucket: compBucket } = resolveMetricChartComparisonTarget(
    source.period,
    ctx.today,
    compKind,
    source.grain,
    ctx.input.calculation ?? null,
    point.x,
    ctx.widget.id,
    ctx.weekStart ?? MONDAY,
  )
  const { params, bind, buildSql } = openSourceBinding(source, compRange)
  const bucketPred =
    compBucket.kind === 'empty'
      ? 'FALSE'
      : bucketPredicate(bind, source.leaf.timeColumn, source.grain, compBucket.value)
  const sql = buildSql({ preLatest: [bucketPred], postLatest: [] })
  const columns = await resolvePreparedColumns(ctx.db, source, sql, params)
  return { sql, params, columns }
}

export async function prepareComparisonRows(
  ctx: ComparisonRowsContext,
  point: ExplorePoint,
): Promise<PreparedRowsBehind> {
  if (ctx.source.kind === 'sql') return prepareSqlComparison(ctx, ctx.source, point)
  if (ctx.widget.type === 'kpi') return prepareMetricKpiComparison(ctx, ctx.source, point)
  return prepareMetricChartComparison(ctx, ctx.source, point)
}
