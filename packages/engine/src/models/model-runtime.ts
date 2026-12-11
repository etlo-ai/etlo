import type { Timezone, WeekStart } from '@etlo/calendar'
import type { MetaDatabase } from '../db/meta/index.ts'
import type { Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { FailpointHook } from '../shared/failpoints.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import type { ProjectClock } from '../workspace/project-clock.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { type FailedModelPolicy, ModelBuilder, type ModelStatus } from './model-builder.ts'

export interface ProjectCatchUp {
  readonly isRunning: boolean
  waitForInterrupted(): Promise<void>
}

export interface SettledModelState {
  revisions: Map<string, number>
  fingerprints: Map<string, string>
}

export interface ModelRuntimeOptions {
  workspace: Workspace
  db: Warehouse
  meta: MetaDatabase
  revisions: Revisions
  projectClock: ProjectClock
  mask: MaskSecrets
  catchUp: ProjectCatchUp
  failpoints?: FailpointHook
  onModelsRebuilt?: () => Promise<void>
  onCheckpoint?: () => void
}

function revisionMapsEqual(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false
  }
  return true
}

export class ModelRuntime {
  private queue: Promise<unknown> = Promise.resolve()
  private lastBuild: ModelStatus[] = []
  private settledRevisions: Map<string, number> | null = null
  private settledFingerprints: Map<string, string> | null = null
  private settledModelsStamp: string | null = null
  private settledTimezone: Timezone | null = null
  private settledWeekStart: WeekStart | null = null
  private settledRevisionVersion: number | null = null
  private inFlightReuse: Promise<ModelStatus[]> | null = null
  private building = 0
  private built = false
  private readonly workspace: Workspace
  private readonly db: Warehouse
  private readonly meta: MetaDatabase
  private readonly revisions: Revisions
  private readonly projectClock: ProjectClock
  private readonly models: ModelBuilder
  private readonly catchUp: ProjectCatchUp
  private readonly onModelsRebuilt: (() => Promise<void>) | undefined
  private readonly onCheckpoint: (() => void) | undefined

  constructor(options: ModelRuntimeOptions) {
    this.workspace = options.workspace
    this.db = options.db
    this.meta = options.meta
    this.revisions = options.revisions
    this.projectClock = options.projectClock
    this.models = new ModelBuilder(
      options.db,
      options.meta,
      options.revisions,
      options.mask,
      options.failpoints,
    )
    this.catchUp = options.catchUp
    this.onModelsRebuilt = options.onModelsRebuilt
    this.onCheckpoint = options.onCheckpoint
  }

  get isBusy(): boolean {
    return this.building > 0
  }

  get statuses(): ModelStatus[] {
    return this.lastBuild
  }

  async loadSavedState() {
    const [snapshot, models, modelsStamp] = await Promise.all([
      this.revisions.snapshot(),
      this.workspace.modelFiles(),
      this.workspace.modelsStamp(),
    ])
    const saved = this.meta.models.all()
    this.settledRevisions = snapshot.revisions
    this.settledFingerprints = snapshot.fingerprints
    this.lastBuild =
      models.length === 0
        ? []
        : await this.models.savedStatuses(
            models,
            new Map(saved.map((model) => [model.name, model])),
            snapshot.revisions,
          )
    const allRecorded = this.lastBuild.every((status) => status.build.kind !== 'not-run')
    this.settledModelsStamp = allRecorded ? modelsStamp : null
    this.settledTimezone = allRecorded ? this.projectClock.timezone.timezone : null
    this.settledWeekStart = allRecorded ? this.projectClock.weekStart : null
    this.settledRevisionVersion = allRecorded ? this.revisions.version : null
    this.built = true
  }

  private serialized<T>(fn: () => Promise<T>) {
    const next = this.queue.then(fn)
    this.queue = next.catch(() => {})
    return next
  }

  async currentStatuses() {
    if (!this.built) await this.buildModels()
    return this.lastBuild
  }

  private matchesSettledInputs(modelsStamp: string, timezone: Timezone, weekStart: WeekStart): boolean {
    if (!this.built || this.catchUp.isRunning || this.settledRevisions === null) return false
    return (
      timezone === this.settledTimezone &&
      weekStart === this.settledWeekStart &&
      modelsStamp === this.settledModelsStamp
    )
  }

  private relevantRevisionsMatch(
    revisions: ReadonlyMap<string, number>,
    settled: ReadonlyMap<string, number>,
  ): boolean {
    if (this.lastBuild.some((status) => status.error !== null)) {
      return revisionMapsEqual(revisions, settled)
    }
    for (const status of this.lastBuild) {
      const modelTable = `models.${status.name}`
      if (revisions.get(modelTable) !== settled.get(modelTable)) return false
      for (const dep of status.dependencies) {
        if (revisions.get(dep) !== settled.get(dep)) return false
      }
    }
    return true
  }

  private async isBuildUpToDate(
    modelsStamp: string,
    timezone: Timezone,
    weekStart: WeekStart,
  ): Promise<boolean> {
    const settled = this.settledRevisions
    if (!settled || !this.matchesSettledInputs(modelsStamp, timezone, weekStart)) return false
    if (this.settledRevisionVersion !== null && this.settledRevisionVersion === this.revisions.version) {
      return true
    }
    const revisions = await this.revisions.all()
    const equal = this.relevantRevisionsMatch(revisions, settled)
    if (equal) this.settledRevisionVersion = this.revisions.version
    return equal
  }

  private clearedRebuiltStatuses() {
    if (this.lastBuild.some((status) => status.rebuilt)) {
      this.lastBuild = this.lastBuild.map((status) =>
        status.rebuilt ? { ...status, rebuilt: false } : status,
      )
    }
    return this.lastBuild
  }

  async buildModels(failed: FailedModelPolicy = 'reuse') {
    await this.catchUp.waitForInterrupted()
    if (failed === 'reuse') {
      if (this.inFlightReuse !== null) {
        await this.inFlightReuse
        return this.clearedRebuiltStatuses()
      }
      if (this.building === 0 && this.built && !this.catchUp.isRunning) {
        const [{ timezone }, modelsStamp] = await Promise.all([
          this.projectClock.load(),
          this.workspace.modelsStamp(),
        ])
        if (await this.isBuildUpToDate(modelsStamp, timezone, this.projectClock.weekStart)) {
          return this.clearedRebuiltStatuses()
        }
      }
      const wrapped = this.runBuildModels('reuse').finally(() => {
        if (this.inFlightReuse === wrapped) this.inFlightReuse = null
      })
      this.inFlightReuse = wrapped
      return wrapped
    }
    return this.runBuildModels(failed)
  }

  private async runBuildModels(failed: FailedModelPolicy) {
    this.building++
    let checkpointed = false
    let statuses: ModelStatus[]
    try {
      statuses = await this.serialized(async () => {
        const [{ timezone }, modelsStamp] = await Promise.all([
          this.projectClock.load(),
          this.workspace.modelsStamp(),
        ])
        const weekStart = this.projectClock.weekStart
        if (failed === 'reuse' && (await this.isBuildUpToDate(modelsStamp, timezone, weekStart))) {
          return this.clearedRebuiltStatuses()
        }
        const models = await this.workspace.modelFiles()
        this.lastBuild = await this.models.build(models, timezone, failed)
        if (this.lastBuild.some((status) => status.rebuilt)) {
          await this.db.checkpoint()
          checkpointed = true
        }
        this.settledRevisions = this.models.builtRevisions
        this.settledFingerprints = this.models.builtFingerprints
        this.settledModelsStamp = modelsStamp
        this.settledTimezone = timezone
        this.settledWeekStart = weekStart
        this.settledRevisionVersion = this.revisions.version
        this.built = true
        return this.lastBuild
      })
    } finally {
      this.building--
    }
    if (checkpointed) {
      await this.onModelsRebuilt?.()
      this.onCheckpoint?.()
    }
    return statuses
  }

  settledStateWhenBusy(): SettledModelState | null {
    if (this.building === 0 && !this.catchUp.isRunning) return null
    if (this.settledRevisions === null || this.settledFingerprints === null) return null
    return { revisions: this.settledRevisions, fingerprints: this.settledFingerprints }
  }

  async close() {
    await this.queue
  }
}
