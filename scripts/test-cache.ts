import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs'
import { join, relative } from 'node:path'

const MAX_CACHED_KEYS = 6
const STALE_TEMP_MS = 60 * 60 * 1000
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git'])

function isCacheInput(name: string) {
  if (name.endsWith('.test.ts') || name.endsWith('.test.tsx')) return false
  return name.endsWith('.ts') || name.endsWith('.json') || name.endsWith('.sql')
}

function hashTree(root: string, dir: string, hasher: Bun.CryptoHasher) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) hashTree(root, path, hasher)
    } else if (entry.isFile() && isCacheInput(entry.name)) {
      hasher.update(`${relative(root, path)}\0`)
      hasher.update(readFileSync(path))
    }
  }
}

export function testSetupKey(root: string, today = new Date().toISOString().slice(0, 10)): string {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(`${Bun.version}\0${today}\0`)
  for (const file of ['package.json', 'bun.lock']) {
    const path = join(root, file)
    if (existsSync(path)) hasher.update(readFileSync(path))
  }
  const packagesDir = join(root, 'packages')
  if (existsSync(packagesDir)) hashTree(root, packagesDir, hasher)
  return hasher.digest('hex').slice(0, 20)
}

export interface CachedSetupPaths {
  bundlePath: string
  demoDir: string
}

function pruneOldCaches(cacheRoot: string, keepKey: string) {
  try {
    const now = Date.now()
    const entries = readdirSync(cacheRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    const finished: { name: string; mtimeMs: number }[] = []
    for (const entry of entries) {
      const full = join(cacheRoot, entry.name)
      const mtimeMs = statSync(full).mtimeMs
      if (entry.name.startsWith('.tmp-')) {
        if (now - mtimeMs > STALE_TEMP_MS) rmSync(full, { recursive: true, force: true })
        continue
      }
      finished.push({ name: entry.name, mtimeMs })
    }
    finished.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const keep = new Set([keepKey, ...finished.slice(0, MAX_CACHED_KEYS).map((entry) => entry.name)])
    for (const entry of finished) {
      if (!keep.has(entry.name)) rmSync(join(cacheRoot, entry.name), { recursive: true, force: true })
    }
  } catch {
    return
  }
}

function touchCacheEntry(dir: string) {
  const now = new Date()
  try {
    utimesSync(dir, now, now)
  } catch {
    return
  }
}

export async function getOrBuildTestSetup(
  cacheRoot: string,
  key: string,
  build: (dir: string) => Promise<void>,
): Promise<CachedSetupPaths> {
  const target = join(cacheRoot, key)
  const pathsFor = (dir: string): CachedSetupPaths => ({
    bundlePath: join(dir, 'connector-bundle', 'connector-entry.js'),
    demoDir: join(dir, 'demo-workspace'),
  })
  const cached = pathsFor(target)
  if (existsSync(cached.bundlePath) && existsSync(cached.demoDir)) {
    touchCacheEntry(target)
    return cached
  }
  mkdirSync(cacheRoot, { recursive: true })
  const staging = join(cacheRoot, `.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`)
  mkdirSync(staging, { recursive: true })
  try {
    await build(staging)
    try {
      renameSync(staging, target)
    } catch {
      rmSync(staging, { recursive: true, force: true })
    }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
  pruneOldCaches(cacheRoot, key)
  return pathsFor(target)
}
