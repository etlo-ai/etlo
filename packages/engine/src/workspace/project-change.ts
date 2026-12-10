import type { Principal } from '../auth/principal.ts'
import type { Reader } from '../shared/readers.ts'
import type { EngineEvent, ProjectChangeScope } from '../shared/types.ts'
import { authorOf, type History } from './history.ts'

export interface ProjectChange<T> {
  paths: string[]
  scopes?: ProjectChangeScope[]
  message: string
  by: Principal['subject']
  expectHead?: string
  check?: () => Promise<void>
  run: () => Promise<T>
}

export interface ChangeResult<T> {
  result: T
  commit: string | null
  head: string | null
}

export interface ProjectChanges {
  make<T>(change: ProjectChange<T>): Promise<ChangeResult<T>>
}

export type RebuildAfterCommit<Rebuilt = unknown> = (committed: string) => Promise<Rebuilt | null>

export interface ChangeContext {
  by: Principal['subject']
  changes: ProjectChanges
}

export interface Deletion extends ChangeContext {
  readers?: Reader[]
}

export interface ChangeOptions {
  changes?: ProjectChanges
}

export const unchanged = <T>(result: T): ChangeResult<T> => ({ result, commit: null, head: null })

export class HeldByAgentTurn extends Error {
  constructor(readonly paths: string[]) {
    super(`The agent is changing ${paths.join(', ')} in its current turn; try again once it finishes.`)
    this.name = 'HeldByAgentTurn'
  }
}

function scopeOfPath(path: string): ProjectChangeScope | null {
  if (path === 'context.md') return 'context'
  if (path === 'project.json') return 'project'
  if (path.startsWith('metrics/')) return 'metrics'
  if (path.startsWith('models/')) return 'models'
  if (path.startsWith('dashboards/')) return 'dashboards'
  if (path.startsWith('connectors/') || path.startsWith('sources/')) return 'connectors'
  return null
}

function projectChangeScopes(paths: readonly string[]): ProjectChangeScope[] | undefined {
  if (paths.length === 0) return undefined
  const scopes = new Set<ProjectChangeScope>()
  for (const path of paths) {
    const scope = scopeOfPath(path)
    if (scope === null) return undefined
    scopes.add(scope)
  }
  return [...scopes]
}

export function projectChangedEvent(paths: readonly string[]): EngineEvent {
  const scopes = projectChangeScopes(paths)
  return scopes ? { type: 'project-changed', scopes } : { type: 'project-changed' }
}

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

interface ChangesOptions {
  history: History
  emit: (event: EngineEvent) => void
}

export interface HeldPaths {
  assertNotHeld(paths: string[]): void
}

interface TurnChangesOptions extends ChangesOptions {
  holder: () => Principal['subject'] | undefined
  beforeChange: (paths: string[]) => Promise<void>
}

export class TurnChanges implements ProjectChanges, HeldPaths {
  private readonly paths = new Set<string>()
  private readonly history: History
  private readonly emit: (event: EngineEvent) => void
  private readonly holder: () => Principal['subject'] | undefined
  private readonly beforeChange: (paths: string[]) => Promise<void>

  constructor(options: TurnChangesOptions) {
    this.history = options.history
    this.emit = options.emit
    this.holder = options.holder
    this.beforeChange = options.beforeChange
  }

  close() {
    this.paths.clear()
  }

  recorded() {
    return [...this.paths]
  }

  assertNotHeld(paths: string[]) {
    const recorded = this.recorded()
    const held = paths.filter((path) => recorded.some((claimed) => overlaps(path, claimed)))
    if (held.length > 0) throw new HeldByAgentTurn(held)
  }

  async make<T>(change: ProjectChange<T>) {
    const result = await this.history.inQueue(() => this.recordAndRun(change), change.expectHead)
    this.emit(
      change.scopes ? { type: 'project-changed', scopes: change.scopes } : projectChangedEvent(change.paths),
    )
    return { result, commit: null, head: null }
  }

  private async recordAndRun<T>(change: ProjectChange<T>) {
    const holder = this.holder()
    if (!holder) {
      throw new Error(
        "No agent turn is in progress, so there is no turn's entry for this change; begin a turn first",
      )
    }
    if (holder.id !== change.by.id) {
      throw new Error(
        `The current agent turn is ${holder.name}'s; only its own agent may change the project in it`,
      )
    }
    await change.check?.()
    await this.beforeChange(change.paths)
    for (const path of change.paths) this.paths.add(path)
    return change.run()
  }
}

interface DirectChangesOptions extends ChangesOptions {
  held: HeldPaths
}

export class DirectChanges implements ProjectChanges {
  private readonly history: History
  private readonly emit: (event: EngineEvent) => void
  private readonly held: HeldPaths
  private readonly guard = (paths: string[]) => this.held.assertNotHeld(paths)

  constructor(options: DirectChangesOptions) {
    this.history = options.history
    this.emit = options.emit
    this.held = options.held
  }

  async make<T>(change: ProjectChange<T>) {
    const check = (paths: string[]) => this.admit(paths, change)
    const options = { paths: change.paths, expectHead: change.expectHead, check }
    const committed = await this.history.commitChange(
      change.message,
      authorOf(change.by),
      options,
      change.run,
    )
    this.emit(
      change.scopes ? { type: 'project-changed', scopes: change.scopes } : projectChangedEvent(change.paths),
    )
    return committed
  }

  private async admit(paths: string[], change: ProjectChange<unknown>) {
    this.guard(paths)
    await change.check?.()
  }

  async undo(id: string, by: Principal['subject']) {
    const undone = await this.history.undo(id, authorOf(by), this.guard)
    this.emit({ type: 'project-changed' })
    return undone
  }
}
