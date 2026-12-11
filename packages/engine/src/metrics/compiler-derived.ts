import type { Grain } from '@etlo/calendar'
import { ident, wrapSqlExpr } from '../db/sql.ts'
import type { DerivedMetricDef, MetricDef } from '../shared/metrics.ts'
import type { DayRange } from '../shared/period-bounds.ts'
import type { CompiledSqlStatement, MetricCompileExtra } from './compiler.ts'
import { attachExec, buildDerivedExec } from './compiler-rollup.ts'
import {
  buildDagCtes,
  joinCteName,
  ParamBinder,
  type LeafNarrowing,
  type ResolvedFilter,
  type ResolvedLeafLeg,
} from './leg-join.ts'

export function orderByClause(hasGrain: boolean, hasBreakdown: boolean, valueDescColumn?: string): string {
  if (!hasGrain && hasBreakdown && valueDescColumn !== undefined) {
    return `\nORDER BY ${valueDescColumn} DESC NULLS LAST, 1 ASC`
  }
  const positions: string[] = []
  if (hasGrain) positions.push('1')
  if (hasBreakdown) positions.push(String(positions.length + 1))
  return positions.length > 0 ? `\nORDER BY ${positions.join(', ')}` : ''
}

export function buildSeriesSelectParts(
  grain: Grain | null,
  breakdownKey: string | null,
  extra?: MetricCompileExtra,
): string[] {
  const parts: string[] = []
  if (grain !== null) parts.push('__period AS period')
  const seriesAlias = extra?.seriesAlias ?? breakdownKey ?? undefined
  if (breakdownKey !== null && seriesAlias !== undefined) {
    parts.push(`__breakdown AS ${ident(seriesAlias)}`)
  } else if (extra?.includeNullSeries && seriesAlias !== undefined) {
    parts.push(`CAST(NULL AS VARCHAR) AS ${ident(seriesAlias)}`)
  }
  return parts
}

function buildDerivedKpiComparisonStatement(
  metric: DerivedMetricDef,
  ordered: readonly MetricDef[],
  leavesById: ReadonlyMap<string, ResolvedLeafLeg>,
  ctes: readonly string[],
  kpiPrevRange: DayRange,
  filters: readonly ResolvedFilter[],
  narrowings: readonly LeafNarrowing[] | undefined,
  binder: ParamBinder,
): CompiledSqlStatement {
  const prevCtes = buildDagCtes({
    ordered,
    leavesById,
    range: kpiPrevRange,
    grain: null,
    breakdownKey: null,
    filters,
    narrowings,
    binder,
    finalDerivedId: metric.id,
    ctePrefix: 'prev_',
  })
  const curJoin = joinCteName(metric.id)
  const prevJoin = joinCteName(metric.id, 'prev_')
  const expr = wrapSqlExpr(metric.sql)
  const sql = [
    `WITH ${[...ctes, ...prevCtes].join(',\n')}`,
    `SELECT (SELECT ${expr} FROM ${curJoin}) AS value, (SELECT ${expr} FROM ${prevJoin}) AS previous`,
  ].join('\n')
  return { sql, params: binder.params }
}

export function buildDerivedStatement(
  metric: DerivedMetricDef,
  ordered: readonly MetricDef[],
  leavesById: ReadonlyMap<string, ResolvedLeafLeg>,
  range: DayRange | null,
  grain: Grain | null,
  breakdownKey: string | null,
  filters: readonly ResolvedFilter[],
  extra?: MetricCompileExtra,
  kpiPrevRange?: DayRange | null,
): CompiledSqlStatement {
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
    finalDerivedId: metric.id,
    grainSql: extra?.grainSql,
    breakdownExpr: extra?.breakdownExpr,
  })
  const selectParts = [
    ...buildSeriesSelectParts(grain, breakdownKey, extra),
    `${wrapSqlExpr(metric.sql)} AS value`,
  ]
  const order = orderByClause(
    grain !== null,
    breakdownKey !== null,
    extra?.orderByValueDesc ? 'value' : undefined,
  )
  const exec = buildDerivedExec({
    metric,
    ordered,
    leavesById,
    range,
    grain,
    breakdownKey,
    filters,
    ...extra,
    kpiPrevRange,
    selectParts,
    order,
  })
  if (kpiPrevRange && grain === null && breakdownKey === null) {
    return attachExec(
      buildDerivedKpiComparisonStatement(
        metric,
        ordered,
        leavesById,
        ctes,
        kpiPrevRange,
        filters,
        extra?.narrowings,
        binder,
      ),
      exec,
    )
  }
  const sql = `WITH ${ctes.join(',\n')}\nSELECT ${selectParts.join(', ')}\nFROM ${joinCteName(metric.id)}${order}`
  return attachExec({ sql, params: binder.params }, exec)
}
