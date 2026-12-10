import { MONDAY, type Day, type Weekday } from '@etlo/calendar'
import type { Warehouse } from '../../db/warehouse.ts'
import { stripIgnoredFilterValues } from '../../shared/ignores-filters.ts'
import type { MetricResolutionContext } from '../../metrics/index.ts'
import type { DashboardDef, QueryResult, WidgetDef } from '../../shared/types.ts'
import {
  compileWidgetCut,
  defaultWidgetBreakdown,
  effectiveWidget,
  resolveWidget,
  resolveWidgetBreakdown,
  widgetRowSource,
  type ResolvedWidget,
} from '../compile/index.ts'
import { OTHER_SERIES_LABEL, buildOtherBreakdownPredicate, rankBreakdown } from '../explore-ranking.ts'
import type { CompiledQuery, FilterValues } from '../filters.ts'
import { dropOpenBucket, shapeRows, shapingOf } from '../widget-shaping.ts'
import { MAX_WIDGET_ROWS } from '../widgets.ts'
import { prepareComparisonRows } from './comparison.ts'
import {
  buildKpiBucketPredicates,
  noneMappingError,
  resolvePointMapping,
  type ChartSeriesTarget,
  type ChartXTarget,
} from './mapping.ts'
import {
  activeRangeOf,
  openSourceBinding,
  prepareMetricSource,
  prepareSqlSource,
  resolvePreparedColumns,
  type PointPredicates,
  type PreparedRowSource,
} from './row-source.ts'
import {
  bucketPredicate,
  columnPredicate,
  strictBucketValue,
  type ExplorePoint,
  type ExploreRowsRequest,
  type NarrowingValue,
  type ParamBinderFn,
  type PreparedRowsBehind,
} from './schemas.ts'

interface PipelineContext {
  db: Warehouse
  resolved: ResolvedWidget
  widget: WidgetDef
  source: PreparedRowSource
  effectiveValues: FilterValues
  today: Day
  baseQuery: CompiledQuery
  input: ExploreRowsRequest
}

async function readKpiResult(ctx: PipelineContext): Promise<QueryResult> {
  const result = await ctx.db.select(ctx.baseQuery.sql, MAX_WIDGET_ROWS, ctx.baseQuery.params)
  return shapeRows(result, shapingOf(ctx.widget, ctx.baseQuery), ctx.today)
}

async function isLimitOverflow(ctx: PipelineContext): Promise<boolean> {
  if (ctx.widget.limit === undefined || ctx.widget.series !== undefined) return false
  const result = await ctx.db.select(ctx.baseQuery.sql, MAX_WIDGET_ROWS, ctx.baseQuery.params)
  const shaping = shapingOf(ctx.widget, ctx.baseQuery)
  const closed = shaping.openBucket ? dropOpenBucket(result, shaping.openBucket, ctx.today) : result
  return closed.rows.length > ctx.widget.limit
}

async function buildChartXPredicate(
  ctx: PipelineContext,
  target: ChartXTarget,
  available: readonly string[],
  point: ExplorePoint,
  bind: ParamBinderFn,
): Promise<string> {
  switch (target.kind) {
    case 'missing': {
      const kindLabel = target.role === 'grain' ? 'bucket' : 'x'
      throw new Error(
        `Cannot narrow by ${kindLabel} column "${target.column}": it is not a column in rows (rows selects: ${available.join(', ')})`,
      )
    }
    case 'bucket': {
      if (point.x === undefined) throw new Error(`Point is missing "x" for widget "${ctx.widget.id}"`)
      return bucketPredicate(bind, target.column, target.grain, strictBucketValue(target.column, point.x))
    }
    case 'column': {
      if (point.x === undefined) throw new Error(`Point is missing "x" for widget "${ctx.widget.id}"`)
      if (point.x === OTHER_SERIES_LABEL && (await isLimitOverflow(ctx))) {
        throw new Error('"Other" from widget limit has no rows behind')
      }
      return columnPredicate(bind, target.column, point.x)
    }
  }
}

async function breakdownSeriesPredicate(
  ctx: PipelineContext,
  column: string,
  value: NarrowingValue,
  bind: ParamBinderFn,
): Promise<string> {
  const breakdown = ctx.baseQuery.breakdown
  if (value === OTHER_SERIES_LABEL && breakdown !== null) {
    const ranked = await rankBreakdown(ctx.db, ctx.resolved, ctx.effectiveValues, ctx.today, ctx.baseQuery, {
      breakdown,
      rowsWhere: ctx.source.narrowed.where,
      rowsParams: ctx.source.narrowed.params,
      narrowings: ctx.source.narrowed.narrowings,
    })
    if (ranked.kind === 'top-five') {
      return buildOtherBreakdownPredicate(column, ranked.kept, bind)
    }
  }
  return columnPredicate(bind, column, value)
}

async function buildChartSeriesPredicate(
  ctx: PipelineContext,
  target: ChartSeriesTarget,
  available: readonly string[],
  point: ExplorePoint,
  bind: ParamBinderFn,
): Promise<string | null> {
  switch (target.kind) {
    case 'missing': {
      const kindLabel = target.role === 'breakdown' ? 'breakdown' : 'series'
      throw new Error(
        `Cannot narrow by ${kindLabel} column "${target.column}": it is not a column in rows (rows selects: ${available.join(', ')})`,
      )
    }
    case 'none': {
      if (point.series !== undefined) {
        throw new Error(
          `Cannot narrow by "series": widget "${ctx.widget.id}" has no active breakdown or series column`,
        )
      }
      return null
    }
    case 'breakdown': {
      if (point.series === undefined) {
        throw new Error(`Point is missing "series" for column "${target.column}"`)
      }
      return breakdownSeriesPredicate(ctx, target.column, point.series, bind)
    }
    case 'column': {
      if (point.series === undefined) {
        throw new Error(`Point is missing "series" for column "${target.column}"`)
      }
      return columnPredicate(bind, target.column, point.series)
    }
  }
}

async function kpiResultForMapping(ctx: PipelineContext, point: ExplorePoint): Promise<QueryResult | null> {
  if (ctx.widget.type !== 'kpi') return null
  if (ctx.source.kind === 'metric' && (ctx.baseQuery.grain === null || point.x !== undefined)) {
    return { columns: [], rows: [] }
  }
  return readKpiResult(ctx)
}

async function buildPointPredicates(
  ctx: PipelineContext,
  point: ExplorePoint,
  bind: ParamBinderFn,
): Promise<PointPredicates> {
  if (ctx.widget.type === 'kpi' && point.series !== undefined) {
    throw new Error(`Cannot narrow KPI widget "${ctx.widget.id}" by "series"`)
  }
  const shaped = await kpiResultForMapping(ctx, point)
  const mapping = resolvePointMapping(ctx.widget, ctx.baseQuery, ctx.source.resolver, shaped)
  switch (mapping.kind) {
    case 'none':
      throw noneMappingError(ctx.widget, mapping, ctx.source.resolver.available)
    case 'kpi-all':
      if (point.x !== undefined) {
        const reason =
          ctx.source.kind === 'metric' ? 'it has no time grain' : 'it is not bucketed by {{grain}}'
        throw new Error(`Cannot narrow KPI widget "${ctx.widget.id}" by "x": ${reason}`)
      }
      return { preLatest: [], postLatest: [] }
    case 'kpi-bucket':
      return {
        preLatest: buildKpiBucketPredicates(
          ctx.widget,
          ctx.baseQuery,
          shaped ?? { columns: [], rows: [] },
          mapping.column,
          mapping.grain,
          point.x,
          bind,
        ),
        postLatest: [],
      }
    case 'chart': {
      const xPred = await buildChartXPredicate(ctx, mapping.x, mapping.available, point, bind)
      const sPred = await buildChartSeriesPredicate(ctx, mapping.series, mapping.available, point, bind)
      const post = sPred === null ? [] : [sPred]
      return mapping.x.kind === 'bucket'
        ? { preLatest: [xPred], postLatest: post }
        : { preLatest: [], postLatest: [xPred, ...post] }
    }
  }
}

async function resolveActiveSource(
  db: Warehouse,
  resolved: ResolvedWidget,
  effectiveValues: FilterValues,
  today: Day,
  input: ExploreRowsRequest,
  weekStart: Weekday,
): Promise<PreparedRowSource> {
  const effective = effectiveWidget(resolved)
  const rawSource = widgetRowSource(resolved)
  if (rawSource.kind !== 'metric' && input.leg !== undefined) {
    throw new Error(`Widget "${resolved.id}" does not have per-leg rows behind; omit "leg".`)
  }
  if (rawSource.kind === 'none') {
    throw noneMappingError(effective, { reason: 'no-rows' }, [])
  }
  if (effective.type === 'table') {
    throw noneMappingError(effective, { reason: 'table' }, [])
  }
  if (rawSource.kind === 'metric') {
    return prepareMetricSource(
      resolved,
      rawSource,
      effectiveValues,
      today,
      input.narrowings,
      input.leg,
      weekStart,
    )
  }
  return prepareSqlSource(db, resolved, effectiveValues, today, input.narrowings)
}

export async function prepareRowsBehind(
  db: Warehouse,
  dashboard: DashboardDef,
  widget: WidgetDef,
  values: FilterValues,
  today: Day,
  input: ExploreRowsRequest,
  metrics?: MetricResolutionContext,
  weekStart: Weekday = MONDAY,
): Promise<PreparedRowsBehind> {
  const resolution = resolveWidget(widget, dashboard.filters, metrics)
  if (!resolution.ok) throw new Error(resolution.error)
  const resolved = resolution.widget
  const effective = effectiveWidget(resolved)
  const effectiveValues = stripIgnoredFilterValues(effective.ignoresFilters, values)
  const source = await resolveActiveSource(db, resolved, effectiveValues, today, input, weekStart)
  const asked = input.breakdown === undefined ? defaultWidgetBreakdown(resolved) : input.breakdown
  resolveWidgetBreakdown(resolved, asked)

  const baseQuery = compileWidgetCut(resolved, effectiveValues, today, {
    breakdown: asked,
    rowsWhere: source.narrowed.where,
    rowsParams: source.narrowed.params,
    narrowings: source.narrowed.narrowings,
    weekStart,
  })
  const ctx: PipelineContext = {
    db,
    resolved,
    widget: effective,
    source,
    effectiveValues,
    today,
    baseQuery,
    input,
  }
  const point = input.point ?? {}
  if (point.comparison === true) {
    return prepareComparisonRows({ ...ctx, weekStart, readKpiResult: () => readKpiResult(ctx) }, point)
  }

  const { params, bind, buildSql } = openSourceBinding(source, activeRangeOf(source, today, weekStart))
  const predicates = await buildPointPredicates(ctx, point, bind)
  const sql = buildSql(predicates)
  const columns = await resolvePreparedColumns(db, source, sql, params)
  return { sql, params, columns }
}
