import { errorMessage } from '@etlo/connector-sdk'
import type { Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { Logger } from '../shared/log.ts'

export interface StartupCatchUpOptions {
  interrupted: readonly string[]
  db: Warehouse
  revisions: Revisions
  log: Logger
  refresh: (changedTables: string[], onModelsBuilt: () => void) => Promise<void>
  clearPendingRecheck: (sourceId: string) => void
  onFinished?: () => void
}

export class StartupCatchUp {
  private readonly pendingBySource = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  private readonly interruptedDone = Promise.withResolvers<void>()
  private readonly modelsReady = Promise.withResolvers<void>()
  private readonly interrupted: readonly string[]
  private readonly db: Warehouse
  private readonly revisions: Revisions
  private readonly log: Logger
  private readonly refresh: (changedTables: string[], onModelsBuilt: () => void) => Promise<void>
  private readonly clearPendingRecheck: (sourceId: string) => void
  private readonly onFinished: (() => void) | undefined
  private overall: Promise<void> | undefined
  private modelsDone = false
  private finished = false
  private stopping = false

  constructor(options: StartupCatchUpOptions) {
    this.interrupted = options.interrupted
    this.db = options.db
    this.revisions = options.revisions
    this.log = options.log
    this.refresh = options.refresh
    this.clearPendingRecheck = options.clearPendingRecheck
    this.onFinished = options.onFinished
    for (const sourceId of options.interrupted) {
      this.pendingBySource.set(sourceId, Promise.withResolvers<void>())
    }
    if (options.interrupted.length === 0) this.interruptedDone.resolve()
  }

  get isRunning() {
    return !this.finished
  }

  get hasPendingSources() {
    return this.pendingBySource.size > 0
  }

  pendingSources() {
    return [...this.pendingBySource.keys()]
  }

  isPending(sourceId: string) {
    return this.pendingBySource.has(sourceId)
  }

  start(): Promise<void> {
    if (this.overall) return this.overall
    if (this.stopping) {
      this.finish()
      return Promise.resolve()
    }
    this.overall = this.run().finally(() => this.finish())
    return this.overall
  }

  async waitForSource(sourceId: string) {
    const entry = this.pendingBySource.get(sourceId)
    if (!entry) return
    void this.start()
    await entry.promise
  }

  async waitForInterrupted() {
    if (this.pendingBySource.size === 0) return
    void this.start()
    await this.interruptedDone.promise
  }

  async waitForReady() {
    if (this.modelsDone) return
    void this.start()
    await this.modelsReady.promise
  }

  async waitForAll() {
    if (!this.overall) return
    await this.overall
  }

  stop() {
    this.stopping = true
    if (!this.overall) this.finish()
  }

  private async run() {
    const changed = await this.recheckInterrupted()
    if (this.stopping) return
    try {
      await this.refresh(changed, () => this.markModelsReady())
    } catch (error: unknown) {
      this.log.warn(
        `Rebuilding models and dashboards after start-up catch-up failed (${errorMessage(error)}). ` +
          'They rebuild after the next sync or project change.',
      )
    }
    await this.countUncountedMisfits()
  }

  private async countUncountedMisfits() {
    try {
      await this.revisions.countUncountedMisfits(() => this.stopping)
    } catch (error: unknown) {
      this.log.warn(
        `Counting the misfits of tables synced before this version failed (${errorMessage(error)}). ` +
          'Each table is counted when it next syncs.',
      )
    }
  }

  private async recheckInterrupted() {
    const changed: string[] = []
    for (const sourceId of this.interrupted) {
      if (this.stopping) break
      try {
        const sourceChanged = await this.recheckSource(sourceId)
        changed.push(...sourceChanged)
        if (!this.stopping) this.clearPendingRecheck(sourceId)
      } catch (error: unknown) {
        this.log
          .scoped(sourceId)
          .warn(
            `Couldn't re-check the tables of the sync cut off when the engine last stopped (${errorMessage(error)}). ` +
              'Dashboards reading them may show older results until this source syncs again.',
          )
      } finally {
        this.markSourceDone(sourceId)
      }
    }
    this.markInterruptedDone()
    return changed
  }

  private async recheckSource(sourceId: string) {
    const tables = await this.db.tables({ schema: sourceId })
    if (tables.length === 0) return []
    this.log.scoped(sourceId).info(`re-checking ${tables.length} tables and views after an interrupted sync`)
    const changedTables: string[] = []
    for (const { table } of tables) {
      if (this.stopping) break
      const advanced = await this.revisions.check(sourceId, table)
      if (advanced) changedTables.push(table)
    }
    if (!this.stopping) await this.revisions.forgetDropped(sourceId)
    if (changedTables.length > 0) {
      this.log.scoped(sourceId).info(`after the interrupted sync, ${changedTables.join(', ')} changed`)
    }
    return changedTables.map((table) => `${sourceId}.${table}`)
  }

  private markSourceDone(sourceId: string) {
    const entry = this.pendingBySource.get(sourceId)
    if (!entry) return
    this.pendingBySource.delete(sourceId)
    entry.resolve()
    if (this.pendingBySource.size === 0) this.interruptedDone.resolve()
  }

  private markInterruptedDone() {
    for (const entry of this.pendingBySource.values()) entry.resolve()
    this.pendingBySource.clear()
    this.interruptedDone.resolve()
  }

  private markModelsReady() {
    this.modelsDone = true
    this.modelsReady.resolve()
  }

  private finish() {
    this.finished = true
    this.markInterruptedDone()
    this.markModelsReady()
    if (!this.stopping) this.onFinished?.()
  }
}
