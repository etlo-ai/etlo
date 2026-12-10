import type { Grain } from '@etlo/calendar'
import { LOCAL_DAY_START, LOCAL_TIME, LOCAL_WEEK_START } from '../db/local-time.ts'
import { ident, wrapSqlExpr } from '../db/sql.ts'
import { compileFilterPredicate, type FilterPredicate } from '../shared/filter-predicates.ts'
import {
  isDerivedMetric,
  type DerivedMetricDef,
  type MetricDef,
  type SingleModelMetricDef,
} from '../shared/metrics.ts'
import type { ModelDimensions, ModelFile } from '../shared/model-checks.ts'
import type { DayRange } from '../shared/period-bounds.ts'
import type { QueryParam, QueryParams } from '../shared/query-params.ts'

interface ResolvedDimension {
  key: string
  column: string
}

export interface ResolvedLeafLeg {
  metric: SingleModelMetricDef
  modelFile: ModelFile
  timeColumn: string | null
  dimensions: Map<string, ResolvedDimension>
}

export interface ResolvedFilter {
  key: string
  predicate: FilterPredicate
}

type LeafNarrowingValue = string | number | boolean | null

export interface LeafNarrowing {
  key: string
  value: LeafNarrowingValue
  physicalColumn?: string
}

export interface JoinedLegRef {
  alias: string
  cteName: string
}

export interface LatestScopeOptions {
  from: string
  timeColumn: string
  predicates: readonly string[]
  bucketExpr?: string
  ctePrefix?: string
}

export interface LatestScopeCtes {
  ctes: string[]
  latestCte: string
  bucketColumn: '__bucket' | null
}

export function buildLatestScopeCtes(options: LatestScopeOptions): LatestScopeCtes {
  const prefix = options.ctePrefix ?? ''
  const timeCol = ident(options.timeColumn)
  const where = options.predicates.length > 0 ? `\n  WHERE ${options.predicates.join(' AND ')}` : ''
  const baseCte = `${prefix}base`
  const latestCte = `${prefix}latest`
  if (options.bucketExpr === undefined) {
    return {
      ctes: [
        `${baseCte} AS (\n  SELECT * FROM ${options.from}${where}\n)`,
        `${latestCte} AS (\n  SELECT * FROM ${baseCte}\n  WHERE ${timeCol} = (SELECT MAX(${timeCol}) FROM ${baseCte})\n)`,
      ],
      latestCte,
      bucketColumn: null,
    }
  }
  const bucketLatestCte = `${prefix}bucket_latest`
  return {
    ctes: [
      `${baseCte} AS (\n  SELECT *, ${options.bucketExpr} AS __bucket\n  FROM ${options.from}${where}\n)`,
      `${bucketLatestCte} AS (\n  SELECT __bucket, MAX(${timeCol}) AS __max_time\n  FROM ${baseCte}\n  GROUP BY __bucket\n)`,
      `${latestCte} AS (\n  SELECT b.*\n  FROM ${baseCte} b\n  INNER JOIN ${bucketLatestCte} bl\n    ON b.__bucket = bl.__bucket AND b.${timeCol} = bl.__max_time\n)`,
    ],
    latestCte,
    bucketColumn: '__bucket',
  }
}

export class ParamBinder {
  private count = 0
  readonly params: QueryParams = {}

  bind(value: QueryParam): string {
    const name = `p${++this.count}`
    this.params[name] = value
    return `$${name}`
  }
}

function allowedDimensionsOf(
  metric: SingleModelMetricDef,
  modelFile: ModelFile,
): Map<string, ResolvedDimension> {
  const declared: ModelDimensions =
    modelFile.sidecar.kind === 'valid' ? (modelFile.sidecar.dimensions ?? {}) : {}
  const keys =
    metric.dimensions !== undefined
      ? metric.dimensions.filter((key) => Object.hasOwn(declared, key))
      : Object.keys(declared)
  const map = new Map<string, ResolvedDimension>()
  for (const key of keys.sort()) {
    const entry = declared[key]
    map.set(key, { key, column: entry?.column ?? key })
  }
  return map
}

function effectiveTimeColumnOf(metric: SingleModelMetricDef, modelFile: ModelFile): string | null {
  if (metric.timeColumn !== undefined) return metric.timeColumn
  if (modelFile.sidecar.kind === 'valid' && modelFile.sidecar.timeColumn !== undefined) {
    return modelFile.sidecar.timeColumn
  }
  return null
}

export function resolveLeafLeg(metric: SingleModelMetricDef, modelFile: ModelFile): ResolvedLeafLeg {
  return {
    metric,
    modelFile,
    timeColumn: effectiveTimeColumnOf(metric, modelFile),
    dimensions: allowedDimensionsOf(metric, modelFile),
  }
}

export function sharedDimensionsOf(leaves: readonly ResolvedLeafLeg[]): string[] {
  const [first, ...rest] = leaves
  if (!first) return []
  return [...first.dimensions.keys()].filter((key) => rest.every((leaf) => leaf.dimensions.has(key))).sort()
}

export function metricCteName(metricId: string, prefix = ''): string {
  return `__${prefix}m_${metricId}`
}

export function joinCteName(metricId: string, prefix = ''): string {
  return `__${prefix}j_${metricId}`
}

export type LegBreakdownExpr = (column: string, bind: (value: QueryParam) => string) => string

function appendRangePredicates(
  predicates: string[],
  timeColumn: string | null,
  range: DayRange | null,
  binder: ParamBinder,
): void {
  if (range === null || timeColumn === null) return
  const col = ident(timeColumn)
  if (range.from !== null) {
    predicates.push(`${col} >= ${LOCAL_DAY_START}(${col}, ${binder.bind(range.from)})`)
  }
  if (range.to !== null) {
    predicates.push(`${col} < ${LOCAL_DAY_START}(${col}, ${binder.bind(range.to)})`)
  }
}

function appendFilterPredicates(
  predicates: string[],
  leaf: ResolvedLeafLeg,
  filters: readonly ResolvedFilter[],
  binder: ParamBinder,
): void {
  for (const { key, predicate } of filters) {
    const dim = leaf.dimensions.get(key)
    if (!dim) continue
    predicates.push(compileFilterPredicate(ident(dim.column), predicate, (v) => binder.bind(v)))
  }
}

function appendNarrowingPredicates(
  predicates: string[],
  leaf: ResolvedLeafLeg,
  narrowings: readonly LeafNarrowing[],
  binder: ParamBinder,
  allowPhysicalColumns: boolean,
): void {
  for (const { key, value, physicalColumn } of narrowings) {
    const column =
      allowPhysicalColumns && physicalColumn !== undefined ? physicalColumn : leaf.dimensions.get(key)?.column
    if (column === undefined) continue
    const col = ident(column)
    predicates.push(value === null ? `${col} IS NULL` : `${col} = ${binder.bind(value)}`)
  }
}

export function buildLeafPredicates(
  leaf: ResolvedLeafLeg,
  range: DayRange | null,
  filters: readonly ResolvedFilter[],
  binder: ParamBinder,
  narrowings: readonly LeafNarrowing[] = [],
  allowPhysicalColumns = true,
): string[] {
  const predicates: string[] = []
  if (leaf.metric.rows !== undefined) {
    predicates.push(wrapSqlExpr(leaf.metric.rows))
  }
  appendRangePredicates(predicates, leaf.timeColumn, range, binder)
  appendFilterPredicates(predicates, leaf, filters, binder)
  appendNarrowingPredicates(predicates, leaf, narrowings, binder, allowPhysicalColumns)
  return predicates
}

export interface BuildLeafQueryArgs {
  leaf: ResolvedLeafLeg
  predicates: readonly string[]
  grain: Grain | null
  breakdownKey: string | null
  binder: ParamBinder
  periodAlias: string
  breakdownAlias: string | null
  valueAlias: string
  includeNullSeries?: boolean
  latestCtePrefix?: string
  grainSql?: string
  breakdownExpr?: LegBreakdownExpr
  orderBy?: string
}

export interface BuiltLeafQuery {
  ctes: string[]
  body: string
}

function leafBucketExpr(
  timeColumn: string | null,
  grain: Grain | null,
  grainSql: string | undefined,
  binder: ParamBinder,
): string | undefined {
  if (grain === null || timeColumn === null) return undefined
  if (grainSql !== undefined) return grainSql
  if (grain === 'week') return `${LOCAL_WEEK_START}(${LOCAL_TIME}(${ident(timeColumn)}))`
  return `date_trunc(${binder.bind(grain)}, ${LOCAL_TIME}(${ident(timeColumn)}))`
}

function leafBreakdownExprSql(
  leaf: ResolvedLeafLeg,
  breakdownKey: string | null,
  breakdownExpr: LegBreakdownExpr | undefined,
  binder: ParamBinder,
): string | null {
  if (breakdownKey === null) return null
  const dim = leaf.dimensions.get(breakdownKey)
  if (!dim) return null
  return breakdownExpr ? breakdownExpr(dim.column, (v) => binder.bind(v)) : ident(dim.column)
}

function resolveLeafSource(
  leaf: ResolvedLeafLeg,
  predicates: readonly string[],
  bucketExpr: string | undefined,
  latestCtePrefix: string,
): { ctes: string[]; from: string; where: string; periodExpr: string | null } {
  const table = `models.${ident(leaf.metric.model)}`
  const isLatest = (leaf.metric.timeMode ?? 'period') === 'latest' && leaf.timeColumn !== null
  if (isLatest && leaf.timeColumn !== null) {
    const scoped = buildLatestScopeCtes({
      from: table,
      timeColumn: leaf.timeColumn,
      predicates,
      bucketExpr,
      ctePrefix: latestCtePrefix,
    })
    return { ctes: scoped.ctes, from: scoped.latestCte, where: '', periodExpr: scoped.bucketColumn }
  }
  const where = predicates.length > 0 ? `\nWHERE ${predicates.join(' AND ')}` : ''
  return { ctes: [], from: table, where, periodExpr: bucketExpr ?? null }
}

export function buildLeafQuery(args: BuildLeafQueryArgs): BuiltLeafQuery {
  const bucketExpr = leafBucketExpr(args.leaf.timeColumn, args.grain, args.grainSql, args.binder)
  const dimExpr = leafBreakdownExprSql(args.leaf, args.breakdownKey, args.breakdownExpr, args.binder)
  const source = resolveLeafSource(args.leaf, args.predicates, bucketExpr, args.latestCtePrefix ?? '')
  const selectParts: string[] = []
  const groupPositions: string[] = []
  if (source.periodExpr !== null) {
    selectParts.push(`${source.periodExpr} AS ${args.periodAlias}`)
    groupPositions.push('1')
  }
  if (dimExpr !== null && args.breakdownAlias !== null) {
    selectParts.push(`${dimExpr} AS ${args.breakdownAlias}`)
    groupPositions.push(String(selectParts.length))
  } else if (args.includeNullSeries && args.breakdownAlias !== null) {
    selectParts.push(`CAST(NULL AS VARCHAR) AS ${args.breakdownAlias}`)
  }
  selectParts.push(`${wrapSqlExpr(args.leaf.metric.sql)} AS ${args.valueAlias}`)
  const groupBy = groupPositions.length > 0 ? `\nGROUP BY ${groupPositions.join(', ')}` : ''
  const orderBy = args.orderBy ?? ''
  return {
    ctes: source.ctes,
    body: `SELECT ${selectParts.join(', ')}\nFROM ${source.from}${source.where}${groupBy}${orderBy}`,
  }
}

export function formatLeafSql(built: BuiltLeafQuery): string {
  return built.ctes.length > 0 ? `WITH ${built.ctes.join(',\n')}\n${built.body}` : built.body
}

export function buildLeafKpiComparisonSql(
  leaf: ResolvedLeafLeg,
  curPredicates: readonly string[],
  prevPredicates: readonly string[],
): string {
  const expr = wrapSqlExpr(leaf.metric.sql)
  const table = `models.${ident(leaf.metric.model)}`
  const isLatest = (leaf.metric.timeMode ?? 'period') === 'latest' && leaf.timeColumn !== null
  if (isLatest && leaf.timeColumn !== null) {
    const cur = buildLatestScopeCtes({ from: table, timeColumn: leaf.timeColumn, predicates: curPredicates })
    const prev = buildLatestScopeCtes({
      from: table,
      timeColumn: leaf.timeColumn,
      predicates: prevPredicates,
      ctePrefix: 'prev_',
    })
    return [
      `WITH ${[...cur.ctes, ...prev.ctes].join(',\n')}`,
      `SELECT (SELECT ${expr} FROM ${cur.latestCte}) AS value, (SELECT ${expr} FROM ${prev.latestCte}) AS previous`,
    ].join('\n')
  }
  const curWhere = curPredicates.length > 0 ? ` WHERE ${curPredicates.join(' AND ')}` : ''
  const prevWhere = prevPredicates.length > 0 ? ` WHERE ${prevPredicates.join(' AND ')}` : ''
  return `SELECT (SELECT ${expr} FROM ${table}${curWhere}) AS value, (SELECT ${expr} FROM ${table}${prevWhere}) AS previous`
}

function coalesceExpr(aliases: readonly string[], column: string): string {
  if (aliases.length === 1) return `${aliases[0]}.${column}`
  return `COALESCE(${aliases.map((a) => `${a}.${column}`).join(', ')})`
}

function joinCondition(
  prevAliases: readonly string[],
  nextAlias: string,
  keyColumns: readonly string[],
): string {
  if (keyColumns.length === 0) return 'TRUE'
  return keyColumns
    .map((column) => `${coalesceExpr(prevAliases, column)} IS NOT DISTINCT FROM ${nextAlias}.${column}`)
    .join('\n    AND ')
}

function buildJoinClauses(
  legs: readonly JoinedLegRef[],
  tableAliases: readonly string[],
  keyColumns: readonly string[],
): string[] {
  const firstLeg = legs[0]
  const firstAlias = tableAliases[0]
  if (!firstLeg || !firstAlias) {
    throw new Error('Cannot compile leg join with zero legs')
  }
  const joins: string[] = [`  FROM ${firstLeg.cteName} ${firstAlias}`]
  for (let i = 1; i < legs.length; i += 1) {
    const leg = legs[i]
    const alias = tableAliases[i]
    if (!leg || !alias) continue
    const onClause = joinCondition(tableAliases.slice(0, i), alias, keyColumns)
    joins.push(`  FULL OUTER JOIN ${leg.cteName} ${alias}\n    ON ${onClause}`)
  }
  return joins
}

export function buildFullOuterJoinBody(
  legs: readonly JoinedLegRef[],
  hasGrain: boolean,
  hasBreakdown: boolean,
): string {
  const keyColumns = [...(hasGrain ? ['__period'] : []), ...(hasBreakdown ? ['__breakdown'] : [])]
  const tableAliases = legs.map((_, index) => `l${index}`)
  const selectParts: string[] = [
    ...keyColumns.map((col) => `${coalesceExpr(tableAliases, col)} AS ${col}`),
    ...legs.map((leg, index) => `${tableAliases[index]}.value AS ${ident(leg.alias)}`),
  ]
  const joins = buildJoinClauses(legs, tableAliases, keyColumns)
  return `  SELECT ${selectParts.join(', ')}\n${joins.join('\n')}`
}

function buildDerivedMetricCtes(
  metric: DerivedMetricDef,
  hasGrain: boolean,
  hasBreakdown: boolean,
  emitValueCte: boolean,
  ctePrefix: string,
): string[] {
  const legRefs: JoinedLegRef[] = Object.entries(metric.metrics).map(([alias, legId]) => ({
    alias,
    cteName: metricCteName(legId, ctePrefix),
  }))
  const joinedName = joinCteName(metric.id, ctePrefix)
  const joinedBody = buildFullOuterJoinBody(legRefs, hasGrain, hasBreakdown)
  const ctes = [`${joinedName} AS (\n${joinedBody}\n)`]
  if (!emitValueCte) return ctes
  const cols: string[] = []
  if (hasGrain) cols.push('__period')
  if (hasBreakdown) cols.push('__breakdown')
  cols.push(`${wrapSqlExpr(metric.sql)} AS value`)
  ctes.push(
    `${metricCteName(metric.id, ctePrefix)} AS (\n  SELECT ${cols.join(', ')}\n  FROM ${joinedName}\n)`,
  )
  return ctes
}

export interface BuildDagCtesArgs {
  ordered: readonly MetricDef[]
  leavesById: ReadonlyMap<string, ResolvedLeafLeg>
  range: DayRange | null
  grain: Grain | null
  breakdownKey: string | null
  filters: readonly ResolvedFilter[]
  narrowings?: readonly LeafNarrowing[]
  binder: ParamBinder
  finalDerivedId?: string
  ctePrefix?: string
  grainSql?: string
  breakdownExpr?: LegBreakdownExpr
}

export function buildDagCtes(args: BuildDagCtesArgs): string[] {
  const ctes: string[] = []
  let latestIndex = 0
  const hasGrain = args.grain !== null
  const hasBreakdown = args.breakdownKey !== null
  const ctePrefix = args.ctePrefix ?? ''
  for (const node of args.ordered) {
    if (isDerivedMetric(node)) {
      const emitValue = node.id !== args.finalDerivedId
      ctes.push(...buildDerivedMetricCtes(node, hasGrain, hasBreakdown, emitValue, ctePrefix))
      continue
    }
    const leaf = args.leavesById.get(node.id)
    if (!leaf) continue
    const predicates = buildLeafPredicates(
      leaf,
      args.range,
      args.filters,
      args.binder,
      args.narrowings,
      false,
    )
    const isLatest = (leaf.metric.timeMode ?? 'period') === 'latest' && leaf.timeColumn !== null
    const built = buildLeafQuery({
      leaf,
      predicates,
      grain: args.grain,
      breakdownKey: args.breakdownKey,
      binder: args.binder,
      periodAlias: '__period',
      breakdownAlias: args.breakdownKey !== null ? '__breakdown' : null,
      valueAlias: 'value',
      latestCtePrefix: isLatest ? `__${ctePrefix}l${latestIndex++}_` : '',
      grainSql: args.grainSql,
      breakdownExpr: args.breakdownExpr,
    })
    ctes.push(...built.ctes, `${metricCteName(leaf.metric.id, ctePrefix)} AS (\n${built.body}\n)`)
  }
  return ctes
}
