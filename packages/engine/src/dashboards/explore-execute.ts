import type { Warehouse } from '../db/warehouse.ts'
import type { RunMoment } from '../shared/clock.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import type { PeriodLookback } from '../shared/period-bounds.ts'
import { inlineMaskedParams } from '../shared/query-params.ts'
import type { QueryResult } from '../shared/types.ts'
import type { ExploreAvailability, ExploreCalculation, ExploreComparison } from './explore-availability.ts'
import {
  compileWidgetCut,
  effectiveWidget,
  type PeriodCompileOptions,
  type ResolvedWidget,
} from './compile/index.ts'
import { buildTopFiveBreakdownExpr, rankBreakdown } from './explore-ranking.ts'
import { planExploreGrid, resolveColumns, type ExploreGridPlan } from './explore-series-grid.ts'
import { transformExploreSeries, type ExploreComparisonData, type ExploreRawPoint } from './explore-series.ts'
import type { CompiledQuery, FilterValues } from './filters.ts'
import { compileNarrowings, type CompiledNarrowings, type ExploreNarrowing } from './rows-behind/index.ts'
import { MAX_WIDGET_ROWS, type ExploreComputeOutcome } from './widgets.ts'

export interface CachedExplorePayload {
  result: QueryResult
  sql: string
  comparisonSql: string | null
  otherGrouped: boolean
  comparisonData: ExploreComparisonData | null
  rawSeries: ExploreRawPoint[] | null
  multipleNumericColumns: boolean
}

export interface CutQueries {
  baseQuery: CompiledQuery
  primaryQuery: CompiledQuery
  comparisonQuery: CompiledQuery | null
  lookback: PeriodLookback | undefined
  periodFilterId: string | undefined
  gridPlan: ExploreGridPlan
}

export interface PrepareRowsOptions {
  db: Warehouse
  resolved: ResolvedWidget
  values: FilterValues
  moment: RunMoment
  breakdown: string | null
  narrowings: readonly ExploreNarrowing[] | undefined
  revisions?: ReadonlyMap<string, number>
  mask: MaskSecrets
}

interface SelectPrimaryOptions {
  db: Warehouse
  resolved: ResolvedWidget
  values: FilterValues
  moment: RunMoment
  queries: CutQueries
  narrowed: CompiledNarrowings
  mask: MaskSecrets
}

export interface ExecuteExploreOptions extends SelectPrimaryOptions {
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
}

export interface BuildCutQueriesOptions {
  resolved: ResolvedWidget
  values: FilterValues
  moment: RunMoment
  breakdown: string | null
  narrowed: CompiledNarrowings
  baseQuery: CompiledQuery
  availability: ExploreAvailability
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
}

export interface CacheScopeOptions {
  comparison: ExploreComparison | null
  calculation: ExploreCalculation | null
  queries: CutQueries
  moment: RunMoment
}

export async function renderDisplaySql(query: CompiledQuery, mask: MaskSecrets): Promise<string> {
  return inlineMaskedParams(query.sql, query.params, mask)
}

export function compileCut(
  resolved: ResolvedWidget,
  values: FilterValues,
  moment: RunMoment,
  breakdown: string | null,
  narrowed: CompiledNarrowings,
  periodOptions?: PeriodCompileOptions,
): CompiledQuery {
  return compileWidgetCut(resolved, values, moment.today, {
    breakdown,
    rowsWhere: narrowed.where,
    rowsParams: narrowed.params,
    narrowings: narrowed.narrowings,
    weekStart: moment.weekStart,
    ...periodOptions,
  })
}

async function fallbackDisplaySql(options: PrepareRowsOptions): Promise<string> {
  const { resolved, values, moment, breakdown, mask } = options
  try {
    const fallback = compileWidgetCut(resolved, values, moment.today, {
      breakdown,
      weekStart: moment.weekStart,
    })
    return await renderDisplaySql(fallback, mask)
  } catch {
    return effectiveWidget(resolved).sql ?? ''
  }
}

export async function prepareRowsAndNarrowings(
  options: PrepareRowsOptions,
): Promise<
  | { kind: 'ok'; rowsColumns: QueryResult['columns'] | null; narrowed: CompiledNarrowings }
  | { kind: 'error'; error: string; sql: string }
> {
  const { db, resolved, values, moment, narrowings, revisions } = options
  try {
    const compiled = await compileNarrowings({
      db,
      resolved,
      values,
      today: moment.today,
      narrowings,
      revisions,
    })
    return { kind: 'ok', rowsColumns: compiled.rowsColumns, narrowed: compiled.narrowed }
  } catch (error) {
    if (narrowings && narrowings.length > 0) throw error
    return { kind: 'error', error: (error as Error).message, sql: await fallbackDisplaySql(options) }
  }
}

async function selectPrimaryResult(
  options: SelectPrimaryOptions,
): Promise<{ result: QueryResult; sql: string; otherGrouped: boolean; truncated: boolean }> {
  const { db, resolved, values, moment, queries, narrowed, mask } = options
  const { baseQuery, primaryQuery, lookback, periodFilterId } = queries
  if (baseQuery.breakdown === null) {
    const { truncated, ...selected } = await db.select(primaryQuery.sql, MAX_WIDGET_ROWS, primaryQuery.params)
    return {
      result: selected,
      sql: await renderDisplaySql(primaryQuery, mask),
      otherGrouped: false,
      truncated,
    }
  }
  const ranked = await rankBreakdown(db, resolved, values, moment.today, baseQuery, {
    breakdown: baseQuery.breakdown,
    rowsWhere: narrowed.where,
    rowsParams: narrowed.params,
    narrowings: narrowed.narrowings,
  })
  if (ranked.kind === 'all') {
    if (!lookback && ranked.baseResult !== undefined) {
      return {
        result: ranked.baseResult,
        sql: await renderDisplaySql(baseQuery, mask),
        otherGrouped: false,
        truncated: ranked.truncated ?? false,
      }
    }
    const query = lookback ? primaryQuery : baseQuery
    const { truncated, ...selected } = await db.select(query.sql, MAX_WIDGET_ROWS, query.params)
    return {
      result: selected,
      sql: await renderDisplaySql(query, mask),
      otherGrouped: false,
      truncated,
    }
  }
  const breakdownColumn = baseQuery.breakdown
  const grouped = compileWidgetCut(resolved, values, moment.today, {
    breakdown: breakdownColumn,
    breakdownSql: (bind) => buildTopFiveBreakdownExpr(breakdownColumn, ranked.kept, bind),
    rowsWhere: narrowed.where,
    rowsParams: narrowed.params,
    narrowings: narrowed.narrowings,
    periodLookback: lookback,
    periodFilterId,
    weekStart: moment.weekStart,
  })
  const { truncated, ...selected } = await db.select(grouped.sql, MAX_WIDGET_ROWS, grouped.params)
  return {
    result: selected,
    sql: await renderDisplaySql(grouped, mask),
    otherGrouped: true,
    truncated,
  }
}

async function selectComparisonResult(
  db: Warehouse,
  comparisonQuery: CompiledQuery | null,
): Promise<{ result: QueryResult; truncated: boolean } | null> {
  if (comparisonQuery === null) return null
  const { truncated, ...selected } = await db.select(
    comparisonQuery.sql,
    MAX_WIDGET_ROWS,
    comparisonQuery.params,
  )
  return { result: selected, truncated }
}

function assertNotTruncated(
  primary: { truncated: boolean },
  compSelected: { truncated: boolean } | null,
  calculation: ExploreCalculation | null,
): void {
  if (primary.truncated || compSelected?.truncated) {
    const subject = calculation !== null ? 'calculation' : 'comparison'
    throw new Error(
      `This query returned more than ${MAX_WIDGET_ROWS.toLocaleString('en-US')} rows, so the ${subject} would be incomplete; pick a coarser grain, a shorter period, or narrow the series.`,
    )
  }
}

export async function executeExploreQuery(
  options: ExecuteExploreOptions,
): Promise<ExploreComputeOutcome<CachedExplorePayload>> {
  const { db, resolved, values, moment, queries, narrowed, comparison, calculation, mask } = options
  const widget = effectiveWidget(resolved)
  const [primary, compSelected] = await Promise.all([
    selectPrimaryResult({ db, resolved, values, moment, queries, narrowed, mask }),
    selectComparisonResult(db, queries.comparisonQuery),
  ])
  const comparisonSql = queries.comparisonQuery ? await renderDisplaySql(queries.comparisonQuery, mask) : null
  const columns = resolveColumns(
    widget,
    primary.result,
    queries.baseQuery.grainColumn,
    queries.baseQuery.breakdown,
  )
  const multipleNumericColumns = columns.multipleNumeric
  const grain = queries.baseQuery.grain
  if ((comparison === null && calculation === null) || grain === null) {
    return {
      kind: 'ok',
      payload: {
        result: primary.result,
        sql: primary.sql,
        comparisonSql,
        otherGrouped: primary.otherGrouped,
        comparisonData: null,
        rawSeries: null,
        multipleNumericColumns,
      },
    }
  }
  if (comparison !== null && multipleNumericColumns) {
    return {
      kind: 'refused',
      reason:
        'Comparison is only available on single-series charts (this query returns multiple numeric columns)',
    }
  }
  assertNotTruncated(primary, compSelected, calculation)
  const transformed = transformExploreSeries({
    completePeriodsOnly: widget.completePeriodsOnly === true,
    grain,
    today: moment.today,
    weekStart: moment.weekStart,
    gridPlan: queries.gridPlan,
    columns,
    calculation,
    primaryResult: primary.result,
    comparisonResult: compSelected ? compSelected.result : null,
  })
  return {
    kind: 'ok',
    payload: {
      result: transformed.result,
      sql: primary.sql,
      comparisonSql,
      otherGrouped: primary.otherGrouped,
      comparisonData: transformed.comparisonData,
      rawSeries: transformed.rawSeries,
      multipleNumericColumns,
    },
  }
}

export function buildCutQueries(options: BuildCutQueriesOptions): CutQueries {
  const { resolved, values, moment, breakdown, narrowed, baseQuery, availability, comparison, calculation } =
    options
  const periodFilterId = availability.period.dateFilter?.id
  const gridPlan = planExploreGrid({
    period: availability.period,
    grain: baseQuery.grain,
    today: moment.today,
    weekStart: moment.weekStart,
    comparison,
    calculation,
  })
  const lookback: PeriodLookback | undefined =
    calculation?.kind === 'rolling' && baseQuery.grain !== null && gridPlan.primary.kind === 'bounded'
      ? { buckets: calculation.window - 1, grain: baseQuery.grain }
      : undefined
  const primaryQuery = lookback
    ? compileCut(resolved, values, moment, breakdown, narrowed, {
        periodLookback: lookback,
        periodFilterId,
      })
    : baseQuery
  const comparisonQuery =
    comparison !== null
      ? compileCut(resolved, values, moment, breakdown, narrowed, {
          periodAs: comparison,
          periodLookback: lookback,
          unclippedComparison: gridPlan.paceTail,
          periodFilterId,
        })
      : null
  return { baseQuery, primaryQuery, comparisonQuery, lookback, periodFilterId, gridPlan }
}

export function cacheScopeOf(options: CacheScopeOptions): unknown {
  const { comparison, calculation, queries, moment } = options
  if (comparison === null && calculation === null) return undefined
  return {
    comparison,
    calculation,
    comparisonQuery: queries.comparisonQuery
      ? { sql: queries.comparisonQuery.sql, params: queries.comparisonQuery.params }
      : null,
    today: moment.today,
    gridPlan: queries.gridPlan,
  }
}
