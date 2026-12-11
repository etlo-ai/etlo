import type { Grain } from '@etlo/calendar'
import { ident, wrapSqlExpr } from '../db/sql.ts'
import { isDerivedMetric, type DerivedMetricDef, type MetricDef } from '../shared/metrics.ts'
import type { DayRange } from '../shared/period-bounds.ts'
import {
  buildFullOuterJoinBody,
  buildLeafPredicates,
  buildLeafQuery,
  joinCteName,
  metricCteName,
  ParamBinder,
  type BuildDagCtesArgs,
  type BuiltLeafQuery,
  type JoinedLegRef,
  type LeafNarrowing,
  type LegBreakdownExpr,
  type ResolvedFilter,
  type ResolvedLeafLeg,
} from './leg-join.ts'
import {
  planLeafRollup,
  type LeafRollupPlan,
  type RollupSnapshot,
  type SqlStatement,
} from './rollups/index.ts'

export interface DirectLeafExecArgs {
  readonly leaf: ResolvedLeafLeg
  readonly range: DayRange | null
  readonly grain: Grain | null
  readonly breakdownKey: string | null
  readonly filters: readonly ResolvedFilter[]
  readonly valueAlias: string
  readonly kpiPrevRange: DayRange | null
  readonly allowPhysicalColumns: boolean
  readonly narrowings?: readonly LeafNarrowing[]
  readonly includeNullSeries?: boolean
  readonly breakdownAlias: string | null
  readonly grainSql?: string
  readonly breakdownExpr?: LegBreakdownExpr
  readonly orderBy?: string
}

function buildLeafFromRollupPlan(
  plan: LeafRollupPlan,
  options: {
    periodAlias: string
    breakdownAlias: string | null
    valueAlias: string
    includeNullSeries?: boolean
    orderBy?: string
  },
): BuiltLeafQuery {
  const selectParts: string[] = []
  const groupPositions: string[] = []
  if (plan.periodExpr !== null) {
    selectParts.push(`${plan.periodExpr} AS ${options.periodAlias}`)
    groupPositions.push('1')
  }
  if (plan.breakdownExpr !== null && options.breakdownAlias !== null) {
    selectParts.push(`${plan.breakdownExpr} AS ${options.breakdownAlias}`)
    groupPositions.push(String(selectParts.length))
  } else if (options.includeNullSeries && options.breakdownAlias !== null) {
    selectParts.push(`CAST(NULL AS VARCHAR) AS ${options.breakdownAlias}`)
  }
  selectParts.push(`${plan.valueExpr} AS ${options.valueAlias}`)
  const where = plan.predicates.length > 0 ? `\nWHERE ${plan.predicates.join(' AND ')}` : ''
  const groupBy = groupPositions.length > 0 ? `\nGROUP BY ${groupPositions.join(', ')}` : ''
  return {
    ctes: [],
    body: `SELECT ${selectParts.join(', ')}\nFROM ${plan.from}${where}${groupBy}${options.orderBy ?? ''}`,
  }
}

function buildDirectKpiExec(
  args: DirectLeafExecArgs,
  curPlan: LeafRollupPlan,
  rollups: RollupSnapshot,
  binder: ParamBinder,
): SqlStatement | undefined {
  const prevPlan = planLeafRollup(rollups, {
    leaf: args.leaf,
    range: args.kpiPrevRange,
    grain: null,
    breakdownKey: null,
    filters: args.filters,
    narrowings: args.narrowings ?? [],
    allowPhysicalColumns: args.allowPhysicalColumns,
    binder,
  })
  if (!prevPlan) return undefined
  const curWhere = curPlan.predicates.length > 0 ? ` WHERE ${curPlan.predicates.join(' AND ')}` : ''
  const prevWhere = prevPlan.predicates.length > 0 ? ` WHERE ${prevPlan.predicates.join(' AND ')}` : ''
  return {
    sql: `SELECT (SELECT ${curPlan.valueExpr} FROM ${curPlan.from}${curWhere}) AS value, (SELECT ${prevPlan.valueExpr} FROM ${prevPlan.from}${prevWhere}) AS previous`,
    params: binder.params,
  }
}

export function buildDirectLeafExec(
  args: DirectLeafExecArgs,
  rollups: RollupSnapshot | undefined,
): SqlStatement | undefined {
  if (!rollups || rollups.cubeCount === 0) return undefined
  const binder = new ParamBinder()
  const curPlan = planLeafRollup(rollups, {
    leaf: args.leaf,
    range: args.range,
    grain: args.grain,
    breakdownKey: args.breakdownKey,
    filters: args.filters,
    narrowings: args.narrowings ?? [],
    allowPhysicalColumns: args.allowPhysicalColumns,
    grainSql: args.grainSql,
    breakdownExpr: args.breakdownExpr,
    binder,
  })
  if (!curPlan) return undefined
  if (args.kpiPrevRange && args.grain === null && args.breakdownKey === null) {
    return buildDirectKpiExec(args, curPlan, rollups, binder)
  }
  const built = buildLeafFromRollupPlan(curPlan, {
    periodAlias: 'period',
    breakdownAlias: args.breakdownAlias,
    valueAlias: args.valueAlias,
    includeNullSeries: args.includeNullSeries,
    orderBy: args.orderBy,
  })
  return { sql: built.body, params: binder.params }
}

function buildDerivedCtesForExec(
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

function compileDagLeaf(
  args: BuildDagCtesArgs,
  leaf: ResolvedLeafLeg,
  rollups: RollupSnapshot | undefined,
  ctePrefix: string,
  nextLatestIndex: () => number,
): { ctes: string[]; accelerated: boolean } {
  const hasBreakdown = args.breakdownKey !== null
  const plan = planLeafRollup(rollups, {
    leaf,
    range: args.range,
    grain: args.grain,
    breakdownKey: args.breakdownKey,
    filters: args.filters,
    narrowings: args.narrowings ?? [],
    allowPhysicalColumns: false,
    grainSql: args.grainSql,
    breakdownExpr: args.breakdownExpr,
    binder: args.binder,
  })
  if (plan) {
    const built = buildLeafFromRollupPlan(plan, {
      periodAlias: '__period',
      breakdownAlias: hasBreakdown ? '__breakdown' : null,
      valueAlias: 'value',
    })
    return { ctes: [`${metricCteName(leaf.metric.id, ctePrefix)} AS (\n${built.body}\n)`], accelerated: true }
  }
  const predicates = buildLeafPredicates(leaf, args.range, args.filters, args.binder, args.narrowings, false)
  const isLatest = (leaf.metric.timeMode ?? 'period') === 'latest' && leaf.timeColumn !== null
  const built = buildLeafQuery({
    leaf,
    predicates,
    grain: args.grain,
    breakdownKey: args.breakdownKey,
    binder: args.binder,
    periodAlias: '__period',
    breakdownAlias: hasBreakdown ? '__breakdown' : null,
    valueAlias: 'value',
    latestCtePrefix: isLatest ? `__${ctePrefix}l${nextLatestIndex()}_` : '',
    grainSql: args.grainSql,
    breakdownExpr: args.breakdownExpr,
  })
  return {
    ctes: [...built.ctes, `${metricCteName(leaf.metric.id, ctePrefix)} AS (\n${built.body}\n)`],
    accelerated: false,
  }
}

function buildDagCtesAccelerated(
  args: BuildDagCtesArgs,
  rollups: RollupSnapshot | undefined,
): { ctes: string[]; accelerated: boolean } {
  const ctes: string[] = []
  let accelerated = false
  let latestIndex = 0
  const hasGrain = args.grain !== null
  const hasBreakdown = args.breakdownKey !== null
  const ctePrefix = args.ctePrefix ?? ''

  for (const node of args.ordered) {
    if (isDerivedMetric(node)) {
      ctes.push(
        ...buildDerivedCtesForExec(node, hasGrain, hasBreakdown, node.id !== args.finalDerivedId, ctePrefix),
      )
      continue
    }
    const leaf = args.leavesById.get(node.id)
    if (!leaf) continue
    const compiled = compileDagLeaf(args, leaf, rollups, ctePrefix, () => latestIndex++)
    if (compiled.accelerated) accelerated = true
    ctes.push(...compiled.ctes)
  }
  return { ctes, accelerated }
}

export function buildDerivedExec(args: {
  metric: DerivedMetricDef
  ordered: readonly MetricDef[]
  leavesById: ReadonlyMap<string, ResolvedLeafLeg>
  range: DayRange | null
  grain: Grain | null
  breakdownKey: string | null
  filters: readonly ResolvedFilter[]
  narrowings?: readonly LeafNarrowing[]
  grainSql?: string
  breakdownExpr?: LegBreakdownExpr
  kpiPrevRange?: DayRange | null
  selectParts: readonly string[]
  order: string
  rollups?: RollupSnapshot
}): SqlStatement | undefined {
  if (!args.rollups || args.rollups.cubeCount === 0) return undefined
  const binder = new ParamBinder()
  const cur = buildDagCtesAccelerated(
    {
      ordered: args.ordered,
      leavesById: args.leavesById,
      range: args.range,
      grain: args.grain,
      breakdownKey: args.breakdownKey,
      filters: args.filters,
      narrowings: args.narrowings,
      binder,
      finalDerivedId: args.metric.id,
      grainSql: args.grainSql,
      breakdownExpr: args.breakdownExpr,
    },
    args.rollups,
  )
  if (args.kpiPrevRange && args.grain === null && args.breakdownKey === null) {
    const prev = buildDagCtesAccelerated(
      {
        ordered: args.ordered,
        leavesById: args.leavesById,
        range: args.kpiPrevRange,
        grain: null,
        breakdownKey: null,
        filters: args.filters,
        narrowings: args.narrowings,
        binder,
        finalDerivedId: args.metric.id,
        ctePrefix: 'prev_',
      },
      args.rollups,
    )
    if (!cur.accelerated && !prev.accelerated) return undefined
    const expr = wrapSqlExpr(args.metric.sql)
    return {
      sql: [
        `WITH ${[...cur.ctes, ...prev.ctes].join(',\n')}`,
        `SELECT (SELECT ${expr} FROM ${joinCteName(args.metric.id)}) AS value, (SELECT ${expr} FROM ${joinCteName(args.metric.id, 'prev_')}) AS previous`,
      ].join('\n'),
      params: binder.params,
    }
  }
  if (!cur.accelerated) return undefined
  return {
    sql: `WITH ${cur.ctes.join(',\n')}\nSELECT ${args.selectParts.join(', ')}\nFROM ${joinCteName(args.metric.id)}${args.order}`,
    params: binder.params,
  }
}

export function buildMultiMetricExec(args: {
  legs: readonly { alias: string; metricId: string }[]
  ordered: readonly MetricDef[]
  leavesById: ReadonlyMap<string, ResolvedLeafLeg>
  range: DayRange | null
  grain: Grain | null
  breakdownKey: string | null
  filters: readonly ResolvedFilter[]
  narrowings?: readonly LeafNarrowing[]
  grainSql?: string
  breakdownExpr?: LegBreakdownExpr
  selectParts: readonly string[]
  order: string
  rollups?: RollupSnapshot
}): SqlStatement | undefined {
  if (!args.rollups || args.rollups.cubeCount === 0) return undefined
  const binder = new ParamBinder()
  const built = buildDagCtesAccelerated(
    {
      ordered: args.ordered,
      leavesById: args.leavesById,
      range: args.range,
      grain: args.grain,
      breakdownKey: args.breakdownKey,
      filters: args.filters,
      narrowings: args.narrowings,
      binder,
      grainSql: args.grainSql,
      breakdownExpr: args.breakdownExpr,
    },
    args.rollups,
  )
  if (!built.accelerated) return undefined
  const legRefs: JoinedLegRef[] = args.legs.map((leg) => ({
    alias: leg.alias,
    cteName: metricCteName(leg.metricId),
  }))
  const joinedBody = buildFullOuterJoinBody(legRefs, args.grain !== null, args.breakdownKey !== null)
  built.ctes.push(`__multi_join AS (\n${joinedBody}\n)`)
  const selectSql = [...args.selectParts, ...args.legs.map((leg) => ident(leg.alias))].join(', ')
  return {
    sql: `WITH ${built.ctes.join(',\n')}\nSELECT ${selectSql}\nFROM __multi_join${args.order}`,
    params: binder.params,
  }
}

export function attachExec<T extends { sql: string; params: Record<string, string | number | boolean> }>(
  statement: T,
  exec: SqlStatement | undefined,
): T & { exec?: SqlStatement } {
  return exec ? { ...statement, exec } : statement
}
