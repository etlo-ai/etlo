import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { SignInId } from '../../shared/types.ts'
import type { AgentModelList } from '../providers.ts'
import type { CliRun, ProviderCli } from './sign-ins.ts'

const DEFAULT_TTL_MS = 24 * 60 * 60_000

interface CachedModelEntry {
  list: AgentModelList
  expires: number
}

export interface CliModelCatalogOptions {
  clis: Record<SignInId, ProviderCli>
  ttlMs?: number
  cachePath?: string
}

function isValidEntry(value: unknown): value is CachedModelEntry {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Partial<CachedModelEntry>
  return (
    typeof entry.expires === 'number' &&
    typeof entry.list === 'object' &&
    entry.list !== null &&
    Array.isArray(entry.list.models) &&
    entry.list.models.length > 0 &&
    typeof entry.list.provider === 'string'
  )
}

export class CliModelCatalog {
  private readonly cache = new Map<string, CachedModelEntry>()
  private readonly fetching = new Map<string, Promise<AgentModelList>>()
  private readonly ttlMs: number
  private readonly cachePath: string | undefined
  private diskLoaded = false

  constructor(private readonly options: CliModelCatalogOptions) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    this.cachePath = options.cachePath
  }

  async list(id: SignInId, run: CliRun): Promise<AgentModelList> {
    await this.loadFromDiskOnce()
    const key = await this.cacheKey(id, run.executable)
    const kept = this.cache.get(key)
    if (kept && kept.expires > Date.now()) return kept.list
    return this.fetching.get(key) ?? this.fetch(id, run, key)
  }

  private async cacheKey(id: SignInId, executable: string): Promise<string> {
    if (!this.cachePath) return `${id}:${executable}`
    try {
      const info = await stat(executable)
      return `${id}:${executable}:${Math.trunc(info.mtimeMs)}`
    } catch {
      return `${id}:${executable}`
    }
  }

  private async loadFromDiskOnce() {
    if (this.diskLoaded || !this.cachePath) return
    this.diskLoaded = true
    try {
      const parsed = JSON.parse(await readFile(this.cachePath, 'utf8')) as unknown
      if (typeof parsed !== 'object' || parsed === null) return
      const now = Date.now()
      for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
        if (isValidEntry(entry) && entry.expires > now) this.cache.set(key, entry)
      }
    } catch {
      return
    }
  }

  private async persistToDisk() {
    if (!this.cachePath) return
    const now = Date.now()
    const payload: Record<string, CachedModelEntry> = {}
    for (const [key, entry] of this.cache) {
      if (entry.expires > now) payload[key] = entry
    }
    const tmp = `${this.cachePath}.${process.pid}.tmp`
    try {
      await mkdir(dirname(this.cachePath), { recursive: true })
      await writeFile(tmp, JSON.stringify(payload), 'utf8')
      await rename(tmp, this.cachePath)
    } catch {
      return
    }
  }

  private fetch(id: SignInId, run: CliRun, key: string) {
    const fetching = this.ask(id, run)
      .then((list) => {
        this.cache.set(key, { list, expires: Date.now() + this.ttlMs })
        void this.persistToDisk()
        return list
      })
      .finally(() => this.fetching.delete(key))
    this.fetching.set(key, fetching)
    return fetching
  }

  private async ask(id: SignInId, run: CliRun): Promise<AgentModelList> {
    const cli = this.options.clis[id]
    const models = await cli.listModels(run)
    if (models.length === 0) throw new Error('The CLI listed no models')
    return { provider: cli.provider, models, source: 'cli' }
  }
}
