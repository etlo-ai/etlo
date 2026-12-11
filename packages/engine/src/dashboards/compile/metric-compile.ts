import type { Day, Grain, Weekday } from '@etlo/calendar'
import { ident } from '../../db/sql.ts'
import {
  collectMetricSubgraph,
  compileMetricQuery,
  compileMultiMetricQuery,
  resolveMetricDag,
  sharedDimensionsOf,
  type LeafNarrowing,
  type LegBreakdownExpr,
  type MetricCompileExtra,
  type MetricFilterEntry,
  type MetricResolutionContext,
  type ResolvedLeafLeg,
} from '../../metrics/index.ts'
import {
  isDerivedMetric,
  type MetricDef,
  type SingleModelMetricDef,
  type WidgetMetricDetails,
} from '../../shared/metrics.ts'
import { isFilterIgnored, normalizeIgnoresFilters } from '../../shared/ignores-filters.ts'
import type { QueryParam } from '../../shared/query-params.ts'
import {
  widgetMetricIds,
  type DashboardFilter,
  type IgnoresFilters,
  type QueryResult,
  type WidgetDef,
} from '../../shared/types.ts'
import type { CompiledQuery, FilterValues } from '../filters.ts'
import {
  bindMetricFilters,
  buildBreakdowns,
  collectFilterInputs,
  dimensionLabelMap,
  effectiveWidgetGrain,
  isBoundedPeriod,
  validateMetricAxes,
  validateWidgetTimeOptions,
  type BoundMetricFilters,
} from './metric-bindings.ts'
import {
  buildWidgetMetricInfo,
  metricSnapshotsOf,
  multiMetricDisplay,
  singleMetricDisplay,
  type WidgetResolvedDisplay,
} from './metric-display.ts'
import { ownBreakdown, type WidgetCompileOptions } from './sql-compile.ts'
import { leafDimensionColumns, resolveLeavesMapSafe, singleModelNarrowableColumns } from './standalone.ts'

export interface ResolvedMetricState {
  readonly kind: 'single-model' | 'derived' | 'multi-metric'
  readonly rawWidget: WidgetDef
  readonly effectiveWidget: WidgetDef
  readonly ignoresFilters: IgnoresFilters
  readonly display: WidgetResolvedDisplay
  readonly metricInfo: Omit<WidgetMetricDetails, 'compiledSql'>
  readonly bound: BoundMetricFilters
  readonly allowedDimensions: string[]
  readonly orderedMetrics: MetricDef[]
  readonly leaves: SingleModelMetricDef[]
  readonly leafLegs: ResolvedLeafLeg[]
  readonly leafModels: string[]
  readonly metricSnapshots: Map<string, string>
  readonly modelMetadataSnapshots: Map<string, string>
  readonly metrics: MetricDef[]
  readonly hasTime: boolean
  readonly timeColumn: string | null
  readonly fixedGrain: Grain | 'auto' | null
  readonly hasGrain: boolean
  readonly defaultPeriod: string | null
  readonly pinnedPeriod: boolean
  readonly singleLeaf: ResolvedLeafLeg | null
  readonly dimensionColumns: Map<string, string>
  readonly modelColumns: readonly string[] | undefined
  readonly narrowableColumns: string[]
  readonly leafColumnsByModel: Map<string, QueryResult['columns']>
}

export type MetricStateResolution =
  | { readonly ok: true; readonly state: ResolvedMetricState }
  | { readonly ok: false; readonly error: string }

function unknownMetricMessage(id: string, ctx: MetricResolutionContext): string {
  const unreadable = ctx.unreadableById.get(id)
  if (unreadable !== undefined) return `Metric "${id}" is unreadable: ${unreadable}`
  const valid = [...ctx.metricsById.keys()].sort()
  const known = valid.length > 0 ? valid.join(', ') : 'none yet'
  return `Unknown metric "${id}". Valid metrics: ${known}.`
}

function loadListedMetrics(
  ids: readonly string[],
  ctx: MetricResolutionContext,
): { ok: true; metrics: MetricDef[] } | { ok: false; error: string } {
  const metrics: MetricDef[] = []
  for (const id of ids) {
    const found = ctx.metricsById.get(id)
    if (!found) return { ok: false, error: unknownMetricMessage(id, ctx) }
    metrics.push(found)
  }
  return { ok: true, metrics }
}

function resolveMetricGraph(widget: WidgetDef, ctx: MetricResolutionContext) {
  const ids = widgetMetricIds(widget)
  if (ids.length === 0) return { ok: false as const, error: 'Widget does not reference any metric' }
  const loaded = loadListedMetrics(ids, ctx)
  if (!loaded.ok) return loaded
  const first = loaded.metrics[0]
  if (!first) return { ok: false as const, error: 'Widget does not reference any metric' }
  const isMultiWidget = widget.metrics !== undefined && widget.metrics.length > 0
  const dag = isMultiWidget
    ? collectMetricSubgraph(ids, ctx.metricsById)
    : resolveMetricDag(first.id, ctx.metricsById, ctx.unreadableById)
  if (!dag.ok) return { ok: false as const, error: dag.problem }
  const leavesResult = resolveLeavesMapSafe(dag.leaves, ctx.modelsByName)
  if (!leavesResult.ok) return leavesResult
  return {
    ok: true as const,
    metrics: loaded.metrics,
    first,
    isMultiWidget,
    dag,
    leavesMap: leavesResult.map,
  }
}

function resolveWidgetCapabilities(
  first: MetricDef,
  isMultiWidget: boolean,
  leavesMap: ReadonlyMap<string, ResolvedLeafLeg>,
) {
  const leaves = [...leavesMap.values()]
  const isSingleModel = !isMultiWidget && !isDerivedMetric(first)
  const singleLeaf = isSingleModel ? (leavesMap.get(first.id) ?? null) : null
  const allowedDimensions = singleLeaf ? [...singleLeaf.dimensions.keys()] : sharedDimensionsOf(leaves)
  const hasTime = leaves.length > 0 && leaves.every((leaf) => leaf.timeColumn !== null)
  const kind = isSingleModel
    ? ('single-model' as const)
    : isMultiWidget
      ? ('multi-metric' as const)
      : ('derived' as const)
  return {
    leaves,
    isSingleModel,
    singleLeaf,
    allowedDimensions,
    hasTime,
    timeColumn: singleLeaf?.timeColumn ?? null,
    kind,
  }
}

function defaultPeriodForWidget(widget: WidgetDef, metrics: readonly MetricDef[]): string | null {
  if (widget.period !== undefined) return widget.period
  return metrics.find((m) => m.defaultPeriod !== undefined)?.defaultPeriod ?? null
}

function buildEffectiveMetricWidget(
  widget: WidgetDef,
  display: WidgetResolvedDisplay,
  hasGrain: boolean,
): WidgetDef {
  const isCategorical = widget.type !== 'kpi' && !hasGrain && widget.breakdown !== undefined
  return {
    ...widget,
    ...display,
    breakdowns: display.breakdowns,
    ...(isCategorical ? { breakdown: undefined } : {}),
  }
}

function resolveMetricBindings(
  widget: WidgetDef,
  dashboardFilters: readonly DashboardFilter[],
  cap: ReturnType<typeof resolveWidgetCapabilities>,
  hasBreakdownFilter: boolean,
) {
  const timeError = validateWidgetTimeOptions(widget, cap.hasTime)
  if (timeError !== null) return { ok: false as const, error: timeError }
  const bdResult = buildBreakdowns(
    widget,
    cap.allowedDimensions,
    dimensionLabelMap(cap.leaves),
    hasBreakdownFilter,
    !cap.isSingleModel,
  )
  if (!bdResult.ok) return bdResult
  const boundResult = bindMetricFilters(
    widget,
    dashboardFilters,
    cap.allowedDimensions,
    cap.timeColumn,
    cap.hasTime,
    !cap.isSingleModel,
  )
  if (!boundResult.ok) return boundResult
  return { ok: true as const, breakdowns: bdResult.breakdowns, bound: boundResult.bound }
}

function leafColumnsByModelOf(
  leaves: readonly ResolvedLeafLeg[],
  schemasByName: ReadonlyMap<string, QueryResult['columns']> | undefined,
): Map<string, QueryResult['columns']> {
  const out = new Map<string, QueryResult['columns']>()
  if (!schemasByName) return out
  for (const leaf of leaves) {
    const schema = schemasByName.get(leaf.metric.model)
    if (schema !== undefined && !out.has(leaf.metric.model)) {
      out.set(leaf.metric.model, [...schema])
    }
  }
  return out
}

export function resolveMetricState(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  ctx: MetricResolutionContext,
): MetricStateResolution {
  const graph = resolveMetricGraph(widget, ctx)
  if (!graph.ok) return graph
  const { metrics, first, isMultiWidget, dag, leavesMap } = graph
  const cap = resolveWidgetCapabilities(first, isMultiWidget, leavesMap)
  const dashboardFilters = filters ?? []
  const hasBreakdownFilter = dashboardFilters.some((filter) => filter.id === 'breakdown')

  const bindings = resolveMetricBindings(widget, dashboardFilters, cap, hasBreakdownFilter)
  if (!bindings.ok) return bindings

  const grainMode = effectiveWidgetGrain(widget, metrics, bindings.bound, cap.hasTime)
  const hasGrain = grainMode.mode !== 'none'
  const axisError = validateMetricAxes(widget, hasGrain, cap.allowedDimensions, hasBreakdownFilter)
  if (axisError !== null) return { ok: false, error: axisError }
  const defaultPeriod = defaultPeriodForWidget(widget, metrics)
  const display = isMultiWidget
    ? multiMetricDisplay(widget, metrics, hasGrain, bindings.breakdowns)
    : singleMetricDisplay(widget, first, hasGrain, bindings.breakdowns)
  const effectiveWidget = buildEffectiveMetricWidget(widget, display, hasGrain)
  const snapshots = metricSnapshotsOf(dag.ordered, dag.leaves, ctx.modelsByName)
  const modelColumns = cap.singleLeaf ? ctx.modelColumnsByName.get(cap.singleLeaf.metric.model) : undefined
  const narrowableColumns = cap.singleLeaf
    ? singleModelNarrowableColumns(cap.singleLeaf, modelColumns)
    : cap.allowedDimensions
  const leafColumnsByModel = leafColumnsByModelOf(cap.leaves, ctx.modelColumnSchemasByName)
  return {
    ok: true,
    state: {
      kind: cap.kind,
      rawWidget: widget,
      effectiveWidget,
      ignoresFilters: normalizeIgnoresFilters(widget.ignoresFilters),
      display,
      metricInfo: { metrics: metrics.map((metric) => buildWidgetMetricInfo(metric, ctx.metricsById)) },
      bound: bindings.bound,
      allowedDimensions: cap.allowedDimensions,
      orderedMetrics: dag.ordered,
      leaves: dag.leaves,
      leafLegs: cap.leaves,
      leafModels: dag.leafModels,
      metricSnapshots: snapshots.metricSnapshots,
      modelMetadataSnapshots: snapshots.modelMetadataSnapshots,
      metrics,
      hasTime: cap.hasTime,
      timeColumn: cap.timeColumn,
      fixedGrain: grainMode.mode === 'fixed' ? grainMode.grain : null,
      hasGrain,
      defaultPeriod,
      pinnedPeriod: widget.period !== undefined && bindings.bound.dateFilter === null,
      singleLeaf: cap.singleLeaf,
      dimensionColumns: leafDimensionColumns(cap.singleLeaf),
      modelColumns,
      narrowableColumns,
      leafColumnsByModel,
    },
  }
}

export function metricStaticProblem(state: ResolvedMetricState): string | null {
  const leaf = state.singleLeaf
  const names = state.modelColumns
  if (!leaf || !names) return null
  const modelName = leaf.metric.model
  const byLower = new Set(names.map((name) => name.toLowerCase()))
  const available = names.join(', ')
  if (state.hasGrain && leaf.timeColumn !== null && !byLower.has(leaf.timeColumn.toLowerCase())) {
    return `Metric "${leaf.metric.id}" uses timeColumn "${leaf.timeColumn}", which is not in model "${modelName}" (columns: ${available}); update timeColumn on the model or metric.`
  }
  for (const entry of state.effectiveWidget.breakdowns ?? []) {
    const physical = state.dimensionColumns.get(entry.column.toLowerCase()) ?? entry.column
    if (!byLower.has(physical.toLowerCase())) {
      return `Dimension "${entry.column}" maps to column "${physical}", which is not in model "${modelName}" (columns: ${available}); update the model's dimensions metadata or remove "${entry.column}" from breakdowns.`
    }
  }
  return null
}

function adaptBreakdownExpr(
  breakdownSql: WidgetCompileOptions['breakdownSql'],
  breakdownKey: string,
): LegBreakdownExpr | undefined {
  if (breakdownSql === undefined) return undefined
  const quotedKey = ident(breakdownKey)
  return (physicalColumn: string, bind: (value: QueryParam) => string) => {
    const expr = typeof breakdownSql === 'function' ? breakdownSql(bind) : breakdownSql
    return expr.replaceAll(quotedKey, ident(physicalColumn))
  }
}

function validateRequestedBreakdown(state: ResolvedMetricState, requested: string): string {
  const list = state.effectiveWidget.breakdowns
  if (list !== undefined) {
    if (list.some((entry) => entry.column === requested)) return requested
    const allowed = list.map((entry) => entry.column).join(', ')
    throw new Error(`Breakdown "${requested}" is not in breakdowns (${allowed})`)
  }
  if (!state.hasGrain && state.rawWidget.breakdown === requested) return requested
  throw new Error(`This widget has no breakdowns list; breakdown "${requested}" is not allowed`)
}

type MetricStateCompileOptions = WidgetCompileOptions | { weekStart?: Weekday }

function resolveMetricBreakdown(
  state: ResolvedMetricState,
  options?: MetricStateCompileOptions,
): string | null {
  if (options !== undefined && 'breakdown' in options) {
    if (options.breakdown !== null) return validateRequestedBreakdown(state, options.breakdown)
    return !state.hasGrain && state.rawWidget.breakdown !== undefined ? state.rawWidget.breakdown : null
  }
  const declared = ownBreakdown(state.effectiveWidget)
  if (declared !== null) return declared
  if (!state.hasGrain && state.rawWidget.breakdown !== undefined) return state.rawWidget.breakdown
  return null
}

function singleLeafNarrowing(
  leaf: ResolvedLeafLeg,
  column: string,
  value: string | number | boolean | null,
): LeafNarrowing {
  if (leaf.dimensions.has(column)) return { key: column, value }
  const lower = column.toLowerCase()
  for (const dim of leaf.dimensions.values()) {
    if (dim.key.toLowerCase() === lower) return { key: dim.key, value }
  }
  return { key: column, value, physicalColumn: column }
}

function leafNarrowingsOf(
  state: ResolvedMetricState,
  options: WidgetCompileOptions,
): LeafNarrowing[] | undefined {
  const list = options.narrowings
  if (!list || list.length === 0) return undefined
  if (state.kind !== 'single-model' || !state.singleLeaf) {
    return list.map(({ column, value }) => ({ key: column, value }))
  }
  const leaf = state.singleLeaf
  return list.map(({ column, value }) => singleLeafNarrowing(leaf, column, value))
}

function seriesOptionsOf(widget: WidgetDef, breakdownKey: string | null) {
  const hasSeries = widget.series !== undefined
  return {
    seriesAlias: hasSeries ? widget.series : (breakdownKey ?? undefined),
    includeNullSeries: hasSeries && widget.breakdowns !== undefined && breakdownKey === null,
  }
}

function hasKpiComparison(state: ResolvedMetricState): boolean {
  if (state.rawWidget.type !== 'kpi' || state.hasGrain || !state.hasTime) return false
  if (state.bound.dateFilter !== null) return true
  return state.defaultPeriod !== null && isBoundedPeriod(state.defaultPeriod)
}

const EMPTY_COMPILE_OPTIONS: WidgetCompileOptions = { breakdown: null }

function fullCompileOptions(options?: MetricStateCompileOptions): WidgetCompileOptions {
  if (options !== undefined && 'breakdown' in options) return options
  if (options?.weekStart !== undefined) return { breakdown: null, weekStart: options.weekStart }
  return EMPTY_COMPILE_OPTIONS
}

function buildMetricCompileExtra(
  state: ResolvedMetricState,
  breakdownKey: string | null,
  dimFilters: readonly MetricFilterEntry[],
  ctx: MetricResolutionContext,
  options?: MetricStateCompileOptions,
): MetricCompileExtra {
  const opt = fullCompileOptions(options)
  const breakdownExpr = breakdownKey !== null ? adaptBreakdownExpr(opt.breakdownSql, breakdownKey) : undefined
  const narrowings = leafNarrowingsOf(state, opt)
  return {
    periodAs: opt.periodAs,
    periodLookback: opt.periodLookback,
    unclippedComparison: opt.unclippedComparison,
    grainSql: opt.grainSql,
    weekStart: opt.weekStart,
    breakdownExpr,
    ...seriesOptionsOf(state.effectiveWidget, breakdownKey),
    kpiComparison: hasKpiComparison(state),
    orderByValueDesc: !state.hasGrain && breakdownKey !== null,
    ...(dimFilters.length > 0 ? { dimensionFilters: dimFilters } : {}),
    ...(narrowings ? { narrowings } : {}),
    ...(ctx.rollups ? { rollups: ctx.rollups } : {}),
  }
}

function runMetricCompiler(
  state: ResolvedMetricState,
  queryOptions: {
    period: string | null
    grain: Grain | 'auto' | null
    breakdown?: string
  },
  today: Day,
  ctx: MetricResolutionContext,
  extra: MetricCompileExtra,
) {
  if (state.kind === 'multi-metric') {
    return compileMultiMetricQuery({
      legs: state.metrics.map((metric) => ({ alias: metric.id, metricId: metric.id })),
      metricsById: ctx.metricsById,
      modelsByName: ctx.modelsByName,
      options: queryOptions,
      today,
      extra,
    })
  }
  const first = state.metrics[0]
  if (!first) throw new Error(`Widget "${state.rawWidget.id}" does not reference any metric`)
  return compileMetricQuery({
    metric: first,
    metricsById: ctx.metricsById,
    modelsByName: ctx.modelsByName,
    options: queryOptions,
    today,
    extra,
  })
}

export function compileMetricState(
  state: ResolvedMetricState,
  filters: readonly DashboardFilter[] | undefined,
  values: FilterValues,
  today: Day,
  ctx: MetricResolutionContext,
  options?: MetricStateCompileOptions,
): CompiledQuery {
  const inputs = collectFilterInputs(state, filters, values, today, true, options?.weekStart)
  const breakdownKey = resolveMetricBreakdown(state, options)
  const extra = buildMetricCompileExtra(state, breakdownKey, inputs.dimFilters, ctx, options)
  const queryOptions = {
    period: inputs.period,
    grain: inputs.grain,
    ...(breakdownKey !== null ? { breakdown: breakdownKey } : {}),
  }
  const compiled = runMetricCompiler(state, queryOptions, today, ctx, extra)
  return {
    sql: compiled.primary.sql,
    params: compiled.primary.params,
    exec: compiled.primary.exec,
    filters: inputs.referenced,
    dateFilter:
      state.bound.dateFilter !== null && !isFilterIgnored(state.ignoresFilters, state.bound.dateFilter.id)
        ? state.bound.dateFilter.id
        : null,
    grain: compiled.grain,
    grainFilter: inputs.grainFilterId,
    grainColumn: compiled.grain !== null ? 'period' : null,
    comparison:
      compiled.comparison ??
      (extra.kpiComparison && inputs.period === 'all_time'
        ? { kind: 'previous', from: null, to: null }
        : null),
    breakdown: compiled.breakdown,
    boundsByPlaceholder: inputs.boundsByPlaceholder,
  }
}
