import type { Grain, Timezone } from '@etlo/calendar'
import type { RollupCubeKind } from '../../db/meta/index.ts'
import type { DayRange } from '../../shared/period-bounds.ts'
import type { QueryParams } from '../../shared/query-params.ts'
import type {
  LeafNarrowing,
  LegBreakdownExpr,
  ParamBinder,
  ResolvedFilter,
  ResolvedLeafLeg,
} from '../leg-join.ts'

export const ROLLUP_FORMAT_VERSION = 1
const DEFAULT_MIN_MODEL_ROWS = 100_000
const DEFAULT_MAX_ROLLUP_ROWS = 250_000
const DEFAULT_MAX_ROLLUP_RATIO = 0.25
const DEFAULT_MAX_DIMENSIONS = 6
const DEFAULT_MAX_DIMENSION_CARDINALITY = 200

export interface MetricRollupsLimits {
  readonly minModelRows?: number
  readonly maxRollupRows?: number
  readonly maxRollupRatio?: number
  readonly maxDimensions?: number
  readonly maxDimensionCardinality?: number
}

export interface ResolvedRollupLimits {
  readonly minModelRows: number
  readonly maxRollupRows: number
  readonly maxRollupRatio: number
  readonly maxDimensions: number
  readonly maxDimensionCardinality: number
}

const DEFAULT_LIMITS: ResolvedRollupLimits = {
  minModelRows: DEFAULT_MIN_MODEL_ROWS,
  maxRollupRows: DEFAULT_MAX_ROLLUP_ROWS,
  maxRollupRatio: DEFAULT_MAX_ROLLUP_RATIO,
  maxDimensions: DEFAULT_MAX_DIMENSIONS,
  maxDimensionCardinality: DEFAULT_MAX_DIMENSION_CARDINALITY,
}

export function resolveRollupLimits(limits?: MetricRollupsLimits): ResolvedRollupLimits {
  return { ...DEFAULT_LIMITS, ...limits }
}

export interface SqlStatement {
  readonly sql: string
  readonly params: QueryParams
}

export interface CompiledWithExec extends SqlStatement {
  readonly exec?: SqlStatement
}

export type RollupAggKind = 'sum' | 'count_star' | 'count' | 'min' | 'max'

export interface RollupStateCol {
  readonly col: string
  readonly kind: RollupAggKind
  readonly argSql: string | null
  readonly filterSql: string | null
  readonly buildSql: string
}

export interface RollupRowCountCol {
  readonly col: string
  readonly predicateSql: string
  readonly buildSql: string
}

export interface RollupMetricBinding {
  readonly metricId: string
  readonly metricHash: string
  readonly rowCountCol: string | null
  readonly reaggregateSql: string
}

export interface RollupDimensionSpec {
  readonly key: string
  readonly column: string
}

export interface MaterializedCube {
  readonly key: string
  readonly model: string
  readonly timeColumn: string
  readonly cubeKind: RollupCubeKind
  readonly tableName: string
  readonly modelRevision: number
  readonly modelFingerprint: string
  readonly timezone: Timezone
  readonly specHash: string
  readonly rowCount: number
  readonly dimensions: ReadonlyMap<string, string>
  readonly metrics: ReadonlyMap<string, RollupMetricBinding>
}

export interface CubeSpec {
  readonly key: string
  readonly model: string
  readonly timeColumn: string
  readonly cubeKind: RollupCubeKind
  readonly specHash: string
  readonly tableName: string
  readonly dimensions: readonly RollupDimensionSpec[]
  readonly candidateDims?: readonly RollupDimensionSpec[]
  readonly workloadSignature?: string
  readonly rowCountCols: readonly RollupRowCountCol[]
  readonly stateCols: readonly RollupStateCol[]
  readonly metrics: readonly RollupMetricBinding[]
  readonly readColumns: readonly string[]
}

declare const ROLLUP_SNAPSHOT_BRAND: unique symbol

export interface RollupSnapshot {
  readonly [ROLLUP_SNAPSHOT_BRAND]: true
  readonly timezone: Timezone
  readonly cubeCount: number
}

export interface InternalRollupSnapshot extends RollupSnapshot {
  readonly cubesByTarget: ReadonlyMap<string, readonly MaterializedCube[]>
}

export function rollupTargetKey(model: string, timeColumn: string): string {
  return `${model}\0${timeColumn.toLowerCase()}`
}

export function makeRollupSnapshot(
  timezone: Timezone,
  cubesByTarget: ReadonlyMap<string, readonly MaterializedCube[]>,
): RollupSnapshot {
  let cubeCount = 0
  for (const list of cubesByTarget.values()) cubeCount += list.length
  return {
    timezone,
    cubeCount,
    cubesByTarget,
  } as InternalRollupSnapshot
}

export function unwrapRollupSnapshot(
  snapshot: RollupSnapshot | undefined,
): InternalRollupSnapshot | undefined {
  if (!snapshot || snapshot.cubeCount === 0) return undefined
  return snapshot as InternalRollupSnapshot
}

export interface LeafRollupRequest {
  readonly leaf: ResolvedLeafLeg
  readonly range: DayRange | null
  readonly grain: Grain | null
  readonly breakdownKey: string | null
  readonly filters: readonly ResolvedFilter[]
  readonly narrowings: readonly LeafNarrowing[]
  readonly allowPhysicalColumns: boolean
  readonly grainSql?: string
  readonly breakdownExpr?: LegBreakdownExpr
  readonly binder: ParamBinder
}

export interface LeafRollupPlan {
  readonly from: string
  readonly predicates: readonly string[]
  readonly periodExpr: string | null
  readonly breakdownExpr: string | null
  readonly valueExpr: string
  readonly cubeKey: string
}

export interface RollupRefreshSummary {
  readonly built: number
  readonly patched: number
  readonly fastForwarded: number
  readonly reused: number
  readonly dropped: number
  readonly skipped: number
}
