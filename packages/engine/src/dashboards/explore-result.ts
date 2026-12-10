import { addDays, type Day, type Timezone } from '@etlo/calendar'
import { z } from 'zod'
import type { Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { RunClock, RunMoment } from '../shared/clock.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import {
  type DashboardDef,
  type FilterCapabilities,
  type QueryResult,
  type WidgetDef,
  type WidgetType,
} from '../shared/types.ts'
import {
  assessExploreAvailability,
  assertExploreCutAllowed,
  EMPTY_CALCULATION_AVAILABILITY,
  EMPTY_COMPARISON_AVAILABILITY,
  exploreCalculationSchema,
  exploreComparisonSchema,
  type ExploreAvailability,
  type ExploreCalculation,
  type ExploreCalculationAvailability,
  type ExploreComparison,
  type ExploreComparisonAvailability,
} from './explore-availability.ts'
import {
  defaultWidgetBreakdown,
  effectiveWidget,
  resolveWidget,
  resolveWidgetBreakdown,
  widgetDependencies,
  widgetDisplay,
  widgetMetricDetailsWithSql,
  type ResolvedWidget,
} from './compile/index.ts'
import {
  buildCutQueries,
  cacheScopeOf,
  compileCut,
  executeExploreQuery,
  prepareRowsAndNarrowings,
  renderDisplaySql,
  type CachedExplorePayload,
  type CutQueries,
} from './explore-execute.ts'
import { resolveColumns } from './explore-series-grid.ts'
import type { ExploreComparisonData, ExploreRawPoint } from './explore-series.ts'
import { computeFilterCapabilities } from './filter-capabilities.ts'
import { filterValuesSchema, readFilterValues, type CompiledQuery, type FilterValues } from './filters.ts'
import { maskedErrors, maskedProblems } from './masked-errors.ts'
import type { MetricResolutionContext } from '../metrics/index.ts'
import {
  EMPTY_NARROWABLE,
  exploreNarrowingSchema,
  rowsMeta,
  type ExploreNarrowing,
  type ExploreRowsLeg,
  type NarrowablePointParts,
} from './rows-behind/index.ts'
import { drawableTypes } from './widget-validation.ts'
import { failedWidget, type ExploreWidgetResult, type WidgetCache, type WidgetResult } from './widgets.ts'

export type {
  ExploreCalculation,
  ExploreCalculationAvailability,
  ExploreComparison,
  ExploreComparisonAvailability,
} from './explore-availability.ts'
export type { ExploreAlignedPoint, ExploreComparisonData, ExploreRawPoint } from './explore-series.ts'
export type { ExploreRowsLeg } from './rows-behind/index.ts'

export const exploreInputSchema = z.object({
  widgetId: z.string(),
  filters: filterValuesSchema.optional(),
  breakdown: z.string().nullable().optional(),
  narrowings: z.array(exploreNarrowingSchema).optional(),
  comparison: exploreComparisonSchema.nullable().optional(),
  calculation: exploreCalculationSchema.nullable().optional(),
})

export type ExploreInput = z.infer<typeof exploreInputSchema>

interface ExploreBreakdownOption {
  column: string
  label: string
}

export interface ExploreResult {
  widget: WidgetResult
  breakdowns: ExploreBreakdownOption[]
  breakdown: string | null
  hasRows: boolean
  rowsColumns: string[]
  rowsLegs: ExploreRowsLeg[]
  narrowable: NarrowablePointParts
  types: WidgetType[]
  sql: string
  comparisonSql: string | null
  narrowings: ExploreNarrowing[]
  otherGrouped: boolean
  filterProblems: Record<string, string>
  filterCapabilities: FilterCapabilities
  timezone: Timezone
  periodFilterId: string | null
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
  comparisonAvailability: ExploreComparisonAvailability
  calculationAvailability: ExploreCalculationAvailability
  comparisonData: ExploreComparisonData | null
  rawSeries: ExploreRawPoint[] | null
}

export interface ExploreContext {
  db: Warehouse
  cache: Pick<WidgetCache, 'exploreWidget'>
  revisions: Pick<Revisions, 'all'>
  clock: RunClock
  metrics?: MetricResolutionContext
  mask: MaskSecrets
}

interface ExploreErrorOptions {
  widget: WidgetDef
  error: string
  sql: string
  breakdown: string | null
  filterProblems: Record<string, string>
  filterCapabilities: FilterCapabilities
  timezone: Timezone
}

interface BuildExploreResultOptions {
  resolved: ResolvedWidget
  queries: CutQueries
  outcome: Exclude<ExploreWidgetResult<CachedExplorePayload>, { readonly kind: 'refused' }>
  rowsColumns: QueryResult['columns'] | null
  values: FilterValues
  today: Day
  narrowings: ExploreNarrowing[]
  filterProblems: Record<string, string>
  filterCapabilities: FilterCapabilities
  timezone: Timezone
  availability: ExploreAvailability
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
  mask: MaskSecrets
}

function breakdownOptionsOf(widget: WidgetDef): ExploreBreakdownOption[] {
  return (widget.breakdowns ?? []).map((entry) => ({
    column: entry.column,
    label: entry.label ?? entry.column,
  }))
}

function buildExploreError(options: ExploreErrorOptions): ExploreResult {
  const { widget, error, sql, breakdown, filterProblems, filterCapabilities, timezone } = options
  return {
    widget: { ...failedWidget(widget, error), breakdown },
    breakdowns: breakdownOptionsOf(widget),
    breakdown,
    hasRows: widget.rows !== undefined,
    rowsColumns: [],
    rowsLegs: [],
    narrowable: EMPTY_NARROWABLE,
    types: [],
    sql,
    comparisonSql: null,
    narrowings: [],
    otherGrouped: false,
    filterProblems,
    filterCapabilities,
    timezone,
    periodFilterId: null,
    comparison: null,
    calculation: null,
    comparisonAvailability: EMPTY_COMPARISON_AVAILABILITY,
    calculationAvailability: EMPTY_CALCULATION_AVAILABILITY,
    comparisonData: null,
    rawSeries: null,
  }
}

function comparisonBindingOf(
  comparisonData: ExploreComparisonData | null,
  fallback: WidgetResult['comparison'],
): WidgetResult['comparison'] {
  if (comparisonData === null) return fallback
  return {
    kind: comparisonData.kind,
    from: comparisonData.period.first,
    to: addDays(comparisonData.period.last, 1),
  }
}

async function fallbackComparisonSql(queries: CutQueries, mask: MaskSecrets): Promise<string | null> {
  if (queries.comparisonQuery === null) return null
  return renderDisplaySql(queries.comparisonQuery, mask)
}

type StoredExplorePayload = Omit<
  CachedExplorePayload,
  'comparisonSql' | 'comparisonData' | 'rawSeries' | 'multipleNumericColumns'
> & {
  comparisonSql?: string | null
  comparisonData?: ExploreComparisonData | null
  rawSeries?: ExploreRawPoint[] | null
  multipleNumericColumns?: boolean
}

function normalizeCachedPayload(
  payload: StoredExplorePayload,
  widget: WidgetDef,
  baseQuery: CompiledQuery,
): CachedExplorePayload {
  const multipleNumericColumns =
    payload.multipleNumericColumns !== undefined
      ? payload.multipleNumericColumns
      : resolveColumns(widget, payload.result, baseQuery.grainColumn, baseQuery.breakdown).multipleNumeric
  return {
    result: payload.result,
    sql: payload.sql,
    comparisonSql: payload.comparisonSql ?? null,
    otherGrouped: payload.otherGrouped,
    comparisonData: payload.comparisonData ?? null,
    rawSeries: payload.rawSeries ?? null,
    multipleNumericColumns,
  }
}

async function payloadFields(payload: CachedExplorePayload | null, queries: CutQueries, mask: MaskSecrets) {
  if (payload === null) {
    return {
      result: null,
      sql: await renderDisplaySql(queries.primaryQuery, mask),
      comparisonSql: await fallbackComparisonSql(queries, mask),
      otherGrouped: false,
      comparisonData: null,
      rawSeries: null,
      multipleNumericColumns: false,
    }
  }
  return payload
}

async function buildExploreResult(options: BuildExploreResultOptions): Promise<ExploreResult> {
  const {
    resolved,
    queries,
    outcome,
    rowsColumns,
    values,
    today,
    narrowings,
    filterProblems,
    filterCapabilities,
    timezone,
    availability,
    comparison,
    calculation,
    mask,
  } = options
  const widget = effectiveWidget(resolved)
  const normalized =
    outcome.kind === 'ok' ? normalizeCachedPayload(outcome.payload, widget, queries.baseQuery) : null
  const fields = await payloadFields(normalized, queries, mask)
  const types = fields.result ? drawableTypes(widget, fields.result, queries.baseQuery.breakdown) : []
  const comparisonAvailability = fields.multipleNumericColumns
    ? EMPTY_COMPARISON_AVAILABILITY
    : availability.comparison
  const meta = rowsMeta({
    resolved,
    query: queries.baseQuery,
    result: fields.result,
    rowsColumns,
    values,
    today,
  })
  const display = widgetDisplay(resolved)
  const metricInfo = widgetMetricDetailsWithSql(resolved, fields.sql)
  return {
    widget: {
      ...outcome.widget,
      comparison: comparisonBindingOf(fields.comparisonData, outcome.widget.comparison),
      types,
      ...(display ? { resolved: display } : {}),
      ...(metricInfo ? { metricInfo } : {}),
    },
    breakdowns: breakdownOptionsOf(widget),
    breakdown: queries.baseQuery.breakdown,
    ...meta,
    types,
    sql: fields.sql,
    comparisonSql: fields.comparisonSql,
    narrowings,
    otherGrouped: fields.otherGrouped,
    filterProblems,
    filterCapabilities,
    timezone,
    periodFilterId: availability.period.dateFilter?.id ?? null,
    comparison,
    calculation,
    comparisonAvailability,
    calculationAvailability: availability.calculation,
    comparisonData: fields.comparisonData,
    rawSeries: fields.rawSeries,
  }
}

function tryCompileExploreCut(
  resolved: ResolvedWidget,
  values: FilterValues,
  moment: RunMoment,
  breakdown: string | null,
  narrowed: Parameters<typeof compileCut>[4],
): { ok: true; query: CompiledQuery } | { ok: false; error: string } {
  try {
    return {
      ok: true,
      query: compileCut(resolved, values, moment, breakdown, narrowed),
    }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

function resolveExploreActiveBreakdown(
  resolved: ResolvedWidget,
  inputBreakdown: string | null | undefined,
): { breakdown: string | null; activeBreakdown: string | null } {
  const breakdown = inputBreakdown === undefined ? defaultWidgetBreakdown(resolved) : inputBreakdown
  const activeBreakdown = resolveWidgetBreakdown(resolved, breakdown)
  return { breakdown, activeBreakdown }
}

export async function exploreWidget(
  context: ExploreContext,
  dashboard: DashboardDef,
  rawWidget: WidgetDef,
  input: ExploreInput,
): Promise<ExploreResult> {
  const moment = context.clock()
  const { values, problems: filterProblems } = readFilterValues(dashboard.filters ?? [], input.filters)
  const filterCapabilities = computeFilterCapabilities(dashboard.filters, [rawWidget])
  const resolution = resolveWidget(rawWidget, dashboard.filters, context.metrics)
  if (!resolution.ok) {
    return buildExploreError({
      widget: rawWidget,
      error: resolution.error,
      sql: '',
      breakdown: null,
      filterProblems,
      filterCapabilities,
      timezone: moment.timezone,
    })
  }
  const resolved = resolution.widget
  const widget = effectiveWidget(resolved)
  const { breakdown, activeBreakdown } = resolveExploreActiveBreakdown(resolved, input.breakdown)
  const requestedComparison = input.comparison ?? null
  const requestedCalculation = input.calculation ?? null
  const revisions = await context.revisions.all()
  const prepared = await prepareRowsAndNarrowings({
    db: context.db,
    resolved,
    values,
    moment,
    breakdown,
    narrowings: input.narrowings,
    revisions,
    mask: context.mask,
  })
  if (prepared.kind === 'error') {
    return buildExploreError({
      widget,
      error: prepared.error,
      sql: prepared.sql,
      breakdown: activeBreakdown,
      filterProblems,
      filterCapabilities,
      timezone: moment.timezone,
    })
  }
  const compiledBase = tryCompileExploreCut(resolved, values, moment, breakdown, prepared.narrowed)
  if (!compiledBase.ok) {
    return buildExploreError({
      widget,
      error: compiledBase.error,
      sql: widget.sql ?? '',
      breakdown: activeBreakdown,
      filterProblems,
      filterCapabilities,
      timezone: moment.timezone,
    })
  }
  const baseQuery = compiledBase.query
  const availability = assessExploreAvailability(
    widget,
    dashboard,
    values,
    baseQuery,
    moment.today,
    moment.weekStart,
  )
  assertExploreCutAllowed(
    availability,
    baseQuery.grain,
    requestedComparison,
    requestedCalculation,
    moment.weekStart,
  )
  const queries = buildCutQueries({
    resolved,
    values,
    moment,
    breakdown,
    narrowed: prepared.narrowed,
    baseQuery,
    availability,
    comparison: requestedComparison,
    calculation: requestedCalculation,
  })
  const outcome = await context.cache.exploreWidget({
    dashboardId: dashboard.id,
    widget,
    query: queries.primaryQuery,
    revisions,
    moment,
    dependencies: widgetDependencies(resolved),
    cacheScope: cacheScopeOf({
      comparison: requestedComparison,
      calculation: requestedCalculation,
      queries,
      moment,
    }),
    compute: () =>
      executeExploreQuery({
        db: context.db,
        resolved,
        values,
        moment,
        queries,
        narrowed: prepared.narrowed,
        comparison: requestedComparison,
        calculation: requestedCalculation,
        mask: context.mask,
      }),
  })
  if (outcome.kind === 'refused') throw new Error(outcome.reason)
  return buildExploreResult({
    resolved,
    queries,
    outcome,
    rowsColumns: prepared.rowsColumns,
    values,
    today: moment.today,
    narrowings: prepared.narrowed.narrowings,
    filterProblems,
    filterCapabilities,
    timezone: moment.timezone,
    availability,
    comparison: requestedComparison,
    calculation: requestedCalculation,
    mask: context.mask,
  })
}

export async function maskExploreResult(explored: ExploreResult, mask: MaskSecrets): Promise<ExploreResult> {
  const [maskedWidget] = await maskedErrors([explored.widget], mask)
  const texts = [
    explored.sql,
    ...(explored.comparisonSql !== null ? [explored.comparisonSql] : []),
    ...explored.rowsLegs.map((leg) => leg.label),
    ...explored.breakdowns.map((bd) => bd.label),
  ]
  const masked = await mask(texts)
  let index = 0
  const take = () => masked[index++] ?? ''
  const sql = take()
  const comparisonSql = explored.comparisonSql !== null ? take() : null
  const rowsLegs = explored.rowsLegs.map((leg) => ({ ...leg, label: take() }))
  const breakdowns = explored.breakdowns.map((bd) => ({ ...bd, label: take() }))
  const filterProblems = await maskedProblems(explored.filterProblems, mask)
  return {
    ...explored,
    widget: maskedWidget ?? explored.widget,
    sql,
    comparisonSql,
    rowsLegs,
    breakdowns,
    filterProblems,
  }
}
