import { MONDAY, type ComparisonKind, type Day, type Grain, type Weekday } from '@etlo/calendar'
import { ident } from '../db/sql.ts'
import {
  isDerivedMetric,
  type DerivedMetricDef,
  type MetricDef,
  type MetricFilterValue,
  type MetricQueryOptions,
  type SingleModelMetricDef,
} from '../shared/metrics.ts'
import type { ModelFile } from '../shared/model-checks.ts'
import { resolvePeriodRange, type DayRange, type PeriodLookback } from '../shared/period-bounds.ts'
import type { QueryParams } from '../shared/query-params.ts'
import type { Comparison } from '../shared/types.ts'
import { collectMetricSubgraph, resolveMetricDag } from './dag.ts'
import { buildDerivedStatement, buildSeriesSelectParts, orderByClause } from './compiler-derived.ts'
import { attachExec, buildDirectLeafExec, buildMultiMetricExec } from './compiler-rollup.ts'
import type { RollupSnapshot, SqlStatement } from './rollups/index.ts'
import {
  buildDagCtes,
  buildFullOuterJoinBody,
  buildLeafKpiComparisonSql,
  buildLeafPredicates,
  buildLeafQuery,
  formatLeafSql,
  metricCteName,
  ParamBinder,
  resolveLeafLeg,
  sharedDimensionsOf,
  type JoinedLegRef,
  type LeafNarrowing,
  type LegBreakdownExpr,
  type ResolvedFilter,
  type ResolvedLeafLeg,
} from './leg-join.ts'
import {
  assertSharedNarrowingsOnly,
  assertValidPhysicalNarrowings,
  MetricQueryRefused,
  multiLegTimeCapability,
  resolveBreakdownKey,
  resolveComparison,
  resolveFilterList,
  resolveGrain,
  resolvePeriod,
  singleTimeCapability,
  type MetricFilterEntry,
} from './query-options.ts'

export { MetricQueryRefused }

export interface CompiledSqlStatement {
  sql: string
  params: QueryParams
  exec?: SqlStatement
}

export interface CompiledMetricQuery {
  primary: CompiledSqlStatement
  comparisonQuery: CompiledSqlStatement | null
  comparison: Comparison | null
  period: string | null
  grain: Grain | null
  breakdown: string | null
  appliedFilters: Record<string, MetricFilterValue>
  timeColumn: string | null
  allowedDimensions: string[]
  tables: string[]
}

interface MultiMetricLeg {
  alias: string
  metricId: string
}

export interface MetricCompileExtra {
  periodAs?: ComparisonKind
  periodLookback?: PeriodLookback
  unclippedComparison?: boolean
  grainSql?: string
  breakdownExpr?: LegBreakdownExpr
  seriesAlias?: string
  includeNullSeries?: boolean
  kpiComparison?: boolean
  defaultPeriod?: string
  defaultGrain?: Grain
  dimensionFilters?: readonly MetricFilterEntry[]
  narrowings?: readonly LeafNarrowing[]
  orderByValueDesc?: boolean
  weekStart?: Weekday
  rollups?: RollupSnapshot
}

interface CompileSingleMetricContext {
  metric: SingleModelMetricDef
  modelFile: ModelFile
  options: MetricQueryOptions
  today: Day
  extra?: MetricCompileExtra
}

interface CompileDerivedMetricContext {
  metric: DerivedMetricDef
  metricsById: ReadonlyMap<string, MetricDef>
  modelsByName: ReadonlyMap<string, ModelFile>
  options: MetricQueryOptions
  today: Day
  extra?: MetricCompileExtra
}

interface CompileMultiMetricContext {
  legs: readonly MultiMetricLeg[]
  metricsById: ReadonlyMap<string, MetricDef>
  modelsByName: ReadonlyMap<string, ModelFile>
  options: MetricQueryOptions
  today: Day
  extra?: MetricCompileExtra
}

interface CompileMetricContext {
  metric: MetricDef
  metricsById: ReadonlyMap<string, MetricDef>
  modelsByName: ReadonlyMap<string, ModelFile>
  options: MetricQueryOptions
  today: Day
  extra?: MetricCompileExtra
}

function resolvedBreakdownAlias(
  breakdownKey: string | null,
  extra: MetricCompileExtra | undefined,
): string | null {
  const alias = extra?.seriesAlias ?? breakdownKey
  return alias !== null ? ident(alias) : null
}

function directLeafOrderBy(
  leaf: ResolvedLeafLeg,
  grain: Grain | null,
  breakdownKey: string | null,
  valueAlias: string,
  extra: MetricCompileExtra | undefined,
): string {
  const hasGrain = grain !== null && leaf.timeColumn !== null
  const descCol = extra?.orderByValueDesc ? valueAlias : undefined
  return orderByClause(hasGrain, breakdownKey !== null, descCol)
}

interface DirectLeafStatementArgs {
  leaf: ResolvedLeafLeg
  range: DayRange | null
  grain: Grain | null
  breakdownKey: string | null
  filters: readonly ResolvedFilter[]
  valueAlias: string
  extra: MetricCompileExtra | undefined
  kpiPrevRange: DayRange | null
  allowPhysicalColumns: boolean
}

function directExecFor(
  args: DirectLeafStatementArgs,
  breakdownAlias: string | null,
  orderBy: string,
): SqlStatement | undefined {
  const { extra } = args
  if (!extra?.rollups) return undefined
  return buildDirectLeafExec(
    {
      ...args,
      narrowings: extra.narrowings,
      includeNullSeries: extra.includeNullSeries === true,
      breakdownAlias,
      grainSql: extra.grainSql,
      breakdownExpr: extra.breakdownExpr,
      orderBy,
    },
    extra.rollups,
  )
}

function buildDirectLeafStatement(args: DirectLeafStatementArgs): CompiledSqlStatement {
  const binder = new ParamBinder()
  const narrowings = args.extra?.narrowings
  const predicates = buildLeafPredicates(
    args.leaf,
    args.range,
    args.filters,
    binder,
    narrowings,
    args.allowPhysicalColumns,
  )
  const breakdownAlias = resolvedBreakdownAlias(args.breakdownKey, args.extra)
  const orderBy = directLeafOrderBy(args.leaf, args.grain, args.breakdownKey, args.valueAlias, args.extra)
  const exec = directExecFor(args, breakdownAlias, orderBy)
  if (args.kpiPrevRange && args.grain === null && args.breakdownKey === null) {
    const prevPredicates = buildLeafPredicates(
      args.leaf,
      args.kpiPrevRange,
      args.filters,
      binder,
      narrowings,
      args.allowPhysicalColumns,
    )
    return attachExec(
      { sql: buildLeafKpiComparisonSql(args.leaf, predicates, prevPredicates), params: binder.params },
      exec,
    )
  }
  const built = buildLeafQuery({
    leaf: args.leaf,
    predicates,
    grain: args.grain,
    breakdownKey: args.breakdownKey,
    binder,
    periodAlias: 'period',
    breakdownAlias,
    valueAlias: args.valueAlias,
    includeNullSeries: args.extra?.includeNullSeries === true,
    grainSql: args.extra?.grainSql,
    breakdownExpr: args.extra?.breakdownExpr,
    orderBy,
  })
  return attachExec({ sql: formatLeafSql(built), params: binder.params }, exec)
}

function resolveSingleLegInputs(
  metric: SingleModelMetricDef,
  modelFile: ModelFile,
  options: MetricQueryOptions,
  today: Day,
  extra: MetricCompileExtra | undefined,
) {
  assertValidPhysicalNarrowings(extra?.narrowings)
  const leaf = resolveLeafLeg(metric, modelFile)
  const allowedDimensions = [...leaf.dimensions.keys()]
  const time = singleTimeCapability(metric, leaf.timeColumn)
  const period = resolvePeriod(extra?.defaultPeriod ?? metric.defaultPeriod, options, time)
  const weekStart = extra?.weekStart ?? MONDAY
  const grain = resolveGrain(
    extra?.defaultGrain ?? metric.defaultGrain,
    options,
    period,
    time,
    today,
    weekStart,
  )
  const breakdownKey = resolveBreakdownKey(time.subject, options.breakdown, allowedDimensions, false)
  const { resolved: filters, applied: appliedFilters } = resolveFilterList(
    time.subject,
    options.filters,
    allowedDimensions,
    false,
    extra?.dimensionFilters,
  )
  const compared = resolveComparison(options.compare, period, time, today, weekStart)
  const range = computePeriodRange(period, today, extra)
  const kpiPrev = resolveKpiComparison(extra, grain, breakdownKey, period, time, today, weekStart)
  return {
    leaf,
    allowedDimensions,
    period,
    grain,
    breakdownKey,
    filters,
    appliedFilters,
    compared,
    range,
    kpiPrev,
  }
}

function compileSingleModelMetricQuery({
  metric,
  modelFile,
  options,
  today,
  extra,
}: CompileSingleMetricContext): CompiledMetricQuery {
  const r = resolveSingleLegInputs(metric, modelFile, options, today, extra)
  const primary = buildDirectLeafStatement({
    leaf: r.leaf,
    range: r.range,
    grain: r.grain,
    breakdownKey: r.breakdownKey,
    filters: r.filters,
    valueAlias: 'value',
    extra,
    kpiPrevRange: r.kpiPrev?.range ?? null,
    allowPhysicalColumns: true,
  })
  const comparisonQuery = r.compared
    ? buildDirectLeafStatement({
        leaf: r.leaf,
        range: r.compared.range,
        grain: r.grain,
        breakdownKey: r.breakdownKey,
        filters: r.filters,
        valueAlias: 'value',
        extra,
        kpiPrevRange: null,
        allowPhysicalColumns: true,
      })
    : null

  return {
    primary,
    comparisonQuery,
    comparison: r.compared?.comparison ?? r.kpiPrev?.comparison ?? null,
    period: r.period,
    grain: r.grain,
    breakdown: r.breakdownKey,
    appliedFilters: r.appliedFilters,
    timeColumn: r.leaf.timeColumn,
    allowedDimensions: r.allowedDimensions,
    tables: [`models.${metric.model}`],
  }
}

function resolveLeavesMap(
  leaves: readonly SingleModelMetricDef[],
  modelsByName: ReadonlyMap<string, ModelFile>,
): Map<string, ResolvedLeafLeg> {
  const map = new Map<string, ResolvedLeafLeg>()
  for (const leafMetric of leaves) {
    const modelFile = modelsByName.get(leafMetric.model)
    if (!modelFile) {
      throw new MetricQueryRefused(
        `Backing model "${leafMetric.model}" for metric "${leafMetric.id}" does not exist.`,
      )
    }
    map.set(leafMetric.id, resolveLeafLeg(leafMetric, modelFile))
  }
  return map
}

function computePeriodRange(period: string | null, today: Day, extra?: MetricCompileExtra): DayRange | null {
  if (period === null || period === 'all_time') return null
  return resolvePeriodRange(
    period,
    today,
    extra?.periodAs ?? null,
    extra?.periodLookback,
    extra?.unclippedComparison === true,
    extra?.weekStart ?? MONDAY,
  )
}

function resolveMultiLegInputs(
  subject: string,
  leaves: readonly SingleModelMetricDef[],
  modelsByName: ReadonlyMap<string, ModelFile>,
  defaultPeriod: string | undefined,
  defaultGrain: Grain | undefined,
  options: MetricQueryOptions,
  today: Day,
  extra?: MetricCompileExtra,
) {
  const leavesById = resolveLeavesMap(leaves, modelsByName)
  const leafList = [...leavesById.values()]
  const allowedDimensions = sharedDimensionsOf(leafList)
  assertSharedNarrowingsOnly(subject, extra?.narrowings, allowedDimensions)
  const time = multiLegTimeCapability(subject, leafList)
  const period = resolvePeriod(extra?.defaultPeriod ?? defaultPeriod, options, time)
  const weekStart = extra?.weekStart ?? MONDAY
  const grain = resolveGrain(extra?.defaultGrain ?? defaultGrain, options, period, time, today, weekStart)
  const breakdownKey = resolveBreakdownKey(subject, options.breakdown, allowedDimensions, true)
  const { resolved: filters, applied: appliedFilters } = resolveFilterList(
    subject,
    options.filters,
    allowedDimensions,
    true,
    extra?.dimensionFilters,
  )
  const compared = resolveComparison(options.compare, period, time, today, weekStart)
  const range = computePeriodRange(period, today, extra)
  return {
    leavesById,
    allowedDimensions,
    time,
    period,
    grain,
    breakdownKey,
    filters,
    appliedFilters,
    compared,
    range,
  }
}

function resolveKpiComparison(
  extra: MetricCompileExtra | undefined,
  grain: Grain | null,
  breakdownKey: string | null,
  period: string | null,
  time: ReturnType<typeof multiLegTimeCapability>,
  today: Day,
  weekStart?: Weekday,
) {
  if (!extra?.kpiComparison || grain !== null || breakdownKey !== null) return null
  if (period === null || period === 'all_time' || !time.hasTime) return null
  const range = resolvePeriodRange(period, today, 'previous', undefined, false, weekStart)
  if (range.from === null || range.to === null) return null
  return { comparison: { kind: 'previous' as const, from: range.from, to: range.to }, range }
}

function compileDerivedMetricQuery({
  metric,
  metricsById,
  modelsByName,
  options,
  today,
  extra,
}: CompileDerivedMetricContext): CompiledMetricQuery {
  const dag = resolveMetricDag(metric.id, metricsById)
  if (!dag.ok) throw new MetricQueryRefused(dag.problem)
  const resolved = resolveMultiLegInputs(
    `derived metric "${metric.id}"`,
    dag.leaves,
    modelsByName,
    metric.defaultPeriod,
    metric.defaultGrain,
    options,
    today,
    extra,
  )
  const kpiPrev = resolveKpiComparison(
    extra,
    resolved.grain,
    resolved.breakdownKey,
    resolved.period,
    resolved.time,
    today,
    extra?.weekStart,
  )
  const primary = buildDerivedStatement(
    metric,
    dag.ordered,
    resolved.leavesById,
    resolved.range,
    resolved.grain,
    resolved.breakdownKey,
    resolved.filters,
    extra,
    kpiPrev?.range ?? null,
  )
  const comparisonQuery = resolved.compared
    ? buildDerivedStatement(
        metric,
        dag.ordered,
        resolved.leavesById,
        resolved.compared.range,
        resolved.grain,
        resolved.breakdownKey,
        resolved.filters,
        extra,
      )
    : null
  return {
    primary,
    comparisonQuery,
    comparison: resolved.compared?.comparison ?? kpiPrev?.comparison ?? null,
    period: resolved.period,
    grain: resolved.grain,
    breakdown: resolved.breakdownKey,
    appliedFilters: resolved.appliedFilters,
    timeColumn: null,
    allowedDimensions: resolved.allowedDimensions,
    tables: dag.leafModels.map((model) => `models.${model}`),
  }
}

function soleDirectLeaf(
  legs: readonly MultiMetricLeg[],
  ordered: readonly MetricDef[],
  leavesById: ReadonlyMap<string, ResolvedLeafLeg>,
): { alias: string; leaf: ResolvedLeafLeg } | null {
  if (legs.length !== 1 || ordered.length !== 1) return null
  const leg = legs[0]
  const leaf = leg ? leavesById.get(leg.metricId) : undefined
  return leg && leaf ? { alias: leg.alias, leaf } : null
}

function buildMultiMetricStatement(
  legs: readonly MultiMetricLeg[],
  ordered: readonly MetricDef[],
  leavesById: ReadonlyMap<string, ResolvedLeafLeg>,
  range: DayRange | null,
  grain: Grain | null,
  breakdownKey: string | null,
  filters: readonly ResolvedFilter[],
  extra?: MetricCompileExtra,
): CompiledSqlStatement {
  const sole = soleDirectLeaf(legs, ordered, leavesById)
  if (sole) {
    return buildDirectLeafStatement({
      leaf: sole.leaf,
      range,
      grain,
      breakdownKey,
      filters,
      valueAlias: ident(sole.alias),
      extra,
      kpiPrevRange: null,
      allowPhysicalColumns: false,
    })
  }
  const binder = new ParamBinder()
  const ctes = buildDagCtes({
    ordered,
    leavesById,
    range,
    grain,
    breakdownKey,
    filters,
    narrowings: extra?.narrowings,
    binder,
    grainSql: extra?.grainSql,
    breakdownExpr: extra?.breakdownExpr,
  })
  const legRefs: JoinedLegRef[] = legs.map((leg) => ({
    alias: leg.alias,
    cteName: metricCteName(leg.metricId),
  }))
  const joinedBody = buildFullOuterJoinBody(legRefs, grain !== null, breakdownKey !== null)
  ctes.push(`__multi_join AS (\n${joinedBody}\n)`)
  const seriesParts = buildSeriesSelectParts(grain, breakdownKey, extra)
  const selectParts = [...seriesParts, ...legs.map((leg) => ident(leg.alias))]
  const firstAlias = legs[0] ? ident(legs[0].alias) : undefined
  const order = orderByClause(
    grain !== null,
    breakdownKey !== null,
    extra?.orderByValueDesc ? firstAlias : undefined,
  )
  const exec = extra?.rollups
    ? buildMultiMetricExec({
        legs,
        ordered,
        leavesById,
        range,
        grain,
        breakdownKey,
        filters,
        ...extra,
        selectParts: seriesParts,
        order,
      })
    : undefined
  const sql = `WITH ${ctes.join(',\n')}\nSELECT ${selectParts.join(', ')}\nFROM __multi_join${order}`
  return attachExec({ sql, params: binder.params }, exec)
}

export function compileMultiMetricQuery({
  legs,
  metricsById,
  modelsByName,
  options,
  today,
  extra,
}: CompileMultiMetricContext): CompiledMetricQuery {
  if (legs.length === 0) {
    throw new MetricQueryRefused('Multi-metric query requires at least one metric.')
  }
  const dag = collectMetricSubgraph(
    legs.map((leg) => leg.metricId),
    metricsById,
  )
  if (!dag.ok) throw new MetricQueryRefused(dag.problem)
  const resolved = resolveMultiLegInputs(
    `multi-metric query (${legs.map((leg) => leg.metricId).join(', ')})`,
    dag.leaves,
    modelsByName,
    undefined,
    undefined,
    options,
    today,
    extra,
  )
  const primary = buildMultiMetricStatement(
    legs,
    dag.ordered,
    resolved.leavesById,
    resolved.range,
    resolved.grain,
    resolved.breakdownKey,
    resolved.filters,
    extra,
  )
  const comparisonQuery = resolved.compared
    ? buildMultiMetricStatement(
        legs,
        dag.ordered,
        resolved.leavesById,
        resolved.compared.range,
        resolved.grain,
        resolved.breakdownKey,
        resolved.filters,
        extra,
      )
    : null
  return {
    primary,
    comparisonQuery,
    comparison: resolved.compared?.comparison ?? null,
    period: resolved.period,
    grain: resolved.grain,
    breakdown: resolved.breakdownKey,
    appliedFilters: resolved.appliedFilters,
    timeColumn: null,
    allowedDimensions: resolved.allowedDimensions,
    tables: dag.leafModels.map((model) => `models.${model}`),
  }
}

export function compileMetricQuery({
  metric,
  metricsById,
  modelsByName,
  options,
  today,
  extra,
}: CompileMetricContext): CompiledMetricQuery {
  if (isDerivedMetric(metric)) {
    return compileDerivedMetricQuery({ metric, metricsById, modelsByName, options, today, extra })
  }
  const modelFile = modelsByName.get(metric.model)
  if (!modelFile) {
    throw new MetricQueryRefused(`Backing model "${metric.model}" for metric "${metric.id}" does not exist.`)
  }
  return compileSingleModelMetricQuery({ metric, modelFile, options, today, extra })
}
