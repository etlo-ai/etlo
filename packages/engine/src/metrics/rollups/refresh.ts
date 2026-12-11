import { addDays, parseDay, UTC, type Timezone } from '@etlo/calendar'
import { LOCAL_DAY_START, LOCAL_TIME } from '../../db/local-time.ts'
import type { MetaDatabase, RollupRecord } from '../../db/meta/index.ts'
import { ident, literal, qualified } from '../../db/sql.ts'
import { MAX_TRACKED_PARTITIONS, type TableDelta } from '../../db/table-delta.ts'
import type { Warehouse } from '../../db/warehouse.ts'
import { MODELS_SCHEMA } from '../../shared/warehouse-names.ts'
import { buildCubeSpec } from './planner.ts'
import type { DecomposedMetric } from './algebra.ts'
import type { CubeSpec, ResolvedRollupLimits } from './types.ts'

function buildCubeSelectSql(spec: CubeSpec, whereSql?: string): string {
  const from = qualified(MODELS_SCHEMA, spec.model)
  const dayExpr = `cast(date_trunc('day', ${LOCAL_TIME}(${ident(spec.timeColumn)})) as date)`
  const groupCols = [`${dayExpr} as __day`, ...spec.dimensions.map((d) => ident(d.column))]
  const aggCols = [...spec.rowCountCols.map((rc) => rc.buildSql), ...spec.stateCols.map((st) => st.buildSql)]
  const groupPositions = groupCols.map((_, idx) => String(idx + 1)).join(', ')
  const whereClause = whereSql ? `\nwhere ${whereSql}` : ''
  return `select ${[...groupCols, ...aggCols].join(', ')}\nfrom ${from}${whereClause}\ngroup by ${groupPositions}\norder by 1`
}

function expandTouchedDays(
  dates: readonly string[],
  dateType: 'date' | 'timestamp',
  timezone: Timezone,
): string[] {
  const set = new Set<string>()
  const pad = dateType === 'timestamp' && timezone !== UTC
  for (const raw of dates) {
    const day = parseDay(raw)
    if (!day) continue
    set.add(day)
    if (pad) {
      set.add(addDays(day, -1))
      set.add(addDays(day, 1))
    }
  }
  return [...set].sort()
}

function coalesceDaySpans(days: readonly string[]): [from: string, toExclusive: string][] {
  const spans: [string, string][] = []
  let start: string | null = null
  let prev: string | null = null
  for (const day of days) {
    const parsed = parseDay(day)
    if (!parsed) continue
    if (start === null || prev === null) {
      start = parsed
      prev = parsed
      continue
    }
    const nextExpected = addDays(parseDay(prev) ?? parsed, 1)
    if (parsed === nextExpected) {
      prev = parsed
      continue
    }
    spans.push([start, nextExpected])
    start = parsed
    prev = parsed
  }
  if (start !== null && prev !== null) {
    const endParsed = parseDay(prev)
    if (endParsed) spans.push([start, addDays(endParsed, 1)])
  }
  return spans
}

function untouchedByDelta(delta: TableDelta, readColumns: readonly string[]): boolean {
  if (delta.kind !== 'incremental' || delta.changedColumns === 'all') return false
  const changed = new Set(delta.changedColumns.map((col) => col.toLowerCase()))
  return readColumns.every((col) => !changed.has(col.toLowerCase()))
}

function incrementalDaySpans(
  delta: TableDelta,
  timeColumn: string,
  timezone: Timezone,
): [string, string][] | null {
  if (delta.kind !== 'incremental') return null
  const touch = delta.partitions[timeColumn.toLowerCase()]
  if (!touch || touch.kind !== 'dates' || touch.dates.length === 0) return null
  const days = expandTouchedDays(touch.dates, touch.dateType, timezone)
  if (days.length === 0 || days.length > MAX_TRACKED_PARTITIONS) return null
  return coalesceDaySpans(days)
}

function spanWhereClauses(timeColumn: string, spans: readonly [string, string][]) {
  const col = ident(timeColumn)
  const deleteSql = spans
    .map(([from, to]) => `(__day >= date ${literal(from)} and __day < date ${literal(to)})`)
    .join(' or ')
  const insertWhereSql = spans
    .map(
      ([from, to]) =>
        `(${col} >= ${LOCAL_DAY_START}(${col}, ${literal(from)}) and ${col} < ${LOCAL_DAY_START}(${col}, ${literal(to)}))`,
    )
    .join(' or ')
  return { deleteSql, insertWhereSql }
}

export type CubeSyncAction =
  | { readonly kind: 'reused'; readonly record: RollupRecord }
  | { readonly kind: 'fast-forwarded'; readonly record: RollupRecord }
  | { readonly kind: 'patched'; readonly record: RollupRecord }
  | { readonly kind: 'built'; readonly record: RollupRecord }
  | { readonly kind: 'skipped'; readonly record: RollupRecord }

function recordFromSpec(
  spec: CubeSpec,
  modelRevision: number,
  modelFingerprint: string,
  timezone: Timezone,
  status: 'ready' | 'skipped',
  rowCount: number,
  skipReason: string | null,
): RollupRecord {
  return {
    key: spec.key,
    model: spec.model,
    timeColumn: spec.timeColumn,
    cubeKind: spec.cubeKind,
    tableName: spec.tableName,
    modelRevision,
    modelFingerprint,
    timezone,
    specHash: spec.specHash,
    status,
    skipReason,
    dimensionsJson: JSON.stringify(spec.dimensions),
    metricsJson: JSON.stringify(spec.metrics),
    rowCount,
    builtAt: new Date().toISOString(),
  }
}

export interface MaterializeCubeArgs {
  warehouse: Warehouse
  meta: MetaDatabase
  spec: CubeSpec
  decomposed: readonly DecomposedMetric[]
  existing: RollupRecord | undefined
  modelRevision: number
  modelFingerprint: string
  baseRows: number
  timezone: Timezone
  limits: ResolvedRollupLimits
  onPatching?: (patching: boolean) => void
}

async function applyIncrementalPatch(
  args: MaterializeCubeArgs,
  existing: RollupRecord,
  spans: readonly [string, string][],
): Promise<CubeSyncAction | null> {
  const { deleteSql, insertWhereSql } = spanWhereClauses(args.spec.timeColumn, spans)
  const maxRows = Math.max(
    1,
    Math.min(args.limits.maxRollupRows, Math.floor(args.baseRows * args.limits.maxRollupRatio)),
  )
  args.onPatching?.(true)
  try {
    const patched = await args.warehouse.patchRollup(
      existing.tableName,
      deleteSql,
      buildCubeSelectSql(args.spec, insertWhereSql),
    )
    if (patched.rowCount > maxRows) return null
    const updated = {
      ...existing,
      modelRevision: args.modelRevision,
      modelFingerprint: args.modelFingerprint,
      rowCount: patched.rowCount,
      builtAt: new Date().toISOString(),
    }
    args.meta.rollups.save(updated)
    return { kind: 'patched', record: updated }
  } catch {
    return null
  } finally {
    args.onPatching?.(false)
  }
}

async function tryIncrementalAction(args: MaterializeCubeArgs): Promise<CubeSyncAction | null> {
  const { existing, spec, modelRevision, modelFingerprint, timezone } = args
  if (!existing || existing.status !== 'ready') return null
  if (existing.specHash !== spec.specHash || existing.timezone !== timezone) return null
  if (existing.modelRevision === modelRevision && existing.modelFingerprint === modelFingerprint) {
    return { kind: 'reused', record: existing }
  }
  const delta = args.meta.tables.changesSince(
    `${MODELS_SCHEMA}.${spec.model}`,
    existing.modelRevision,
    modelRevision,
  )
  if (untouchedByDelta(delta, spec.readColumns)) {
    const updated = { ...existing, modelRevision, modelFingerprint, builtAt: new Date().toISOString() }
    args.meta.rollups.save(updated)
    return { kind: 'fast-forwarded', record: updated }
  }
  const spans = incrementalDaySpans(delta, spec.timeColumn, timezone)
  return spans ? applyIncrementalPatch(args, existing, spans) : null
}

export async function materializeCube(args: MaterializeCubeArgs): Promise<CubeSyncAction> {
  const { existing, spec, modelRevision, modelFingerprint, timezone } = args
  if (
    existing?.status === 'skipped' &&
    existing.specHash === spec.specHash &&
    existing.timezone === timezone &&
    existing.modelRevision === modelRevision
  ) {
    return { kind: 'skipped', record: existing }
  }
  const incremental = await tryIncrementalAction(args)
  if (incremental) return incremental

  const maxRows = Math.max(
    1,
    Math.min(args.limits.maxRollupRows, Math.floor(args.baseRows * args.limits.maxRollupRatio)),
  )
  let currentSpec = spec
  while (true) {
    const outcome = await args.warehouse.replaceRollup(
      currentSpec.tableName,
      buildCubeSelectSql(currentSpec),
      maxRows,
    )
    if (outcome.kind === 'published') {
      const record = recordFromSpec(
        currentSpec,
        modelRevision,
        modelFingerprint,
        timezone,
        'ready',
        outcome.rowCount,
        null,
      )
      args.meta.rollups.save(record)
      return { kind: 'built', record }
    }
    if (currentSpec.dimensions.length === 0) {
      const skipped = recordFromSpec(
        currentSpec,
        modelRevision,
        modelFingerprint,
        timezone,
        'skipped',
        outcome.rowCount,
        'cardinality-cap',
      )
      args.meta.rollups.save(skipped)
      return { kind: 'skipped', record: skipped }
    }
    currentSpec = buildCubeSpec({
      model: currentSpec.model,
      timeColumn: currentSpec.timeColumn,
      cubeKind: currentSpec.cubeKind,
      timezone,
      dimensions: currentSpec.dimensions.slice(0, -1),
      candidateDims: currentSpec.candidateDims,
      workloadSignature: currentSpec.workloadSignature,
      decomposed: args.decomposed,
    })
  }
}
