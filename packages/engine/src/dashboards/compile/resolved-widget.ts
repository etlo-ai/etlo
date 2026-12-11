import type { ComparisonKind, Day, Weekday } from '@etlo/calendar'
import type { MetricResolutionContext, ResolvedLeafLeg } from '../../metrics/index.ts'
import type { WidgetMetricDetails } from '../../shared/metrics.ts'
import { inlineParams } from '../../shared/query-params.ts'
import { isMetricWidget, type DashboardFilter, type QueryResult, type WidgetDef } from '../../shared/types.ts'
import { compileFilters, type CompiledQuery, type FilterValues } from '../filters.ts'
import { collectFilterInputs, type MetricFilterInputs } from './metric-bindings.ts'
import {
  compileMetricState,
  metricStaticProblem,
  resolveMetricState,
  type ResolvedMetricState,
} from './metric-compile.ts'
import type { WidgetResolvedDisplay } from './metric-display.ts'
import {
  compileComparisonRows,
  compileWidgetQuery,
  compileWidgetRows,
  declarationStructureProblem,
  ownBreakdown,
  resolveBreakdown,
  type ComparisonRelation,
  type WidgetCompileOptions,
} from './sql-compile.ts'

const RESOLVED_STATE = Symbol('ResolvedWidgetState')

type ResolvedWidgetState =
  | {
      readonly kind: 'sql'
      readonly rawWidget: WidgetDef
      readonly filters: readonly DashboardFilter[] | undefined
    }
  | {
      readonly kind: 'metric'
      readonly state: ResolvedMetricState
      readonly filters: readonly DashboardFilter[] | undefined
      readonly metrics: MetricResolutionContext
    }

export interface ResolvedWidget {
  readonly id: string
  readonly [RESOLVED_STATE]: ResolvedWidgetState
}

export type WidgetResolution =
  | { readonly ok: true; readonly widget: ResolvedWidget }
  | { readonly ok: false; readonly error: string }

export interface WidgetCacheSnapshots {
  readonly metricSnapshots: ReadonlyMap<string, string>
  readonly modelMetadataSnapshots: ReadonlyMap<string, string>
}

export interface MetricRowSource {
  readonly kind: 'metric'
  readonly mode: 'single-model' | 'multi-leg'
  readonly leaves: readonly ResolvedLeafLeg[]
  readonly allowedDimensions: readonly string[]
  readonly narrowableColumns: readonly string[]
  readonly dimensionColumns: ReadonlyMap<string, string>
  readonly leafColumnsByModel: ReadonlyMap<string, QueryResult['columns']>
}

export type WidgetRowSource =
  | { readonly kind: 'none' }
  | { readonly kind: 'sql'; readonly widget: WidgetDef }
  | MetricRowSource

export interface CompiledAnyWidget {
  readonly resolved: ResolvedWidget
  readonly query: CompiledQuery
  readonly metricDetails: WidgetMetricDetails | null
}

export type AnyWidgetCompileOptions =
  | (WidgetCompileOptions & { metrics?: MetricResolutionContext })
  | { metrics?: MetricResolutionContext; breakdown?: undefined; weekStart?: Weekday }

function stateOf(resolved: ResolvedWidget): ResolvedWidgetState {
  return resolved[RESOLVED_STATE]
}

export function resolveWidget(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  metrics?: MetricResolutionContext,
): WidgetResolution {
  if (!isMetricWidget(widget)) {
    return {
      ok: true,
      widget: {
        id: widget.id,
        [RESOLVED_STATE]: { kind: 'sql', rawWidget: widget, filters },
      },
    }
  }
  if (!metrics) {
    return {
      ok: false,
      error: `Metric widget "${widget.id}" requires metric definitions to compile`,
    }
  }
  const resolved = resolveMetricState(widget, filters, metrics)
  if (!resolved.ok) return resolved
  return {
    ok: true,
    widget: {
      id: widget.id,
      [RESOLVED_STATE]: { kind: 'metric', state: resolved.state, filters, metrics },
    },
  }
}

export function compileWidgetCut(
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  options?: WidgetCompileOptions | { weekStart?: Weekday },
): CompiledQuery {
  const inner = stateOf(resolved)
  if (inner.kind === 'sql') {
    const sqlOptions: WidgetCompileOptions =
      options !== undefined && 'breakdown' in options
        ? options
        : {
            breakdown: ownBreakdown(inner.rawWidget),
            ...(options?.weekStart !== undefined ? { weekStart: options.weekStart } : {}),
          }
    return compileWidgetQuery(inner.rawWidget, inner.filters, values, today, sqlOptions)
  }
  return compileMetricState(inner.state, inner.filters, values, today, inner.metrics, options)
}

function isFullCompileOptions(
  options: AnyWidgetCompileOptions | undefined,
): options is WidgetCompileOptions & { metrics?: MetricResolutionContext } {
  return options !== undefined && 'breakdown' in options && options.breakdown !== undefined
}

export function compileAnyWidget(
  widget: WidgetDef,
  filters: readonly DashboardFilter[] | undefined,
  values: FilterValues,
  today: Day,
  options?: AnyWidgetCompileOptions,
): CompiledAnyWidget {
  const resolution = resolveWidget(widget, filters, options?.metrics)
  if (!resolution.ok) throw new Error(resolution.error)
  const compileOpts: WidgetCompileOptions | { weekStart?: Weekday } | undefined = isFullCompileOptions(
    options,
  )
    ? options
    : options?.weekStart !== undefined
      ? { weekStart: options.weekStart }
      : undefined
  const query = compileWidgetCut(resolution.widget, values, today, compileOpts)
  return {
    resolved: resolution.widget,
    query,
    metricDetails: widgetMetricDetails(resolution.widget, query),
  }
}

export function effectiveWidget(resolved: ResolvedWidget): WidgetDef {
  const inner = stateOf(resolved)
  return inner.kind === 'metric' ? inner.state.effectiveWidget : inner.rawWidget
}

export function widgetDisplay(resolved: ResolvedWidget): WidgetResolvedDisplay | null {
  const inner = stateOf(resolved)
  return inner.kind === 'metric' ? inner.state.display : null
}

export function widgetDependencies(resolved: ResolvedWidget): string[] | undefined {
  const inner = stateOf(resolved)
  return inner.kind === 'metric' ? inner.state.leafModels.map((model) => `models.${model}`) : undefined
}

export function widgetCacheSnapshots(resolved: ResolvedWidget): WidgetCacheSnapshots | null {
  const inner = stateOf(resolved)
  if (inner.kind !== 'metric') return null
  return {
    metricSnapshots: inner.state.metricSnapshots,
    modelMetadataSnapshots: inner.state.modelMetadataSnapshots,
  }
}

export function widgetMetricDetails(
  resolved: ResolvedWidget,
  query: CompiledQuery,
): WidgetMetricDetails | null {
  const inner = stateOf(resolved)
  if (inner.kind !== 'metric') return null
  return {
    ...inner.state.metricInfo,
    compiledSql: inlineParams(query.sql, query.params),
  }
}

export function widgetMetricDetailsWithSql(
  resolved: ResolvedWidget,
  compiledSql: string,
): WidgetMetricDetails | null {
  const inner = stateOf(resolved)
  if (inner.kind !== 'metric') return null
  return {
    ...inner.state.metricInfo,
    compiledSql,
  }
}

export function widgetStaticProblem(resolved: ResolvedWidget): string | null {
  const inner = stateOf(resolved)
  if (inner.kind === 'metric') return metricStaticProblem(inner.state)
  return declarationStructureProblem(inner.rawWidget, inner.filters)
}

export function compileResolvedRows(
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  paramStart = 0,
): CompiledQuery | null {
  const inner = stateOf(resolved)
  if (inner.kind !== 'sql' || inner.rawWidget.rows === undefined) return null
  return compileWidgetRows(inner.rawWidget, inner.filters, values, today, paramStart)
}

export function compileResolvedComparisonRows(
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
  kind: ComparisonKind,
  paramStart = 0,
): ComparisonRelation | null {
  const inner = stateOf(resolved)
  if (inner.kind !== 'sql' || inner.rawWidget.rows === undefined) return null
  return compileComparisonRows(inner.rawWidget, inner.filters, values, today, kind, paramStart)
}

export function widgetStandaloneSql(resolved: ResolvedWidget, today: Day): string | null {
  const inner = stateOf(resolved)
  if (inner.kind !== 'sql') return null
  const breakdown = resolveBreakdown(inner.rawWidget, inner.filters, ownBreakdown(inner.rawWidget))
  const filters = inner.filters ? [...inner.filters] : undefined
  return compileFilters(inner.rawWidget.sql ?? '', filters, {}, today, { breakdown }).sql
}

export function widgetFilterRefsOnDefaults(resolved: ResolvedWidget, today: Day): string[] {
  const inner = stateOf(resolved)
  if (inner.kind === 'metric') {
    return collectFilterInputs(inner.state, inner.filters, {}, today, false).referenced
  }
  return compileWidgetQuery({ ...inner.rawWidget, ignoresFilters: false }, inner.filters, {}, today).filters
}

export function defaultWidgetBreakdown(resolved: ResolvedWidget): string | null {
  return ownBreakdown(effectiveWidget(resolved))
}

export function resolveWidgetBreakdown(resolved: ResolvedWidget, breakdown: string | null): string | null {
  const inner = stateOf(resolved)
  if (
    inner.kind === 'metric' &&
    breakdown !== null &&
    inner.state.effectiveWidget.breakdowns === undefined &&
    !inner.state.hasGrain &&
    inner.state.rawWidget.breakdown === breakdown
  ) {
    return null
  }
  const effective = inner.kind === 'metric' ? inner.state.effectiveWidget : inner.rawWidget
  const bound = resolveBreakdown(effective, inner.filters, breakdown)
  return bound ? bound.column : null
}

export function widgetRowSource(resolved: ResolvedWidget): WidgetRowSource {
  const inner = stateOf(resolved)
  if (inner.kind === 'sql') {
    return inner.rawWidget.rows !== undefined && inner.rawWidget.rows.trim() !== ''
      ? { kind: 'sql', widget: inner.rawWidget }
      : { kind: 'none' }
  }
  const { state } = inner
  return {
    kind: 'metric',
    mode: state.kind === 'single-model' ? 'single-model' : 'multi-leg',
    leaves: state.leafLegs,
    allowedDimensions: state.allowedDimensions,
    narrowableColumns: state.narrowableColumns,
    dimensionColumns: state.dimensionColumns,
    leafColumnsByModel: state.leafColumnsByModel,
  }
}

export function collectMetricFilterInputs(
  resolved: ResolvedWidget,
  values: FilterValues,
  today: Day,
): MetricFilterInputs | null {
  const inner = stateOf(resolved)
  if (inner.kind !== 'metric') return null
  return collectFilterInputs(inner.state, inner.filters, values, today)
}
