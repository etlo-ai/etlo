import type { Timezone } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import type { MetaDatabase, RollupRecord } from '../../db/meta/index.ts'
import type { Revisions } from '../../db/revisions.ts'
import { qualified } from '../../db/sql.ts'
import type { Warehouse } from '../../db/warehouse.ts'
import type { Logger } from '../../shared/log.ts'
import { maskTextSafe, type MaskSecrets } from '../../shared/masking.ts'
import type { MetricDef } from '../../shared/metrics.ts'
import type { ModelFile } from '../../shared/model-checks.ts'
import { MODELS_SCHEMA } from '../../shared/warehouse-names.ts'
import type { ProjectClock } from '../../workspace/project-clock.ts'
import type { Workspace } from '../../workspace/workspace.ts'
import { decomposeMetric, type DecomposedMetric } from './algebra.ts'
import {
  buildCubeSpec,
  candidateDimensionsOf,
  groupEligibleTargets,
  planTargetCubes,
  type TargetMetricGroup,
} from './planner.ts'
import { materializeCube } from './refresh.ts'
import {
  makeRollupSnapshot,
  resolveRollupLimits,
  rollupTargetKey,
  type CubeSpec,
  type MaterializedCube,
  type MetricRollupsLimits,
  type ResolvedRollupLimits,
  type RollupDimensionSpec,
  type RollupMetricBinding,
  type RollupRefreshSummary,
  type RollupSnapshot,
} from './types.ts'
import { extractModelWorkloads, type ModelWorkload } from './workload.ts'

export interface MetricRollupsOptions {
  readonly warehouse: Warehouse
  readonly meta: MetaDatabase
  readonly revisions: Revisions
  readonly workspace: Workspace
  readonly projectClock: ProjectClock
  readonly log?: Logger
  readonly mask?: MaskSecrets
  readonly limits?: MetricRollupsLimits
}

export interface ResolveRollupsOptions {
  readonly allowBuild?: boolean
}

function hydrateRecord(record: RollupRecord): MaterializedCube | null {
  if (record.status !== 'ready') return null
  try {
    const dims = JSON.parse(record.dimensionsJson) as RollupDimensionSpec[]
    const metrics = JSON.parse(record.metricsJson) as RollupMetricBinding[]
    return {
      key: record.key,
      model: record.model,
      timeColumn: record.timeColumn,
      cubeKind: record.cubeKind,
      tableName: record.tableName,
      modelRevision: record.modelRevision,
      modelFingerprint: record.modelFingerprint,
      timezone: record.timezone as Timezone,
      specHash: record.specHash,
      rowCount: record.rowCount,
      dimensions: new Map(dims.map((d) => [d.key, d.column])),
      metrics: new Map(metrics.map((m) => [m.metricId, m])),
    }
  } catch {
    return null
  }
}

function parseDimensionsJson(raw: string): RollupDimensionSpec[] | null {
  try {
    return JSON.parse(raw) as RollupDimensionSpec[]
  } catch {
    return null
  }
}

function recordEligibleForReuse(
  meta: MetaDatabase,
  record: RollupRecord | undefined,
  existingTables: ReadonlySet<string>,
  specHash: string,
  modelRevision: number,
  modelFingerprint: string,
  timezone: Timezone,
): boolean {
  if (!record || record.status !== 'ready' || record.timezone !== timezone || record.specHash !== specHash) {
    return false
  }
  if (!existingTables.has(record.tableName)) return false
  if (record.modelRevision === modelRevision && record.modelFingerprint === modelFingerprint) return true
  const delta = meta.tables.changesSince(
    `${MODELS_SCHEMA}.${record.model}`,
    record.modelRevision,
    modelRevision,
  )
  return delta.kind === 'incremental'
}

function tryReuseDimensionCube(args: {
  meta: MetaDatabase
  existingTables: ReadonlySet<string>
  target: string
  cubeKind: 'primary' | 'secondary' | 'tertiary'
  group: TargetMetricGroup
  decomposed: readonly DecomposedMetric[]
  candidates: readonly RollupDimensionSpec[]
  workloadSignature: string
  modelRevision: number
  modelFingerprint: string
  timezone: Timezone
}): { found: boolean; spec: CubeSpec | null } {
  const existing = args.meta.rollups.of(`${args.target}\0${args.cubeKind}`)
  if (!existing) return { found: false, spec: null }
  const dims = parseDimensionsJson(existing.dimensionsJson)
  if (!dims || dims.length === 0) return { found: true, spec: null }
  const spec = buildCubeSpec({
    model: args.group.model,
    timeColumn: args.group.timeColumn,
    cubeKind: args.cubeKind,
    timezone: args.timezone,
    dimensions: dims,
    candidateDims: args.candidates,
    workloadSignature: args.workloadSignature,
    decomposed: args.decomposed,
  })
  const ok = recordEligibleForReuse(
    args.meta,
    existing,
    args.existingTables,
    spec.specHash,
    args.modelRevision,
    args.modelFingerprint,
    args.timezone,
  )
  return { found: true, spec: ok ? spec : null }
}

function tryReuseDimensionCubes(args: {
  meta: MetaDatabase
  existingTables: ReadonlySet<string>
  target: string
  group: TargetMetricGroup
  decomposed: readonly DecomposedMetric[]
  candidates: readonly RollupDimensionSpec[]
  workloadSignature: string
  modelRevision: number
  modelFingerprint: string
  timezone: Timezone
}): CubeSpec[] | null {
  const reused: CubeSpec[] = []
  for (const cubeKind of ['primary', 'secondary', 'tertiary'] as const) {
    const check = tryReuseDimensionCube({ ...args, cubeKind })
    if ((cubeKind === 'primary' || check.found) && !check.spec) return null
    if (check.spec) reused.push(check.spec)
  }
  return reused
}

function tryReuseSpecs(args: {
  meta: MetaDatabase
  existingTables: ReadonlySet<string>
  group: TargetMetricGroup
  decomposed: readonly DecomposedMetric[]
  modelRevision: number
  modelFingerprint: string
  timezone: Timezone
  columnTypes: ReadonlyMap<string, string>
  workload: ModelWorkload | undefined
}): CubeSpec[] | null {
  const target = rollupTargetKey(args.group.model, args.group.timeColumn)
  const timeOnlySpec = buildCubeSpec({
    model: args.group.model,
    timeColumn: args.group.timeColumn,
    cubeKind: 'time-only',
    timezone: args.timezone,
    dimensions: [],
    decomposed: args.decomposed,
  })
  const existingTime = args.meta.rollups.of(`${target}\0time-only`)
  if (
    !recordEligibleForReuse(
      args.meta,
      existingTime,
      args.existingTables,
      timeOnlySpec.specHash,
      args.modelRevision,
      args.modelFingerprint,
      args.timezone,
    )
  ) {
    return null
  }
  const candidates = candidateDimensionsOf(args.group.modelFile, args.columnTypes, args.group.timeColumn)
  if (candidates.length === 0) return [timeOnlySpec]
  const reused = tryReuseDimensionCubes({
    ...args,
    target,
    candidates,
    workloadSignature: args.workload?.signature ?? '',
  })
  return reused ? [...reused, timeOnlySpec] : null
}

function emptySummary(): RollupRefreshSummary {
  return { built: 0, patched: 0, fastForwarded: 0, reused: 0, dropped: 0, skipped: 0 }
}

function countAction(
  summary: { built: number; patched: number; fastForwarded: number; reused: number; skipped: number },
  kind: 'built' | 'patched' | 'fast-forwarded' | 'reused' | 'skipped',
) {
  if (kind === 'built') summary.built++
  else if (kind === 'patched') summary.patched++
  else if (kind === 'fast-forwarded') summary.fastForwarded++
  else if (kind === 'reused') summary.reused++
  else summary.skipped++
}

export class MetricRollups {
  private readonly limits: ResolvedRollupLimits
  private readonly live = new Map<string, MaterializedCube>()
  private readonly patching = new Set<string>()
  private readonly forceReplanTargets = new Set<string>()
  private activeRefresh: Promise<RollupRefreshSummary> | null = null
  private lastSyncedSignature: string | null = null
  private closing = false

  constructor(private readonly options: MetricRollupsOptions) {
    this.limits = resolveRollupLimits(options.limits)
    this.hydrateFromMeta()
  }

  private hydrateFromMeta(): void {
    for (const record of this.options.meta.rollups.all()) {
      const cube = hydrateRecord(record)
      if (cube) this.live.set(cube.key, cube)
    }
  }

  snapshot(revisions: ReadonlyMap<string, number>, timezone: Timezone): RollupSnapshot {
    const byTarget = new Map<string, MaterializedCube[]>()
    for (const cube of this.live.values()) {
      if (this.patching.has(cube.key)) continue
      if (cube.timezone !== timezone) continue
      if (revisions.get(`${MODELS_SCHEMA}.${cube.model}`) !== cube.modelRevision) continue
      const target = rollupTargetKey(cube.model, cube.timeColumn)
      const list = byTarget.get(target)
      if (list) list.push(cube)
      else byTarget.set(target, [cube])
    }
    return makeRollupSnapshot(timezone, byTarget)
  }

  async resolve(
    metrics: readonly MetricDef[],
    modelsByName: ReadonlyMap<string, ModelFile>,
    revisions: ReadonlyMap<string, number>,
    options: ResolveRollupsOptions = {},
  ): Promise<RollupSnapshot> {
    const timezone = this.options.projectClock.moment().timezone
    const hasExisting = this.live.size > 0 || this.options.meta.rollups.all().length > 0
    if (options.allowBuild === false || this.closing || (metrics.length === 0 && !hasExisting)) {
      return this.snapshot(revisions, timezone)
    }
    const sig = await this.computeSignature(timezone)
    if (sig !== this.lastSyncedSignature) {
      await this.syncInputs(metrics, modelsByName, timezone, sig)
    }
    return this.snapshot(revisions, timezone)
  }

  async refresh(): Promise<RollupRefreshSummary> {
    if (this.closing) return emptySummary()
    const [metricFiles, modelFiles] = await Promise.all([
      this.options.workspace.metricFiles(),
      this.options.workspace.modelFiles(),
    ])
    const timezone = this.options.projectClock.moment().timezone
    const sig = await this.computeSignature(timezone)
    if (sig === this.lastSyncedSignature) return emptySummary()
    const modelsByName = new Map(modelFiles.map((m) => [m.name, m]))
    return this.syncInputs(metricFiles.metrics, modelsByName, timezone, sig)
  }

  async close(): Promise<void> {
    this.closing = true
    if (this.activeRefresh !== null) {
      await Promise.allSettled([this.activeRefresh])
    }
  }

  private async computeSignature(timezone: Timezone): Promise<string> {
    const [metricsStamp, modelsStamp, dashboardsStamp] = await Promise.all([
      this.options.workspace.metricsStamp(),
      this.options.workspace.modelsStamp(),
      this.options.workspace.dashboardsStamp(),
    ])
    return `${this.options.revisions.version}\0${metricsStamp}\0${modelsStamp}\0${dashboardsStamp}\0${timezone}`
  }

  private syncInputs(
    metrics: readonly MetricDef[],
    modelsByName: ReadonlyMap<string, ModelFile>,
    timezone: Timezone,
    signature: string,
  ): Promise<RollupRefreshSummary> {
    if (this.activeRefresh !== null) return this.activeRefresh
    const task = this.runSync(metrics, modelsByName, timezone, signature).finally(() => {
      if (this.activeRefresh === task) this.activeRefresh = null
    })
    this.activeRefresh = task
    return task
  }

  private recordTargetActions(
    items: readonly Awaited<ReturnType<typeof materializeCube>>[],
    summary: { built: number; patched: number; fastForwarded: number; reused: number; skipped: number },
    keepKeys: string[],
    keepTables: string[],
  ): void {
    for (const item of items) {
      countAction(summary, item.kind)
      keepKeys.push(item.record.key)
      if (item.record.status === 'ready') {
        keepTables.push(item.record.tableName)
        const hydrated = hydrateRecord(item.record)
        if (hydrated) this.live.set(hydrated.key, hydrated)
      } else {
        this.live.delete(item.record.key)
      }
    }
  }

  private async loadSyncContext(targets: readonly TargetMetricGroup[], metrics: readonly MetricDef[]) {
    if (targets.length === 0) {
      return {
        schemaByModel: new Map<string, Map<string, string>>(),
        existingTables: new Set<string>(),
        workloads: new Map<string, ModelWorkload>(),
      }
    }
    const [schemaByModel, existingTables, dashboards] = await Promise.all([
      this.loadModelColumnTypes(),
      this.options.warehouse.rollupTableNames().catch(() => new Set<string>()),
      this.options.workspace.dashboards().catch(() => []),
    ])
    return { schemaByModel, existingTables, workloads: extractModelWorkloads(dashboards, metrics) }
  }

  private async runSync(
    metrics: readonly MetricDef[],
    modelsByName: ReadonlyMap<string, ModelFile>,
    timezone: Timezone,
    signature: string,
  ): Promise<RollupRefreshSummary> {
    const summary = { built: 0, patched: 0, fastForwarded: 0, reused: 0, dropped: 0, skipped: 0 }
    if (this.closing) return summary
    const { revisions, rowCounts, fingerprints } = await this.options.revisions.snapshot()
    const targets = groupEligibleTargets(metrics, modelsByName, rowCounts, this.limits)
    const keepKeys: string[] = []
    const keepTables: string[] = []
    const { schemaByModel, existingTables, workloads } = await this.loadSyncContext(targets, metrics)
    let hadFailure = false

    for (const group of targets) {
      if (this.closing) break
      const tableKey = `${MODELS_SCHEMA}.${group.model}`
      const modelRevision = revisions.get(tableKey)
      if (modelRevision === undefined) continue
      const result = await this.syncTargetGroup({
        group,
        modelRevision,
        modelFingerprint: fingerprints.get(tableKey) ?? '',
        baseRows: rowCounts.get(tableKey) ?? 0,
        timezone,
        columnTypes: schemaByModel.get(group.model) ?? new Map(),
        existingTables,
        workload: workloads.get(group.model),
      })
      this.recordTargetActions(result.outcomes, summary, keepKeys, keepTables)
      const targetKey = rollupTargetKey(group.model, group.timeColumn)
      if (result.failed) {
        hadFailure = true
        this.forceReplanTargets.add(targetKey)
        this.preserveTargetLive(group, existingTables, keepKeys, keepTables)
      } else {
        this.forceReplanTargets.delete(targetKey)
      }
    }

    if (!this.closing) await this.finishSync(summary, keepKeys, keepTables, signature, hadFailure)
    return summary
  }

  private async finishSync(
    summary: { -readonly [K in keyof RollupRefreshSummary]: number },
    keepKeys: readonly string[],
    keepTables: readonly string[],
    signature: string,
    hadFailure: boolean,
  ): Promise<void> {
    summary.dropped = await this.cleanupStale(keepKeys, keepTables)
    if (!hadFailure) this.lastSyncedSignature = signature
  }

  private preserveTargetLive(
    group: TargetMetricGroup,
    existingTables: ReadonlySet<string>,
    keepKeys: string[],
    keepTables: string[],
  ): void {
    const timeLower = group.timeColumn.toLowerCase()
    for (const cube of this.live.values()) {
      if (cube.model !== group.model || cube.timeColumn.toLowerCase() !== timeLower) continue
      if (!existingTables.has(cube.tableName)) continue
      keepKeys.push(cube.key)
      keepTables.push(cube.tableName)
    }
  }

  private async warnMasked(context: string, error: unknown): Promise<void> {
    if (!this.options.log) return
    const raw = `${context}: ${errorMessage(error)}`
    const safe = this.options.mask
      ? await maskTextSafe(raw, this.options.mask, 'metric rollup sync warning (redacted)')
      : raw
    this.options.log.warn(safe)
  }

  private async loadModelColumnTypes(): Promise<Map<string, Map<string, string>>> {
    const tables = await this.options.warehouse.tables({ schema: MODELS_SCHEMA })
    const out = new Map<string, Map<string, string>>()
    for (const t of tables) {
      out.set(t.table, new Map(t.columns.map((c) => [c.name.toLowerCase(), c.type])))
    }
    return out
  }

  private async avgLeavesBind(model: string, plan: DecomposedMetric): Promise<boolean> {
    const avgArgs = plan.leaves.filter((leaf) => leaf.fn === 'avg' && leaf.argSql !== null)
    if (avgArgs.length === 0) return true
    const selects = avgArgs.map((leaf, i) => `sum(${leaf.argSql}) as "__v_${i}"`).join(', ')
    try {
      await this.options.warehouse.select(
        `select ${selects} from ${qualified(MODELS_SCHEMA, model)} limit 0`,
        1,
      )
      return true
    } catch {
      return false
    }
  }

  private async decomposeGroupMetrics(
    group: TargetMetricGroup,
    columnTypes: ReadonlyMap<string, string>,
  ): Promise<{ decomposed: DecomposedMetric[]; hadParseError: boolean }> {
    const decomposed: DecomposedMetric[] = []
    let hadParseError = false
    for (const metric of group.metrics) {
      try {
        const plan = await decomposeMetric(this.options.warehouse, metric, columnTypes)
        if (plan && (await this.avgLeavesBind(group.model, plan))) decomposed.push(plan)
      } catch (error) {
        hadParseError = true
        await this.warnMasked(`metric rollup decompose skipped for ${group.model}.${metric.id}`, error)
      }
    }
    return { decomposed, hadParseError }
  }

  private verifiedExistingRecord(key: string, existingTables: ReadonlySet<string>): RollupRecord | undefined {
    const raw = this.options.meta.rollups.of(key)
    if (!raw) return undefined
    if (raw.status === 'ready' && !existingTables.has(raw.tableName)) {
      this.live.delete(key)
      return undefined
    }
    return raw
  }

  private async syncTargetGroup(args: {
    group: TargetMetricGroup
    modelRevision: number
    modelFingerprint: string
    baseRows: number
    timezone: Timezone
    columnTypes: ReadonlyMap<string, string>
    existingTables: ReadonlySet<string>
    workload: ModelWorkload | undefined
  }): Promise<{ outcomes: Awaited<ReturnType<typeof materializeCube>>[]; failed: boolean }> {
    const outcomes: Awaited<ReturnType<typeof materializeCube>>[] = []
    let failed = false
    try {
      const { decomposed, hadParseError } = await this.decomposeGroupMetrics(args.group, args.columnTypes)
      if (hadParseError) failed = true
      if (decomposed.length === 0) return { outcomes, failed }
      const targetKey = rollupTargetKey(args.group.model, args.group.timeColumn)
      const reusable = this.forceReplanTargets.has(targetKey)
        ? null
        : tryReuseSpecs({ meta: this.options.meta, ...args, decomposed })
      const specs =
        reusable ??
        (await planTargetCubes({
          warehouse: this.options.warehouse,
          ...args,
          decomposed,
          limits: this.limits,
        }))
      for (const spec of specs) {
        if (this.closing) break
        const existing = this.verifiedExistingRecord(spec.key, args.existingTables)
        try {
          const outcome = await materializeCube({
            warehouse: this.options.warehouse,
            meta: this.options.meta,
            spec,
            decomposed,
            existing,
            modelRevision: args.modelRevision,
            modelFingerprint: args.modelFingerprint,
            baseRows: args.baseRows,
            timezone: args.timezone,
            limits: this.limits,
            onPatching: (active) => {
              if (active) this.patching.add(spec.key)
              else this.patching.delete(spec.key)
            },
          })
          outcomes.push(outcome)
        } catch (error) {
          failed = true
          await this.warnMasked(`metric rollup cube skipped for ${spec.key}`, error)
        }
      }
    } catch (error) {
      failed = true
      await this.warnMasked(
        `metric rollup sync skipped for ${args.group.model}.${args.group.timeColumn}`,
        error,
      )
    }
    return { outcomes, failed }
  }

  private async cleanupStale(keepKeys: readonly string[], keepTables: readonly string[]): Promise<number> {
    const keepKeySet = new Set(keepKeys)
    for (const key of this.live.keys()) {
      if (!keepKeySet.has(key)) this.live.delete(key)
    }
    this.options.meta.rollups.removeExcept(keepKeys)
    try {
      const dropped = await this.options.warehouse.sweepRollups(keepTables)
      return dropped.length
    } catch {
      return 0
    }
  }
}
