import { errorMessage } from '@etlo/connector-sdk'
import { lstat, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { STAGED_MODEL_PREFIX, type ModelSidecar } from '../shared/model-checks.ts'
import type { DashboardDef, DashboardFolder, ModelDef, SourceDef } from '../shared/types.ts'
import type { UnreadableDashboard } from './dashboard-file.ts'
import type { MetricEntry } from './metric-file.ts'
import type { ProjectSettings, ProjectTimezone } from './project-file.ts'

interface StampedEntry<T> {
  stamp: string
  value: T
}

interface Snapshot<T> {
  stamp: string
  items: T[]
}

export type DashboardEntry = { dashboard: DashboardDef } | { unreadable: UnreadableDashboard }

const isActiveModelSql = (name: string) => !basename(name, '.sql').startsWith(STAGED_MODEL_PREFIX)

export async function readDirNames(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error(
      `Couldn't list a project folder: ${errorMessage(error)}. Check that it is a folder Etlo may read, then try again.`,
      { cause: error },
    )
  }
}

async function listMatching(
  dir: string,
  extension: string,
  filter?: (name: string) => boolean,
): Promise<string[]> {
  const names = await readDirNames(dir)
  return names.filter((name) => name.endsWith(extension) && (filter === undefined || filter(name))).sort()
}

async function symlinkTargetStamp(path: string, linkStamp: string): Promise<string> {
  try {
    const target = await stat(path, { bigint: true })
    return `${linkStamp}->${target.ino}:${target.size}:${target.mtimeNs}:${target.ctimeNs}`
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ELOOP') return `${linkStamp}->err:${code}`
    throw error
  }
}

async function fileStamp(path: string): Promise<string> {
  try {
    const info = await lstat(path, { bigint: true })
    if (!info.isSymbolicLink()) return `F:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
    return await symlinkTargetStamp(path, `L:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
}

class StampedDirCache<T> {
  private readonly entries = new Map<string, StampedEntry<T>>()
  private readonly entryVerifiedAt = new Map<string, number>()
  private snapshot: Snapshot<T> | null = null
  private snapshotVerifiedAt = 0
  private lastStamp: { stamp: string; verifiedAt: number } | null = null
  private inFlightStamp: Promise<string> | null = null
  private inFlightRead: Promise<{ items: T[]; stamp: string }> | null = null
  private generation = 0
  private coalesceWindowMs = 0

  setCoalesceWindowMs(windowMs: number) {
    this.coalesceWindowMs = windowMs
  }

  invalidate() {
    this.generation++
    this.entries.clear()
    this.entryVerifiedAt.clear()
    this.snapshot = null
    this.snapshotVerifiedAt = 0
    this.lastStamp = null
    this.inFlightStamp = null
    this.inFlightRead = null
  }

  private isFresh(verifiedAt: number): boolean {
    return this.coalesceWindowMs > 0 && performance.now() - verifiedAt < this.coalesceWindowMs
  }

  async stampOf(dir: string, extension: string, filter?: (name: string) => boolean): Promise<string> {
    if (this.lastStamp !== null && this.isFresh(this.lastStamp.verifiedAt)) return this.lastStamp.stamp
    if (this.inFlightStamp !== null) return this.inFlightStamp
    const startGen = this.generation
    const wrapped = this.computeStamp(dir, extension, filter)
      .then((stamp) => {
        if (this.generation === startGen) this.lastStamp = { stamp, verifiedAt: performance.now() }
        return stamp
      })
      .finally(() => {
        if (this.inFlightStamp === wrapped) this.inFlightStamp = null
      })
    this.inFlightStamp = wrapped
    return wrapped
  }

  private async computeStamp(dir: string, extension: string, filter?: (name: string) => boolean) {
    const names = await listMatching(dir, extension, filter)
    const stamps = await Promise.all(names.map((name) => fileStamp(join(dir, name))))
    return this.buildDirStamp(names, stamps)
  }

  async readOne(
    path: string,
    name: string,
    readEntry: (path: string, name: string) => Promise<T>,
  ): Promise<T | undefined> {
    const startGen = this.generation
    const existing = this.entries.get(path)
    const verifiedAt = this.entryVerifiedAt.get(path) ?? 0
    if (existing !== undefined && this.isFresh(verifiedAt)) return existing.value
    const stamp = await fileStamp(path)
    if (stamp === 'missing') {
      if (this.generation === startGen) {
        this.entries.delete(path)
        this.entryVerifiedAt.delete(path)
      }
      return undefined
    }
    if (existing !== undefined && existing.stamp === stamp && this.generation === startGen) {
      this.entryVerifiedAt.set(path, performance.now())
      return existing.value
    }
    const value = await readEntry(path, name)
    if (this.generation === startGen) {
      this.entries.set(path, { stamp, value })
      this.entryVerifiedAt.set(path, performance.now())
    }
    return value
  }

  async read(
    dir: string,
    extension: string,
    readEntry: (path: string, name: string) => Promise<T>,
    filter?: (name: string) => boolean,
  ): Promise<{ items: T[]; stamp: string }> {
    if (this.snapshot !== null && this.isFresh(this.snapshotVerifiedAt)) {
      return { items: [...this.snapshot.items], stamp: this.snapshot.stamp }
    }
    if (this.inFlightRead !== null) {
      const shared = await this.inFlightRead
      return { items: [...shared.items], stamp: shared.stamp }
    }
    const wrapped = this.readUncached(dir, extension, readEntry, filter).finally(() => {
      if (this.inFlightRead === wrapped) this.inFlightRead = null
    })
    this.inFlightRead = wrapped
    const result = await wrapped
    return { items: [...result.items], stamp: result.stamp }
  }

  private async readUncached(
    dir: string,
    extension: string,
    readEntry: (path: string, name: string) => Promise<T>,
    filter?: (name: string) => boolean,
  ): Promise<{ items: T[]; stamp: string }> {
    const startGen = this.generation
    const names = await listMatching(dir, extension, filter)
    const targets = names.map((name) => ({ name, path: join(dir, name) }))
    const stamps = await Promise.all(targets.map((target) => fileStamp(target.path)))
    const dirStamp = this.buildDirStamp(names, stamps)
    const now = performance.now()

    if (this.snapshot !== null && this.snapshot.stamp === dirStamp && this.generation === startGen) {
      this.snapshotVerifiedAt = now
      this.lastStamp = { stamp: dirStamp, verifiedAt: now }
      return { items: this.snapshot.items, stamp: dirStamp }
    }

    const items = await Promise.all(
      targets.map(async (target, index) => {
        const stamp = stamps[index] ?? 'missing'
        const existing = this.entries.get(target.path)
        if (existing !== undefined && existing.stamp === stamp && this.generation === startGen) {
          this.entryVerifiedAt.set(target.path, now)
          return existing.value
        }
        const value = await readEntry(target.path, target.name)
        if (this.generation === startGen) {
          this.entries.set(target.path, { stamp, value })
          this.entryVerifiedAt.set(target.path, now)
        }
        return value
      }),
    )

    if (this.generation === startGen) {
      const active = new Set(targets.map((target) => target.path))
      for (const path of this.entries.keys()) {
        if (!active.has(path)) {
          this.entries.delete(path)
          this.entryVerifiedAt.delete(path)
        }
      }
      this.snapshot = { stamp: dirStamp, items }
      this.snapshotVerifiedAt = now
      this.lastStamp = { stamp: dirStamp, verifiedAt: now }
    }
    return { items, stamp: dirStamp }
  }

  stampPrefix() {
    return this.generation
  }

  private buildDirStamp(names: readonly string[], stamps: readonly string[]): string {
    const pairs = names.map((name, index) => `${name}=${stamps[index] ?? 'missing'}`)
    return `${this.generation}|${pairs.join('|')}`
  }
}

class StampedFileCache<T> {
  private entry: StampedEntry<T> | null = null
  private verifiedAt = 0
  private coalesceWindowMs = 0

  setCoalesceWindowMs(windowMs: number) {
    this.coalesceWindowMs = windowMs
  }

  invalidate() {
    this.entry = null
    this.verifiedAt = 0
  }

  async read(path: string, readValue: () => Promise<T>): Promise<T> {
    if (
      this.entry !== null &&
      this.coalesceWindowMs > 0 &&
      performance.now() - this.verifiedAt < this.coalesceWindowMs
    ) {
      return this.entry.value
    }
    const stamp = await fileStamp(path)
    const now = performance.now()
    if (this.entry !== null && this.entry.stamp === stamp) {
      this.verifiedAt = now
      return this.entry.value
    }
    const value = await readValue()
    this.entry = { stamp, value }
    this.verifiedAt = now
    return value
  }
}

export class WorkspaceFileCache {
  readonly sources = new StampedDirCache<SourceDef>()
  readonly modelSql = new StampedDirCache<ModelDef>()
  readonly modelSidecar = new StampedDirCache<{ name: string; sidecar: ModelSidecar }>()
  readonly metrics = new StampedDirCache<MetricEntry>()
  readonly dashboards = new StampedDirCache<DashboardEntry>()
  readonly connectorSpecs = new StampedDirCache<{ id: string; spec: unknown } | null>()
  readonly projectTimezone = new StampedFileCache<ProjectTimezone>()
  readonly projectSettings = new StampedFileCache<ProjectSettings>()
  readonly dashboardFolders = new StampedFileCache<DashboardFolder[]>()
  private coalesceWindowMs = 0
  private cachedModelsStamp: { stamp: string; verifiedAt: number; prefixes: string } | null = null
  private inFlightModelsStamp: Promise<string> | null = null

  constructor(private readonly root: string) {}

  setCoalesceWindowMs(windowMs: number) {
    this.coalesceWindowMs = windowMs
    this.sources.setCoalesceWindowMs(windowMs)
    this.modelSql.setCoalesceWindowMs(windowMs)
    this.modelSidecar.setCoalesceWindowMs(windowMs)
    this.metrics.setCoalesceWindowMs(windowMs)
    this.dashboards.setCoalesceWindowMs(windowMs)
    this.connectorSpecs.setCoalesceWindowMs(windowMs)
    this.projectTimezone.setCoalesceWindowMs(windowMs)
    this.projectSettings.setCoalesceWindowMs(windowMs)
    this.dashboardFolders.setCoalesceWindowMs(windowMs)
  }

  invalidateProjectFile() {
    this.projectTimezone.invalidate()
    this.projectSettings.invalidate()
    this.dashboardFolders.invalidate()
  }

  invalidateAll() {
    this.sources.invalidate()
    this.modelSql.invalidate()
    this.modelSidecar.invalidate()
    this.metrics.invalidate()
    this.dashboards.invalidate()
    this.connectorSpecs.invalidate()
    this.invalidateProjectFile()
    this.cachedModelsStamp = null
    this.inFlightModelsStamp = null
  }

  async modelsStamp(): Promise<string> {
    const prefixes = `${this.modelSql.stampPrefix()}:${this.modelSidecar.stampPrefix()}`
    if (
      this.cachedModelsStamp !== null &&
      this.cachedModelsStamp.prefixes === prefixes &&
      this.coalesceWindowMs > 0 &&
      performance.now() - this.cachedModelsStamp.verifiedAt < this.coalesceWindowMs
    ) {
      return this.cachedModelsStamp.stamp
    }
    if (this.inFlightModelsStamp !== null) return this.inFlightModelsStamp
    const wrapped = this.computeModelsStamp()
      .then((stamp) => {
        const currentPrefixes = `${this.modelSql.stampPrefix()}:${this.modelSidecar.stampPrefix()}`
        if (currentPrefixes === prefixes) {
          this.cachedModelsStamp = { stamp, verifiedAt: performance.now(), prefixes }
        }
        return stamp
      })
      .finally(() => {
        if (this.inFlightModelsStamp === wrapped) this.inFlightModelsStamp = null
      })
    this.inFlightModelsStamp = wrapped
    return wrapped
  }

  private async computeModelsStamp(): Promise<string> {
    const dir = join(this.root, 'models')
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '0|##0|'
      throw new Error(
        `Couldn't list a project folder: ${errorMessage(error)}. Check that it is a folder Etlo may read, then try again.`,
        { cause: error },
      )
    }
    const sqlNames = names.filter((n) => n.endsWith('.sql') && isActiveModelSql(n)).sort()
    const jsonNames = names.filter((n) => n.endsWith('.json')).sort()
    const [sqlStamps, jsonStamps] = await Promise.all([
      Promise.all(sqlNames.map((n) => fileStamp(join(dir, n)))),
      Promise.all(jsonNames.map((n) => fileStamp(join(dir, n)))),
    ])
    const sqlPairs = sqlNames.map((n, i) => `${n}=${sqlStamps[i] ?? 'missing'}`).join('|')
    const jsonPairs = jsonNames.map((n, i) => `${n}=${jsonStamps[i] ?? 'missing'}`).join('|')
    return `${this.modelSql.stampPrefix()}|${sqlPairs}##${this.modelSidecar.stampPrefix()}|${jsonPairs}`
  }

  metricsStamp(): Promise<string> {
    return this.metrics.stampOf(join(this.root, 'metrics'), '.json')
  }

  dashboardsStamp(): Promise<string> {
    return this.dashboards.stampOf(join(this.root, 'dashboards'), '.json')
  }

  async readConnectorSpec(
    dir: string,
    id: string,
    load: () => Promise<{ id: string; spec: unknown } | null>,
  ): Promise<{ id: string; spec: unknown } | null> {
    try {
      const cached = await this.connectorSpecs.readOne(join(dir, id, 'connector.json'), id, load)
      return cached ?? null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return load()
      throw error
    }
  }

  async lineageStamp(): Promise<string> {
    const [models, metrics, dashboards] = await Promise.all([
      this.modelSql.stampOf(join(this.root, 'models'), '.sql', isActiveModelSql),
      this.metrics.stampOf(join(this.root, 'metrics'), '.json'),
      this.dashboards.stampOf(join(this.root, 'dashboards'), '.json'),
    ])
    return `${models}##${metrics}##${dashboards}`
  }
}
