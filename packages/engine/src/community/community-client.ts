import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  baseUrlOf,
  type CommunityIndex,
  type CommunityIndexEntry,
  communityKeys,
  type CommunityRecord,
  errorMessage,
  type HeldConnector,
  isCommunityId,
} from '@etlo/connector-sdk'
import type { CommunitySpec } from '../connectors/registry.ts'
import { loadCommunitySdk } from '../shared/lazy-sdk.ts'
import { pinnedFetch } from './pinned-fetch.ts'

export const DEFAULT_COMMUNITY_URL = 'https://pub-9bebb8d335144f5fba880631cffffff5.r2.dev'

const FETCH_TIMEOUT_MS = 10_000

const CACHE_SAFE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/

export interface CommunityOptions {
  baseUrl: string
  dir?: string
  allowPrivateNetwork?: boolean
}

export interface CommunityListing {
  connectors: CommunityIndexEntry[]
  refreshedAt: string
  stale: boolean
}

export interface CommunityConnector extends CommunitySpec {
  entry: CommunityIndexEntry
}

interface CachedIndex {
  refreshedAt: string
  index: CommunityIndex
}

interface CachedSpec {
  spec: unknown
  publishedAt?: string
  mtimeMs?: number
}

interface CommunityCache {
  readIndex(): Promise<CachedIndex | null>
  writeIndex(cached: CachedIndex): Promise<void>
  readSpec(id: string, version: string): Promise<CachedSpec | null>
  writeSpec(id: string, version: string, spec: unknown, publishedAt?: string): Promise<void>
}

export class CommunityClient {
  private readonly baseUrl: string
  private readonly reach: ReturnType<typeof pinnedFetch>
  private readonly host: string
  private readonly cache: CommunityCache
  private index: CachedIndex | null = null

  constructor(options: CommunityOptions) {
    this.baseUrl = baseUrlOf(options.baseUrl)
    this.reach = pinnedFetch({
      baseUrl: this.baseUrl,
      relation: 'read from',
      allowPrivateNetwork: options.allowPrivateNetwork ?? false,
    })
    this.host = this.reach.host
    this.cache = options.dir ? fileCache(options.dir) : memoryCache()
  }

  async list(): Promise<CommunityListing> {
    try {
      const fresh = await this.refreshIndex()
      return { connectors: fresh.index.connectors, refreshedAt: fresh.refreshedAt, stale: false }
    } catch (error: unknown) {
      const cached = await this.cachedIndex()
      if (!cached) {
        throw new Error(
          `The community at ${this.host} couldn't be read and nothing was fetched from it before: ${errorMessage(error)}`,
          { cause: error },
        )
      }
      return { connectors: cached.index.connectors, refreshedAt: cached.refreshedAt, stale: true }
    }
  }

  async connector(id: string): Promise<CommunityConnector> {
    const entry = await this.entry(id)
    const cached = await this.cache.readSpec(entry.id, entry.version)
    if (cached && specMatchesEntry(cached, entry.publishedAt)) {
      return { id: entry.id, version: entry.version, entry, spec: cached.spec }
    }
    try {
      const spec = await this.fetchJson(communityKeys(entry.id).spec)
      await this.cache.writeSpec(entry.id, entry.version, spec, entry.publishedAt)
      return { id: entry.id, version: entry.version, entry, spec }
    } catch (error) {
      if (cached) return { id: entry.id, version: entry.version, entry, spec: cached.spec }
      throw error
    }
  }

  async held(id: string): Promise<HeldConnector | null> {
    const fresh = await this.refreshIndex()
    const entry = fresh.index.connectors.find((c) => c.id === id)
    if (!entry) return null
    const snapshot = await this.fetchJson(communityKeys(id).tables)
    const { parseTableSnapshot } = await loadCommunitySdk()
    const parsed = parseTableSnapshot(snapshot)
    const tables = 'snapshot' in parsed ? parsed.snapshot.tables : {}
    return { version: entry.version, tables }
  }

  async record(id: string): Promise<CommunityRecord | null> {
    const cached = await this.cachedIndex()
    const index = cached ?? (await this.refreshIndex())
    const entry = index.index.connectors.find((c) => c.id === id)
    if (!entry) return null
    const record = await this.fetchJson(communityKeys(id).record)
    const { parseCommunityRecord } = await loadCommunitySdk()
    const parsed = parseCommunityRecord(record)
    return 'record' in parsed ? parsed.record : null
  }

  async latest(id: string): Promise<CommunityConnector> {
    await this.list()
    return this.connector(id)
  }

  async specAt(id: string, version: string): Promise<unknown> {
    if (!isCommunityId(id) || !CACHE_SAFE_VERSION.test(version)) return undefined
    const cached = await this.cache.readSpec(id, version)
    if (cached !== null) return cached.spec
    let fetched: unknown
    try {
      fetched = await this.fetchJson(communityKeys(id).specAt(version))
    } catch {
      return undefined
    }
    await this.cache.writeSpec(id, version, fetched)
    return fetched
  }

  async keepSpec(id: string, version: string, spec: unknown) {
    if (!isCommunityId(id) || !CACHE_SAFE_VERSION.test(version)) return
    await this.cache.writeSpec(id, version, spec)
  }

  async heldVersions(): Promise<Map<string, string>> {
    const cached = await this.cachedIndex()
    const connectors = cached ? cached.index.connectors : []
    return new Map(connectors.map((entry) => [entry.id, entry.version]))
  }

  private async entry(id: string) {
    const cached = await this.cachedIndex()
    const known = cached?.index.connectors.find((c) => c.id === id)
    if (known) return known
    const listed = await this.list()
    const entry = listed.connectors.find((c) => c.id === id)
    if (!entry) throw new Error(`The community has no connector "${id}"`)
    return entry
  }

  private async refreshIndex() {
    const index = await this.fetchJson(communityKeys('').index)
    const { parseCommunityIndex } = await loadCommunitySdk()
    const parsed = parseCommunityIndex(index)
    if ('problems' in parsed) {
      throw new Error(`The community's index isn't readable: ${parsed.problems[0]?.message}`)
    }
    const connectors = parsed.index.connectors.filter((entry) => isCommunityId(entry.id))
    const cached = { refreshedAt: new Date().toISOString(), index: { connectors } }
    this.index = cached
    await this.cache.writeIndex(cached)
    return cached
  }

  private async cachedIndex() {
    if (this.index) return this.index
    this.index = await this.cache.readIndex()
    return this.index
  }

  private async fetchJson(key: string): Promise<unknown> {
    const response = await this.reach.fetch(`${this.baseUrl}/${key}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`The community answered ${response.status} for ${key}`)
    return response.json()
  }
}

function specMatchesEntry(cached: CachedSpec, publishedAt: string) {
  if (cached.publishedAt !== undefined) return cached.publishedAt === publishedAt
  const publishedMs = Date.parse(publishedAt)
  return cached.mtimeMs !== undefined && !Number.isNaN(publishedMs) && cached.mtimeMs >= publishedMs
}

function unwrapCachedSpec(raw: unknown, mtimeMs?: number): CachedSpec {
  if (
    raw !== null &&
    typeof raw === 'object' &&
    '__publishedAt' in raw &&
    typeof raw.__publishedAt === 'string' &&
    'spec' in raw
  ) {
    return { spec: raw.spec, publishedAt: raw.__publishedAt, mtimeMs }
  }
  return { spec: raw, mtimeMs }
}

function memoryCache(): CommunityCache {
  let index: CachedIndex | null = null
  const specs = new Map<string, CachedSpec>()
  return {
    readIndex: async () => index,
    writeIndex: async (cached) => {
      index = cached
    },
    readSpec: async (id, version) => specs.get(`${id}@${version}`) ?? null,
    writeSpec: async (id, version, spec, publishedAt) => {
      specs.set(`${id}@${version}`, { spec, ...(publishedAt ? { publishedAt } : {}) })
    },
  }
}

function fileCache(dir: string): CommunityCache {
  const indexPath = join(dir, 'index.json')
  const specPath = (id: string, version: string) => join(dir, 'specs', id, `${version}.json`)
  return {
    readIndex: async () => {
      const raw = await readJson(indexPath)
      if (!raw || typeof raw !== 'object' || !('index' in raw) || !('refreshedAt' in raw)) return null
      const { parseCommunityIndex } = await loadCommunitySdk()
      const parsed = parseCommunityIndex(raw.index)
      if ('problems' in parsed || typeof raw.refreshedAt !== 'string') return null
      return { refreshedAt: raw.refreshedAt, index: parsed.index }
    },
    writeIndex: (cached) => writeJsonAtomically(indexPath, cached),
    readSpec: async (id, version) => {
      const path = specPath(id, version)
      const raw = await readJson(path)
      if (raw === undefined) return null
      const info = await stat(path).catch(() => null)
      return unwrapCachedSpec(raw, info?.mtimeMs)
    },
    writeSpec: (id, version, spec, publishedAt) =>
      writeJsonAtomically(specPath(id, version), publishedAt ? { __publishedAt: publishedAt, spec } : spec),
  }
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

async function writeJsonAtomically(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(temp, JSON.stringify(value))
    await rename(temp, path)
  } catch (error: unknown) {
    await rm(temp, { force: true })
    throw error
  }
}
