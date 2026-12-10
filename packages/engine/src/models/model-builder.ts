import type { Timezone } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import type { MetaDatabase, ModelRecord } from '../db/meta/index.ts'
import { bindCheckThis } from '../db/model-staging.ts'
import type { Revisions } from '../db/revisions.ts'
import { astTableDependencies } from '../db/sql-ast.ts'
import type { ModelBuildState, SavedColumnDigest } from '../db/table-delta.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { hitFailpoint, type FailpointHook } from '../shared/failpoints.ts'
import { maskTextSafe, type MaskSecrets } from '../shared/masking.ts'
import type { ModelCheck, ModelCheckHealth, ModelCheckRun, ModelFile } from '../shared/model-checks.ts'
import type { BuildTime } from '../shared/timings.ts'
import { formatBlockingFailure, runModelChecks } from './check-runner.ts'
import {
  checkUnreadColumnSkip,
  computeModelColumnDigests,
  loadWarehouseCatalog,
  refreshCatalogTable,
  retainUnchangedDigests,
  saveModelBuildState,
  type ModelColumnReads,
  type WarehouseCatalog,
} from './column-lineage.ts'
import { deltaForIncrementalPlan, type IncrementalPlan, planIncrementalBuild } from './incremental-model.ts'
import { clusteredSqlForModel } from './model-clustering.ts'
import { knownTables, modelDefinitionKey, modelInputKey, topologicalOrder } from './model-ordering.ts'

export interface ModelStatus {
  name: string
  dependencies: string[]
  builtAt: string | null
  error: string | null
  rebuilt: boolean
  build: BuildTime
  checkStatus: ModelCheckHealth
  heldLive: boolean
}

const MASK_FALLBACK = 'Model build failed (details hidden because workspace secrets could not be read)'

export type FailedModelPolicy = 'reuse' | 'retry'

interface FailedBuild {
  inputKey: string
  status: ModelStatus
  durationMs: number
}

type RevisionSnapshot = Awaited<ReturnType<Revisions['snapshot']>>

type StepOutcome =
  | { kind: 'kept'; status: ModelStatus }
  | { kind: 'published'; status: ModelStatus; snapshot: RevisionSnapshot }

type StagePublishOutcome = StepOutcome | { kind: 'schema-mismatch' }

interface BuildContext {
  model: ModelFile
  dependencies: string[]
  inputKey: string
  definitionKey: string
  revisions: Map<string, number>
  previousBuiltAt: string | null
  previousChecks: ModelCheckRun | undefined
  savedState: ModelBuildState | undefined
  catalog: WarehouseCatalog
  reads: ModelColumnReads
  computedDigests: Map<string, SavedColumnDigest>
  timezone: Timezone
}

function reusedStatus(
  model: ModelFile,
  dependencies: string[],
  last: ModelRecord,
  lastChecks: ModelCheckRun | undefined,
): ModelStatus {
  return {
    name: model.name,
    dependencies,
    builtAt: last.builtAt,
    error: last.error,
    rebuilt: false,
    build: { kind: 'reused', earlierMs: last.durationMs },
    checkStatus: lastChecks?.status ?? 'none',
    heldLive: lastChecks?.heldLive ?? false,
  }
}

function heldBuiltAt(heldLive: boolean, previousBuiltAt: string | null, fallback: string) {
  return heldLive && previousBuiltAt !== null ? previousBuiltAt : fallback
}

function notBuiltStatus(model: ModelFile, dependencies: string[]): ModelStatus {
  return {
    name: model.name,
    dependencies,
    builtAt: null,
    error: null,
    rebuilt: false,
    build: { kind: 'not-run' },
    checkStatus: 'none',
    heldLive: false,
  }
}

export class ModelBuilder {
  private readonly failed = new Map<string, FailedBuild>()
  private lastRevisions: Map<string, number> | null = null
  private lastFingerprints: Map<string, string> | null = null

  constructor(
    private readonly db: Warehouse,
    private readonly meta: MetaDatabase,
    private readonly revisions: Revisions,
    private readonly mask: MaskSecrets,
    private readonly failpoints?: FailpointHook,
  ) {}

  get builtRevisions() {
    return this.lastRevisions
  }

  get builtFingerprints() {
    return this.lastFingerprints
  }

  async savedStatuses(
    models: ModelFile[],
    previous: Map<string, ModelRecord>,
    revisions: Map<string, number>,
  ): Promise<ModelStatus[]> {
    const deps = await this.dependenciesOf(models, knownTables(models, revisions))
    const previousChecks = new Map(this.meta.modelChecks.all().map((run) => [run.model, run]))
    return models.map((model) => {
      const dependencies = deps.get(model.name) ?? []
      const last = previous.get(model.name)
      if (!last) return notBuiltStatus(model, dependencies)
      return reusedStatus(model, dependencies, last, previousChecks.get(model.name))
    })
  }

  async build(
    models: ModelFile[],
    timezone: Timezone,
    failedPolicy: FailedModelPolicy = 'reuse',
  ): Promise<ModelStatus[]> {
    if (failedPolicy === 'retry') this.failed.clear()
    let { revisions, rowCounts, fingerprints } = await this.revisions.snapshot()
    const previous = new Map(this.meta.models.all().map((model) => [model.name, model]))
    if (models.length === 0 && previous.size === 0) {
      this.failed.clear()
      this.lastRevisions = revisions
      this.lastFingerprints = fingerprints
      return []
    }
    const deps = await this.dependenciesOf(models, knownTables(models, revisions))
    const previousChecks = new Map(this.meta.modelChecks.all().map((run) => [run.model, run]))
    const savedStates = this.meta.tables.allModelStates()

    const ordered = this.orderModels(models, deps, revisions)
    if (ordered.kind === 'failed') return ordered.statuses

    let catalog: WarehouseCatalog | null = null
    const statuses: ModelStatus[] = []
    for (const model of ordered.models) {
      const result = await this.buildStep(
        model,
        deps.get(model.name) ?? [],
        timezone,
        revisions,
        previous.get(model.name),
        previousChecks.get(model.name),
        savedStates.get(model.name),
        async () => (catalog ??= await loadWarehouseCatalog(this.db, rowCounts)),
      )
      statuses.push(result.status)
      if (result.kind === 'published') {
        ;({ revisions, rowCounts, fingerprints } = result.snapshot)
        if (catalog !== null) {
          await refreshCatalogTable(this.db, catalog, 'models', model.name, rowCounts)
        }
      }
    }

    await this.pruneRemoved(models, previous.keys(), revisions, fingerprints)
    this.lastRevisions = revisions
    this.lastFingerprints = fingerprints
    return statuses
  }

  private async buildStep(
    model: ModelFile,
    dependencies: string[],
    timezone: Timezone,
    revisions: Map<string, number>,
    last: ModelRecord | undefined,
    lastChecks: ModelCheckRun | undefined,
    savedState: ModelBuildState | undefined,
    loadCatalog: () => Promise<WarehouseCatalog>,
  ): Promise<StepOutcome> {
    const inputKey = modelInputKey(model, dependencies, revisions, timezone)
    const reused = this.reused(model, dependencies, inputKey, last, lastChecks, revisions)
    if (reused) return { kind: 'kept', status: reused }

    const catalog = await loadCatalog()
    const definitionKey = modelDefinitionKey(model, timezone)
    const skipped = await checkUnreadColumnSkip({
      db: this.db,
      meta: this.meta,
      model,
      dependencies,
      inputKey,
      definitionKey,
      revisions,
      last,
      savedState,
      catalog,
    })
    if (skipped.kind === 'skipped') {
      return { kind: 'kept', status: reusedStatus(model, dependencies, skipped.last, lastChecks) }
    }

    const built = await this.buildOne({
      model,
      dependencies,
      inputKey,
      definitionKey,
      revisions,
      previousBuiltAt: last?.builtAt ?? null,
      previousChecks: lastChecks,
      savedState: last?.error === null ? savedState : undefined,
      catalog,
      reads: skipped.reads,
      computedDigests: skipped.computedDigests,
      timezone,
    })
    this.rememberFailure(model.name, inputKey, built.status, built.kind === 'published')
    return built
  }

  private reused(
    model: ModelFile,
    dependencies: string[],
    inputKey: string,
    last: ModelRecord | undefined,
    lastChecks: ModelCheckRun | undefined,
    revisions: Map<string, number>,
  ): ModelStatus | null {
    if (last && last.inputKey === inputKey && revisions.has(`models.${model.name}`)) {
      return reusedStatus(model, dependencies, last, lastChecks)
    }
    const failed = this.failed.get(model.name)
    if (failed?.inputKey !== inputKey) return null
    return { ...failed.status, build: { kind: 'reused', earlierMs: failed.durationMs } }
  }

  private rememberFailure(name: string, inputKey: string, status: ModelStatus, published: boolean) {
    if (published || status.error === null) {
      this.failed.delete(name)
      return
    }
    const durationMs = status.build.kind === 'ran' ? status.build.durationMs : 0
    this.failed.set(name, { inputKey, status, durationMs })
  }

  private orderModels(
    models: ModelFile[],
    deps: Map<string, string[]>,
    revisions: Map<string, number>,
  ): { kind: 'ordered'; models: ModelFile[] } | { kind: 'failed'; statuses: ModelStatus[] } {
    try {
      return { kind: 'ordered', models: topologicalOrder(models, deps) }
    } catch (error) {
      const message = (error as Error).message
      return {
        kind: 'failed',
        statuses: models.map((model) => ({
          name: model.name,
          dependencies: deps.get(model.name) ?? [],
          builtAt: null,
          error: message,
          rebuilt: false,
          build: { kind: 'not-run' },
          checkStatus: 'none',
          heldLive: revisions.has(`models.${model.name}`),
        })),
      }
    }
  }

  private async buildOne(ctx: BuildContext): Promise<StepOutcome> {
    const started = performance.now()
    const hasLive = ctx.revisions.has(`models.${ctx.model.name}`)
    if (ctx.model.sidecar.kind === 'unreadable') {
      const status = await this.recordUnreadableSidecar(
        ctx.model.name,
        ctx.dependencies,
        ctx.model.sidecar.problem,
        hasLive,
        ctx.previousBuiltAt,
        started,
      )
      return { kind: 'kept', status }
    }
    const checks = ctx.model.sidecar.kind === 'valid' ? ctx.model.sidecar.checks : []
    const plan: IncrementalPlan = hasLive
      ? await planIncrementalBuild({
          db: this.db,
          model: ctx.model,
          dependencies: ctx.dependencies,
          definitionKey: ctx.definitionKey,
          revisions: ctx.revisions,
          savedState: ctx.savedState,
          tables: this.meta.tables,
          tablesByKey: ctx.catalog.tablesByKey,
          tableColumns: ctx.catalog.tableColumns,
          modelReads: ctx.reads,
          timezone: ctx.timezone,
        })
      : { kind: 'full' }
    if (plan.kind === 'incremental') {
      const result = await this.stageAuditPublish(ctx, checks, true, started, plan)
      if (result.kind !== 'schema-mismatch') return result
    }
    const full = await this.stageAuditPublish(ctx, checks, hasLive, started, { kind: 'full' })
    if (full.kind === 'schema-mismatch') {
      throw new Error(`Full build of model "${ctx.model.name}" returned an unexpected schema mismatch`)
    }
    return full
  }

  private async recordUnreadableSidecar(
    name: string,
    dependencies: string[],
    problem: string,
    heldLive: boolean,
    previousBuiltAt: string | null,
    started: number,
  ): Promise<ModelStatus> {
    const error = await maskTextSafe(problem, this.mask, MASK_FALLBACK)
    const durationMs = Math.round(performance.now() - started)
    const ranAt = new Date().toISOString()
    const builtAt = heldBuiltAt(heldLive, previousBuiltAt, ranAt)
    this.meta.modelChecks.save({
      model: name,
      status: 'blocked',
      ranAt,
      durationMs,
      heldLive,
      sidecarError: error,
      checks: [],
    })
    this.meta.models.save({ name, inputKey: '', builtAt, durationMs, error })
    return {
      name,
      dependencies,
      builtAt,
      error,
      rebuilt: false,
      build: { kind: 'ran', durationMs },
      checkStatus: 'blocked',
      heldLive,
    }
  }

  private async stageAuditPublish(
    ctx: BuildContext,
    checks: readonly ModelCheck[],
    hasLive: boolean,
    started: number,
    plan: IncrementalPlan,
  ): Promise<StagePublishOutcome> {
    const { model, dependencies, inputKey } = ctx
    const sql = model.sql.trim().replace(/;\s*$/, '')
    const hasChecks = checks.length > 0
    let snapshot: RevisionSnapshot | null = null
    try {
      let digestsBefore: Record<string, SavedColumnDigest> = {}
      if (plan.kind === 'incremental') {
        await this.db.stageIncrementalModel(model.name, sql, plan.whereSql, hasChecks)
      } else {
        digestsBefore = await computeModelColumnDigests({
          db: this.db,
          reads: ctx.reads,
          catalog: ctx.catalog,
          revisions: ctx.revisions,
          savedState: ctx.savedState,
          precomputed: ctx.computedDigests,
        })
        await this.db.stageModel(model.name, await clusteredSqlForModel(this.db, model, sql))
      }
      await hitFailpoint(this.failpoints, 'model:after-stage-write', { model: model.name })
      const audited = hasChecks
        ? await runModelChecks(this.db, model.name, checks, this.mask)
        : { status: 'none' as const, outcomes: [] as ModelCheckRun['checks'] }
      if (audited.status === 'blocked') {
        await this.db.dropStagedModel(model.name)
        const status = this.recordBlockedChecks(
          model.name,
          dependencies,
          audited.outcomes,
          hasLive,
          ctx.previousBuiltAt,
          started,
        )
        return { kind: 'kept', status }
      }
      const swapped = await this.publishPlan(model.name, plan, hasChecks)
      if (!swapped) return { kind: 'schema-mismatch' }
      snapshot = await this.revisions.snapshot()
      await hitFailpoint(this.failpoints, 'model:after-revision-before-meta-save', { model: model.name })
      saveModelBuildState({
        meta: this.meta,
        model: model.name,
        definitionKey: ctx.definitionKey,
        dependencies,
        revisions: ctx.revisions,
        columnDigests: retainUnchangedDigests(digestsBefore, dependencies, ctx.revisions, snapshot.revisions),
      })
      const status = this.recordPublished(
        model.name,
        dependencies,
        inputKey,
        audited.status,
        audited.outcomes,
        started,
      )
      return { kind: 'published', status, snapshot }
    } catch (caught) {
      if (snapshot === null) await this.db.dropStagedModel(model.name).catch(() => {})
      const status = await this.recordSqlFailure(
        model.name,
        dependencies,
        errorMessage(caught),
        hasLive,
        ctx.previousBuiltAt,
        ctx.previousChecks,
        started,
      )
      return snapshot === null ? { kind: 'kept', status } : { kind: 'published', status, snapshot }
    }
  }

  private async publishPlan(name: string, plan: IncrementalPlan, hasChecks: boolean): Promise<boolean> {
    if (plan.kind === 'full') {
      await this.db.publishStagedModel(name)
      await hitFailpoint(this.failpoints, 'model:after-duckdb-publish-before-revision', { model: name })
      await this.revisions.check('models', name)
      return true
    }
    const result = await this.db.publishIncrementalModel(name, plan.whereSql, hasChecks)
    if (result.kind === 'schema-mismatch') return false
    await hitFailpoint(this.failpoints, 'model:after-duckdb-publish-before-revision', { model: name })
    await this.revisions.recordIncremental('models', name, result, deltaForIncrementalPlan(plan))
    return true
  }

  private recordBlockedChecks(
    name: string,
    dependencies: string[],
    outcomes: ModelCheckRun['checks'],
    heldLive: boolean,
    previousBuiltAt: string | null,
    started: number,
  ): ModelStatus {
    const durationMs = Math.round(performance.now() - started)
    const ranAt = new Date().toISOString()
    const builtAt = heldBuiltAt(heldLive, previousBuiltAt, ranAt)
    const error = formatBlockingFailure(name, outcomes)
    this.meta.modelChecks.save({
      model: name,
      status: 'blocked',
      ranAt,
      durationMs,
      heldLive,
      sidecarError: null,
      checks: outcomes,
    })
    this.meta.models.save({ name, inputKey: '', builtAt, durationMs, error })
    return {
      name,
      dependencies,
      builtAt,
      error,
      rebuilt: false,
      build: { kind: 'ran', durationMs },
      checkStatus: 'blocked',
      heldLive,
    }
  }

  private recordPublished(
    name: string,
    dependencies: string[],
    inputKey: string,
    checkStatus: ModelCheckHealth,
    outcomes: ModelCheckRun['checks'],
    started: number,
  ): ModelStatus {
    const durationMs = Math.round(performance.now() - started)
    const builtAt = new Date().toISOString()
    if (outcomes.length > 0) {
      this.meta.modelChecks.save({
        model: name,
        status: checkStatus,
        ranAt: builtAt,
        durationMs,
        heldLive: false,
        sidecarError: null,
        checks: outcomes,
      })
    } else {
      this.meta.modelChecks.delete(name)
    }
    this.meta.models.save({ name, inputKey, builtAt, durationMs, error: null })
    return {
      name,
      dependencies,
      builtAt,
      error: null,
      rebuilt: true,
      build: { kind: 'ran', durationMs },
      checkStatus,
      heldLive: false,
    }
  }

  private async recordSqlFailure(
    name: string,
    dependencies: string[],
    rawError: string,
    heldLive: boolean,
    previousBuiltAt: string | null,
    previousChecks: ModelCheckRun | undefined,
    started: number,
  ): Promise<ModelStatus> {
    const error = await maskTextSafe(rawError, this.mask, MASK_FALLBACK)
    const durationMs = Math.round(performance.now() - started)
    const builtAt = heldBuiltAt(heldLive, previousBuiltAt, new Date().toISOString())
    this.meta.models.save({ name, inputKey: '', builtAt, durationMs, error })
    return {
      name,
      dependencies,
      builtAt,
      error,
      rebuilt: false,
      build: { kind: 'ran', durationMs },
      checkStatus: previousChecks?.status ?? 'none',
      heldLive,
    }
  }

  private async pruneRemoved(
    models: ModelFile[],
    previousNames: Iterable<string>,
    revisions: Map<string, number>,
    fingerprints: Map<string, string>,
  ) {
    const current = new Set(models.map((model) => model.name))
    for (const name of this.failed.keys()) {
      if (!current.has(name)) this.failed.delete(name)
    }
    for (const name of previousNames) {
      if (current.has(name)) continue
      await this.db.dropTable('models', name)
      await this.db.dropStagedModel(name)
      this.meta.models.delete(name)
      this.meta.modelChecks.delete(name)
      this.meta.tables.forgetTable(`models.${name}`)
      revisions.delete(`models.${name}`)
      fingerprints.delete(`models.${name}`)
    }
  }

  private async dependenciesOf(models: ModelFile[], known: string[]) {
    const entries = await Promise.all(
      models.map(async (model) => {
        const queries = [model.sql]
        if (model.sidecar.kind === 'valid') {
          for (const check of model.sidecar.checks) {
            if (check.kind === 'sql') queries.push(bindCheckThis(check.sql, model.name))
          }
        }
        const lists = await Promise.all(queries.map((sql) => astTableDependencies(this.db, sql, known)))
        const read = new Set<string>()
        for (const list of lists) {
          for (const dep of list) read.add(dep)
        }
        read.delete(`models.${model.name}`)
        return [model.name, [...read].sort()] as const
      }),
    )
    return new Map(entries)
  }
}
