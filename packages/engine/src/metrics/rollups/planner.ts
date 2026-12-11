import type { Timezone } from '@etlo/calendar'
import { LOCAL_TIME } from '../../db/local-time.ts'
import type { RollupCubeKind } from '../../db/meta/index.ts'
import { hashKey } from '../../db/revisions.ts'
import { ident, qualified } from '../../db/sql.ts'
import type { Warehouse } from '../../db/warehouse.ts'
import { isDerivedMetric, type MetricDef, type SingleModelMetricDef } from '../../shared/metrics.ts'
import type { ModelFile } from '../../shared/model-checks.ts'
import { MODELS_SCHEMA } from '../../shared/warehouse-names.ts'
import { compileRollupBindings, type DecomposedMetric } from './algebra.ts'
import {
  ROLLUP_FORMAT_VERSION,
  rollupTargetKey,
  type CubeSpec,
  type ResolvedRollupLimits,
  type RollupDimensionSpec,
} from './types.ts'
import type { ModelWorkload } from './workload.ts'

const MAX_TIME_COLUMNS_PER_MODEL = 3
const NON_GROUPABLE_TYPE_RE = /^(?:BLOB|STRUCT|LIST|MAP|JSON|UNION|ARRAY)/i
const RESERVED_ROLLUP_COL_RE = /^__(?:day|r_|a_|rc_)/i

export interface TargetMetricGroup {
  readonly model: string
  readonly modelFile: ModelFile
  readonly timeColumn: string
  readonly metrics: readonly SingleModelMetricDef[]
}

function eligibleTargetOf(
  metric: MetricDef,
  modelsByName: ReadonlyMap<string, ModelFile>,
  rowCounts: ReadonlyMap<string, number>,
  limits: ResolvedRollupLimits,
): { metric: SingleModelMetricDef; modelFile: ModelFile; timeColumn: string } | null {
  if (isDerivedMetric(metric) || (metric.timeMode ?? 'period') === 'latest') return null
  const modelFile = modelsByName.get(metric.model)
  if (!modelFile || modelFile.sidecar.kind !== 'valid') return null
  if ((rowCounts.get(`${MODELS_SCHEMA}.${metric.model}`) ?? 0) < limits.minModelRows) return null
  const timeColumn = metric.timeColumn ?? modelFile.sidecar.timeColumn
  return timeColumn ? { metric, modelFile, timeColumn } : null
}

function recordTimeColumn(
  timeColsByModel: Map<string, Set<string>>,
  model: string,
  timeColumn: string,
): boolean {
  const lower = timeColumn.toLowerCase()
  const cols = timeColsByModel.get(model) ?? new Set<string>()
  if (!cols.has(lower) && cols.size >= MAX_TIME_COLUMNS_PER_MODEL) return false
  cols.add(lower)
  timeColsByModel.set(model, cols)
  return true
}

export function groupEligibleTargets(
  metrics: readonly MetricDef[],
  modelsByName: ReadonlyMap<string, ModelFile>,
  rowCounts: ReadonlyMap<string, number>,
  limits: ResolvedRollupLimits,
): TargetMetricGroup[] {
  const byTarget = new Map<
    string,
    { modelFile: ModelFile; timeColumn: string; metrics: SingleModelMetricDef[] }
  >()
  const timeColsByModel = new Map<string, Set<string>>()

  for (const candidate of metrics) {
    const match = eligibleTargetOf(candidate, modelsByName, rowCounts, limits)
    if (!match || !recordTimeColumn(timeColsByModel, match.metric.model, match.timeColumn)) continue
    const key = rollupTargetKey(match.metric.model, match.timeColumn)
    const existing = byTarget.get(key)
    if (existing) {
      existing.metrics.push(match.metric)
    } else {
      byTarget.set(key, { modelFile: match.modelFile, timeColumn: match.timeColumn, metrics: [match.metric] })
    }
  }

  return [...byTarget.values()]
    .map((entry) => ({
      model: entry.modelFile.name,
      modelFile: entry.modelFile,
      timeColumn: entry.timeColumn,
      metrics: entry.metrics.toSorted((a, b) => a.id.localeCompare(b.id)),
    }))
    .sort((a, b) => `${a.model}\0${a.timeColumn}`.localeCompare(`${b.model}\0${b.timeColumn}`))
}

function isGroupableDimColumn(
  lower: string,
  timeLower: string,
  columnTypes: ReadonlyMap<string, string>,
  seen: ReadonlySet<string>,
): boolean {
  if (lower === timeLower || RESERVED_ROLLUP_COL_RE.test(lower) || seen.has(lower)) return false
  const type = columnTypes.get(lower)
  return Boolean(type && !NON_GROUPABLE_TYPE_RE.test(type.trim()))
}

export function candidateDimensionsOf(
  modelFile: ModelFile,
  columnTypes: ReadonlyMap<string, string>,
  timeColumn: string,
): RollupDimensionSpec[] {
  if (modelFile.sidecar.kind !== 'valid' || !modelFile.sidecar.dimensions) return []
  const seen = new Set<string>()
  const out: RollupDimensionSpec[] = []
  const timeLower = timeColumn.toLowerCase()
  for (const key of Object.keys(modelFile.sidecar.dimensions).sort()) {
    const dim = modelFile.sidecar.dimensions[key]
    const column = dim?.column ?? key
    const lower = column.toLowerCase()
    if (!isGroupableDimColumn(lower, timeLower, columnTypes, seen)) continue
    seen.add(lower)
    out.push({ key, column })
  }
  return out
}

async function probeColumnCardinalities(
  warehouse: Warehouse,
  model: string,
  timeColumn: string,
  candidates: readonly RollupDimensionSpec[],
): Promise<{ totalRows: number; dayNdv: number; dimNdv: Map<string, number> }> {
  const from = qualified(MODELS_SCHEMA, model)
  const dayExpr = `cast(date_trunc('day', ${LOCAL_TIME}(${ident(timeColumn)})) as date)`
  const selects = [`count(*)::bigint as "__n"`, `approx_count_distinct(${dayExpr})::bigint as "__days"`]
  candidates.forEach((dim, i) => {
    selects.push(`approx_count_distinct(${ident(dim.column)})::bigint as "__d_${i}"`)
  })
  const res = await warehouse.select(`select ${selects.join(', ')} from ${from}`, 1)
  const row = res.rows[0] ?? {}
  const dimNdv = new Map<string, number>()
  candidates.forEach((dim, i) => {
    dimNdv.set(dim.key, Number(row[`__d_${i}`] ?? 0))
  })
  return {
    totalRows: Number(row.__n ?? 0),
    dayNdv: Number(row.__days ?? 0),
    dimNdv,
  }
}

async function estimateJointRows(
  warehouse: Warehouse,
  model: string,
  timeColumn: string,
  dims: readonly RollupDimensionSpec[],
): Promise<number> {
  const from = qualified(MODELS_SCHEMA, model)
  const dayExpr = `cast(date_trunc('day', ${LOCAL_TIME}(${ident(timeColumn)})) as date)`
  const parts = [`d := ${dayExpr}`, ...dims.map((dim, i) => `c${i} := ${ident(dim.column)}`)]
  const res = await warehouse.select(
    `select approx_count_distinct(struct_pack(${parts.join(', ')}))::bigint as n from ${from}`,
    1,
  )
  return Number(res.rows[0]?.n ?? 0)
}

interface PackContext {
  readonly warehouse: Warehouse
  readonly model: string
  readonly timeColumn: string
  readonly dimNdv: ReadonlyMap<string, number>
  readonly dayNdv: number
  readonly maxRows: number
  readonly maxDimensions: number
}

function compareByWeightAndNdv(
  a: RollupDimensionSpec,
  b: RollupDimensionSpec,
  weights: ReadonlyMap<string, number>,
  dimNdv: ReadonlyMap<string, number>,
): number {
  const dw = (weights.get(b.key) ?? 0) - (weights.get(a.key) ?? 0)
  if (dw !== 0) return dw
  return (dimNdv.get(a.key) ?? 0) - (dimNdv.get(b.key) ?? 0) || a.key.localeCompare(b.key)
}

async function packCubeDimensions(
  ctx: PackContext,
  eligible: readonly RollupDimensionSpec[],
): Promise<RollupDimensionSpec[]> {
  const chosen: RollupDimensionSpec[] = []
  let product = Math.max(1, ctx.dayNdv)
  for (const dim of eligible.slice(0, ctx.maxDimensions)) {
    const ndv = Math.max(1, ctx.dimNdv.get(dim.key) ?? 1)
    if (chosen.length > 0 && product * ndv > ctx.maxRows * 4) break
    chosen.push(dim)
    product *= ndv
  }
  while (chosen.length > 0) {
    const joint = await estimateJointRows(ctx.warehouse, ctx.model, ctx.timeColumn, chosen)
    if (joint <= ctx.maxRows) break
    chosen.pop()
  }
  return chosen
}

async function extendCubeWithBreakdowns(
  ctx: PackContext,
  base: readonly RollupDimensionSpec[],
  breakdowns: readonly RollupDimensionSpec[],
): Promise<RollupDimensionSpec[]> {
  const chosen = [...base]
  for (const dim of breakdowns) {
    if (chosen.length >= ctx.maxDimensions) break
    const trial = [...chosen, dim]
    const joint = await estimateJointRows(ctx.warehouse, ctx.model, ctx.timeColumn, trial)
    if (joint <= ctx.maxRows) chosen.push(dim)
  }
  return chosen
}

async function packFilterPlusBreakdowns(
  ctx: PackContext,
  filters: readonly RollupDimensionSpec[],
  breakdowns: readonly RollupDimensionSpec[],
): Promise<{ dims: RollupDimensionSpec[]; coveredKeys: Set<string> }> {
  const first = breakdowns[0]
  if (!first) return { dims: [], coveredKeys: new Set() }
  let prefix = filters.slice(0, Math.max(0, ctx.maxDimensions - 1))
  while (prefix.length > 0) {
    const joint = await estimateJointRows(ctx.warehouse, ctx.model, ctx.timeColumn, [...prefix, first])
    if (joint <= ctx.maxRows) break
    prefix = prefix.slice(0, -1)
  }
  const dims = await extendCubeWithBreakdowns(ctx, prefix, breakdowns)
  const coveredKeys = new Set(dims.map((d) => d.key))
  return { dims, coveredKeys }
}

async function planWorkloadCubeSets(
  ctx: PackContext,
  eligible: readonly RollupDimensionSpec[],
  workload: ModelWorkload,
): Promise<{
  primary: RollupDimensionSpec[]
  secondary: RollupDimensionSpec[]
  tertiary: RollupDimensionSpec[]
}> {
  const activeFilters = eligible
    .filter((d) => workload.filterWeights.has(d.key))
    .sort((a, b) => compareByWeightAndNdv(a, b, workload.filterWeights, ctx.dimNdv))
  const filterSet = new Set(activeFilters.map((d) => d.key))
  const activeBreakdowns = eligible
    .filter((d) => !filterSet.has(d.key) && workload.breakdownWeights.has(d.key))
    .sort((a, b) => compareByWeightAndNdv(a, b, workload.breakdownWeights, ctx.dimNdv))
  const breakdownSet = new Set(activeBreakdowns.map((d) => d.key))
  const unused = eligible.filter((d) => !filterSet.has(d.key) && !breakdownSet.has(d.key))

  const fittedFilters = await packCubeDimensions(ctx, activeFilters)
  const primary = await extendCubeWithBreakdowns(ctx, fittedFilters, activeBreakdowns)
  const primarySet = new Set(primary.map((d) => d.key))
  let remainingBreakdowns = activeBreakdowns.filter((d) => !primarySet.has(d.key))

  let secondary: RollupDimensionSpec[] = []
  let tertiary: RollupDimensionSpec[] = []
  if (remainingBreakdowns.length > 0) {
    const s = await packFilterPlusBreakdowns(ctx, fittedFilters, remainingBreakdowns)
    secondary = s.dims
    remainingBreakdowns = remainingBreakdowns.filter((d) => !s.coveredKeys.has(d.key))
  }
  if (remainingBreakdowns.length > 0) {
    const t = await packFilterPlusBreakdowns(ctx, fittedFilters, remainingBreakdowns)
    tertiary = t.dims
  } else if (secondary.length === 0 && unused.length > 0) {
    secondary = await packCubeDimensions(ctx, unused)
  }
  return { primary, secondary, tertiary }
}

async function selectCubeDimensions(
  warehouse: Warehouse,
  model: string,
  timeColumn: string,
  candidates: readonly RollupDimensionSpec[],
  maxRows: number,
  limits: ResolvedRollupLimits,
  workload: ModelWorkload | undefined,
): Promise<{
  primary: RollupDimensionSpec[]
  secondary: RollupDimensionSpec[]
  tertiary: RollupDimensionSpec[]
  dayNdv: number
}> {
  if (candidates.length === 0) {
    const { dayNdv } = await probeColumnCardinalities(warehouse, model, timeColumn, [])
    return { primary: [], secondary: [], tertiary: [], dayNdv }
  }
  const { dayNdv, dimNdv } = await probeColumnCardinalities(warehouse, model, timeColumn, candidates)
  const eligible = candidates
    .filter((dim) => {
      const ndv = dimNdv.get(dim.key) ?? 0
      return ndv >= 1 && ndv <= limits.maxDimensionCardinality
    })
    .sort((a, b) => (dimNdv.get(a.key) ?? 0) - (dimNdv.get(b.key) ?? 0) || a.key.localeCompare(b.key))

  const ctx: PackContext = {
    warehouse,
    model,
    timeColumn,
    dimNdv,
    dayNdv,
    maxRows,
    maxDimensions: limits.maxDimensions,
  }
  if (
    workload &&
    eligible.some((d) => workload.filterWeights.has(d.key) || workload.breakdownWeights.has(d.key))
  ) {
    const planned = await planWorkloadCubeSets(ctx, eligible, workload)
    return { ...planned, dayNdv }
  }
  const primary = await packCubeDimensions(ctx, eligible)
  const used = new Set(primary.map((d) => d.key))
  const remaining = eligible.filter((d) => !used.has(d.key))
  const secondary = remaining.length > 0 ? await packCubeDimensions(ctx, remaining) : []
  return { primary, secondary, tertiary: [], dayNdv }
}

function slugOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28)
}

function cubeKindTag(kind: RollupCubeKind): string {
  if (kind === 'time-only') return 't'
  if (kind === 'secondary') return 's'
  if (kind === 'tertiary') return 'u'
  return 'p'
}

export function buildCubeSpec(args: {
  model: string
  timeColumn: string
  cubeKind: RollupCubeKind
  timezone: Timezone
  dimensions: readonly RollupDimensionSpec[]
  decomposed: readonly DecomposedMetric[]
  candidateDims?: readonly RollupDimensionSpec[]
  workloadSignature?: string
}): CubeSpec {
  const { stateCols, rowCountCols, bindings, readColumns } = compileRollupBindings(args.decomposed)
  const allReadCols = new Set<string>([args.timeColumn.toLowerCase(), ...readColumns])
  for (const dim of args.dimensions) allReadCols.add(dim.column.toLowerCase())

  const specHash = hashKey([
    ROLLUP_FORMAT_VERSION,
    args.model,
    args.timeColumn.toLowerCase(),
    args.cubeKind,
    args.timezone,
    args.dimensions.map((d) => [d.key, d.column]),
    args.cubeKind !== 'time-only'
      ? (args.candidateDims ?? args.dimensions).map((d) => [d.key, d.column])
      : [],
    args.cubeKind !== 'time-only' ? (args.workloadSignature ?? '') : '',
    args.decomposed.map((m) => [m.metricId, m.metricHash]),
  ])
  const shortHash = specHash.slice(0, 12)
  const key = `${rollupTargetKey(args.model, args.timeColumn)}\0${args.cubeKind}`
  const tableName = `r_${slugOf(args.model)}_${cubeKindTag(args.cubeKind)}_${shortHash}`

  return {
    key,
    model: args.model,
    timeColumn: args.timeColumn,
    cubeKind: args.cubeKind,
    specHash,
    tableName,
    dimensions: args.dimensions,
    candidateDims: args.candidateDims,
    workloadSignature: args.workloadSignature,
    rowCountCols,
    stateCols,
    metrics: bindings,
    readColumns: [...allReadCols].sort(),
  }
}

export async function planTargetCubes(args: {
  warehouse: Warehouse
  group: TargetMetricGroup
  decomposed: readonly DecomposedMetric[]
  timezone: Timezone
  baseRows: number
  columnTypes: ReadonlyMap<string, string>
  limits: ResolvedRollupLimits
  workload?: ModelWorkload
}): Promise<CubeSpec[]> {
  if (args.decomposed.length === 0) return []

  const maxRows = Math.max(
    1,
    Math.min(args.limits.maxRollupRows, Math.floor(args.baseRows * args.limits.maxRollupRatio)),
  )
  const candidates = candidateDimensionsOf(args.group.modelFile, args.columnTypes, args.group.timeColumn)
  const { primary, secondary, tertiary } = await selectCubeDimensions(
    args.warehouse,
    args.group.model,
    args.group.timeColumn,
    candidates,
    maxRows,
    args.limits,
    args.workload,
  )

  const workloadSignature = args.workload?.signature ?? ''
  const specs: CubeSpec[] = []
  const dimSets: readonly [RollupCubeKind, readonly RollupDimensionSpec[]][] = [
    ['primary', primary],
    ['secondary', secondary],
    ['tertiary', tertiary],
  ]
  for (const [cubeKind, dimensions] of dimSets) {
    if (dimensions.length === 0) continue
    specs.push(
      buildCubeSpec({
        model: args.group.model,
        timeColumn: args.group.timeColumn,
        cubeKind,
        timezone: args.timezone,
        dimensions,
        candidateDims: candidates,
        workloadSignature,
        decomposed: args.decomposed,
      }),
    )
  }
  specs.push(
    buildCubeSpec({
      model: args.group.model,
      timeColumn: args.group.timeColumn,
      cubeKind: 'time-only',
      timezone: args.timezone,
      dimensions: [],
      decomposed: args.decomposed,
    }),
  )
  return specs
}
