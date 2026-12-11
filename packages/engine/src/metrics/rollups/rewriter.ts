import { errorMessage } from '@etlo/connector-sdk'
import { LOCAL_WEEK_START } from '../../db/local-time.ts'
import { ident, qualified } from '../../db/sql.ts'
import type { Warehouse } from '../../db/warehouse.ts'
import { compileFilterPredicate } from '../../shared/filter-predicates.ts'
import type { QueryResult } from '../../shared/types.ts'
import { ROLLUP_SCHEMA } from '../../shared/warehouse-names.ts'
import { metricDefinitionHash } from './algebra.ts'
import {
  rollupTargetKey,
  unwrapRollupSnapshot,
  type CompiledWithExec,
  type LeafRollupPlan,
  type LeafRollupRequest,
  type MaterializedCube,
  type RollupSnapshot,
} from './types.ts'

const CONSTANT_GRAIN_SQL = /^(?:TIMESTAMP|DATE)\s+'[^']+'$/i
const ROLLUP_FALLBACK_ERROR = /_rollup|does not exist|Catalog Error/i

function resolveNarrowingColumn(
  cube: MaterializedCube,
  narrowing: LeafRollupRequest['narrowings'][number],
  allowPhysicalColumns: boolean,
): string | null {
  if (allowPhysicalColumns && narrowing.physicalColumn !== undefined) {
    const target = narrowing.physicalColumn.toLowerCase()
    for (const col of cube.dimensions.values()) {
      if (col.toLowerCase() === target) return col
    }
    return null
  }
  return cube.dimensions.get(narrowing.key) ?? null
}

function cubeCoversRequest(
  cube: MaterializedCube,
  request: LeafRollupRequest,
  expectedHash: string,
): boolean {
  const binding = cube.metrics.get(request.leaf.metric.id)
  if (!binding || binding.metricHash !== expectedHash) return false
  if (request.breakdownKey !== null && !cube.dimensions.has(request.breakdownKey)) return false
  for (const filter of request.filters) {
    if (!cube.dimensions.has(filter.key)) return false
  }
  for (const narrowing of request.narrowings) {
    if (resolveNarrowingColumn(cube, narrowing, request.allowPhysicalColumns) === null) return false
  }
  return true
}

function pickSmallestCoveringCube(
  cubes: readonly MaterializedCube[],
  request: LeafRollupRequest,
  expectedHash: string,
): MaterializedCube | null {
  let best: MaterializedCube | null = null
  for (const cube of cubes) {
    if (!cubeCoversRequest(cube, request, expectedHash)) continue
    if (best === null || cube.rowCount < best.rowCount) best = cube
  }
  return best
}

function rewritePeriodExpr(request: LeafRollupRequest): string | null {
  if (request.grain === null) return null
  if (request.grainSql !== undefined) return request.grainSql
  if (request.grain === 'day') return 'cast(__day as timestamp)'
  if (request.grain === 'week') return `${LOCAL_WEEK_START}(cast(__day as timestamp))`
  return `date_trunc(${request.binder.bind(request.grain)}, cast(__day as timestamp))`
}

function rewriteBreakdownExpr(cube: MaterializedCube, request: LeafRollupRequest): string | null {
  if (request.breakdownKey === null) return null
  const col = cube.dimensions.get(request.breakdownKey)
  if (!col) return null
  return request.breakdownExpr ? request.breakdownExpr(col, (v) => request.binder.bind(v)) : ident(col)
}

function appendRangePredicates(predicates: string[], request: LeafRollupRequest): void {
  if (request.range === null) return
  if (request.range.from !== null) {
    predicates.push(`__day >= cast(${request.binder.bind(request.range.from)} as date)`)
  }
  if (request.range.to !== null) {
    predicates.push(`__day < cast(${request.binder.bind(request.range.to)} as date)`)
  }
}

function appendDimPredicates(predicates: string[], cube: MaterializedCube, request: LeafRollupRequest): void {
  for (const filter of request.filters) {
    const col = cube.dimensions.get(filter.key)
    if (!col) continue
    predicates.push(compileFilterPredicate(ident(col), filter.predicate, (v) => request.binder.bind(v)))
  }
  for (const narrowing of request.narrowings) {
    const col = resolveNarrowingColumn(cube, narrowing, request.allowPhysicalColumns)
    if (!col) continue
    const colId = ident(col)
    predicates.push(
      narrowing.value === null ? `${colId} IS NULL` : `${colId} = ${request.binder.bind(narrowing.value)}`,
    )
  }
}

function buildRollupPredicates(
  cube: MaterializedCube,
  request: LeafRollupRequest,
  rowCountCol: string | null,
  grouped: boolean,
): string[] {
  const predicates: string[] = []
  if (grouped && rowCountCol !== null) predicates.push(`${rowCountCol} > 0`)
  appendRangePredicates(predicates, request)
  appendDimPredicates(predicates, cube, request)
  return predicates
}

function isRequestEligible(request: LeafRollupRequest): boolean {
  if ((request.leaf.metric.timeMode ?? 'period') === 'latest') return false
  if (request.leaf.timeColumn === null) return false
  return request.grainSql === undefined || CONSTANT_GRAIN_SQL.test(request.grainSql.trim())
}

export function planLeafRollup(
  snapshot: RollupSnapshot | undefined,
  request: LeafRollupRequest,
): LeafRollupPlan | null {
  const internal = unwrapRollupSnapshot(snapshot)
  const timeColumn = request.leaf.timeColumn
  if (!internal || !isRequestEligible(request) || timeColumn === null) return null

  const cubes = internal.cubesByTarget.get(rollupTargetKey(request.leaf.metric.model, timeColumn))
  if (!cubes || cubes.length === 0) return null

  const cube = pickSmallestCoveringCube(cubes, request, metricDefinitionHash(request.leaf.metric))
  const binding = cube?.metrics.get(request.leaf.metric.id)
  if (!cube || !binding) return null

  const periodExpr = rewritePeriodExpr(request)
  const breakdownExpr = rewriteBreakdownExpr(cube, request)
  const predicates = buildRollupPredicates(
    cube,
    request,
    binding.rowCountCol,
    periodExpr !== null || breakdownExpr !== null,
  )

  return {
    from: qualified(ROLLUP_SCHEMA, cube.tableName),
    predicates,
    periodExpr,
    breakdownExpr,
    valueExpr: binding.reaggregateSql,
    cubeKey: cube.key,
  }
}

export async function selectCompiled(
  db: Warehouse,
  statement: CompiledWithExec,
  maxRows: number,
  signal?: AbortSignal,
): Promise<QueryResult & { truncated: boolean }> {
  if (!statement.exec) {
    return db.select(statement.sql, maxRows, statement.params, signal)
  }
  try {
    return await db.select(statement.exec.sql, maxRows, statement.exec.params, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    if (!ROLLUP_FALLBACK_ERROR.test(errorMessage(error))) throw error
    return db.select(statement.sql, maxRows, statement.params, signal)
  }
}
