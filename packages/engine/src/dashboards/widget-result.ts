import type { Day, Timezone } from '@etlo/calendar'
import { normalizeIgnoresFilters } from '../shared/ignores-filters.ts'
import type { WidgetMetricDetails } from '../shared/metrics.ts'
import type { QueryParams } from '../shared/query-params.ts'
import type {
  Comparison,
  Grain,
  IgnoresFilters,
  QueryResult,
  WidgetDef,
  WidgetType,
} from '../shared/types.ts'
import { emptyQuery, type CompiledQuery } from './filters.ts'
import type { WidgetResolvedDisplay } from './compile/index.ts'

export interface WidgetResult {
  id: string
  result: QueryResult | null
  error: string | null
  cached: boolean
  computedAt: string | null
  durationMs: number | null
  dependencies: string[]
  filters: string[]
  grain: Grain | null
  grainFilter: string | null
  grainColumn: string | null
  comparison: Comparison | null
  breakdown: string | null
  ignoresFilters: IgnoresFilters
  types?: WidgetType[]
  rowsBehind?: boolean
  resolved?: WidgetResolvedDisplay
  metricInfo?: WidgetMetricDetails
}

export interface WidgetDefinition {
  definition: string
  filterDefinitions: string
  filterBounds: ReadonlyMap<string, string>
  metricSnapshots?: ReadonlyMap<string, string>
  modelMetadataSnapshots?: ReadonlyMap<string, string>
}

export interface CacheReading {
  readonly tables: ReadonlyMap<string, number>
  readonly clockBucket: string | null
  readonly timezone: Timezone
}

export type WidgetKey =
  | ({ kind: 'compiled'; keyedWith: ReadonlyMap<string, number> } & WidgetDefinition & CacheReading)
  | { kind: 'not-compiled' }

export interface KeyedWidget {
  widget: WidgetResult
  key: WidgetKey
}

export interface RemovedFromDashboard {
  widgetIds: string[]
  filterIds: string[]
}

export type DashboardScope = { readonly kind: 'dashboard'; readonly dashboardId: string }
export type DraftScope = { readonly kind: 'draft'; readonly subject: string; readonly dashboardId: string }
export type WidgetScope = DashboardScope | DraftScope

export function dashboardScope(dashboardId: string): DashboardScope {
  return { kind: 'dashboard', dashboardId }
}

export function draftScope(subject: string, dashboardId: string): DraftScope {
  return { kind: 'draft', subject, dashboardId }
}

export type ForgetTarget =
  | { readonly kind: 'dashboard'; readonly dashboardId: string }
  | { readonly kind: 'removed'; readonly dashboardId: string; readonly removed: RemovedFromDashboard }
  | { readonly kind: 'draft'; readonly subject: string; readonly dashboardId: string }

export interface FilterOptionsRequest {
  readonly dashboardId: string
  readonly filterId: string
  readonly sql: string
  readonly params?: QueryParams
  readonly variant?: string | null
  readonly today?: Day | null
  readonly revisions: ReadonlyMap<string, number>
  readonly timezone: Timezone
  readonly dependencies?: readonly string[]
  readonly maxRows?: number
}

export type FilterOptionsResult =
  | {
      readonly ok: true
      readonly result: QueryResult
      readonly cached: boolean
      readonly computedAt: string
      readonly durationMs: number
    }
  | { readonly ok: false; readonly error: string }

export const MAX_WIDGET_ROWS = 5_000

export function widgetBindings(query: CompiledQuery) {
  return {
    filters: query.filters,
    grain: query.grain,
    grainFilter: query.grainFilter,
    grainColumn: query.grainColumn,
    comparison: query.comparison,
    breakdown: query.breakdown,
  }
}

export type WidgetOutcome =
  | {
      readonly kind: 'ok'
      readonly result: QueryResult
      readonly cached: boolean
      readonly computedAt: string
      readonly durationMs: number
    }
  | { readonly kind: 'error'; readonly error: string }

export function assembleWidgetResult(
  widget: WidgetDef,
  query: CompiledQuery,
  dependencies: string[],
  outcome: WidgetOutcome,
): WidgetResult {
  const base = {
    id: widget.id,
    dependencies,
    ...widgetBindings(query),
    ignoresFilters: normalizeIgnoresFilters(widget.ignoresFilters),
  }
  return outcome.kind === 'ok'
    ? {
        ...base,
        result: outcome.result,
        error: null,
        cached: outcome.cached,
        computedAt: outcome.computedAt,
        durationMs: outcome.durationMs,
      }
    : { ...base, result: null, error: outcome.error, cached: false, computedAt: null, durationMs: null }
}

export function failedWidget(widget: WidgetDef, error: string): WidgetResult {
  return {
    id: widget.id,
    result: null,
    error,
    cached: false,
    computedAt: null,
    durationMs: null,
    dependencies: [],
    ...widgetBindings(emptyQuery(widget.sql ?? '')),
    ignoresFilters: normalizeIgnoresFilters(widget.ignoresFilters),
  }
}
