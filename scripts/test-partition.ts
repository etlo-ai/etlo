import { readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export interface PartitionSpec {
  index: number
  total: number
}

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git'])
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const IGNORE_FLAG = '--path-ignore-patterns='
const PARTITION_FLAG = '--partition='

export function parsePartitionSpec(raw: string): PartitionSpec {
  const match = /^(\d+)\/(\d+)$/.exec(raw)
  if (!match) {
    throw new Error(`Invalid --partition value "${raw}"; expected <index>/<total> (for example 1/4).`)
  }
  const index = Number(match[1])
  const total = Number(match[2])
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid --partition value "${raw}"; index must be between 1 and total.`)
  }
  return { index, total }
}

function normalizePosix(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '')
}

function walkTests(dir: string, cwd: string, found: Set<string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkTests(full, cwd, found)
    } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
      found.add(normalizePosix(relative(cwd, full)))
    }
  }
}

function matchesAny(path: string, globs: readonly Bun.Glob[]): boolean {
  for (const glob of globs) {
    if (glob.match(path)) return true
  }
  return false
}

export function discoverTestFiles(
  targets: readonly string[],
  ignorePatterns: readonly string[],
  cwd: string,
): string[] {
  const found = new Set<string>()
  for (const target of targets) {
    const abs = resolve(cwd, target)
    const stat = statSync(abs)
    if (stat.isFile()) {
      found.add(normalizePosix(relative(cwd, abs)))
    } else if (stat.isDirectory()) {
      walkTests(abs, cwd, found)
    }
  }
  const globs = ignorePatterns.map((pattern) => new Bun.Glob(pattern))
  return [...found].filter((path) => !matchesAny(path, globs)).sort()
}

function estimateWeight(file: string, sizeBytes: number): number {
  const base = Math.max(1, sizeBytes)
  if (file.includes('.pbt.test.') || file.includes('.formal.test.')) return base * 4
  if (
    file.startsWith('packages/engine/src/agent/') ||
    file.startsWith('packages/engine/src/connector-process/')
  ) {
    return base * 2
  }
  if (file.startsWith('packages/engine/src/sync/') || file.startsWith('packages/engine/src/security/')) {
    return base * 1.5
  }
  return base
}

export function selectPartition(
  files: readonly string[],
  spec: PartitionSpec,
  weightOf: (file: string) => number,
): string[] {
  const weighted = files
    .map((file) => ({ file, weight: weightOf(file) }))
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file))
  const buckets = Array.from({ length: spec.total }, () => ({ load: 0, files: [] as string[] }))
  for (const item of weighted) {
    let lightest = buckets[0]
    if (!lightest) break
    for (const bucket of buckets) {
      if (bucket.load < lightest.load) lightest = bucket
    }
    lightest.load += item.weight
    lightest.files.push(item.file)
  }
  return (buckets[spec.index - 1]?.files ?? []).sort()
}

export function applyPartitionArgs(args: readonly string[], cwd: string): string[] {
  const partitionArg = args.find((arg) => arg.startsWith(PARTITION_FLAG))
  if (!partitionArg) return [...args]
  const spec = parsePartitionSpec(partitionArg.slice(PARTITION_FLAG.length))
  const remainingFlags: string[] = []
  const ignorePatterns: string[] = []
  const targets: string[] = []
  for (const arg of args) {
    if (arg.startsWith(PARTITION_FLAG)) continue
    if (arg.startsWith(IGNORE_FLAG)) {
      ignorePatterns.push(arg.slice(IGNORE_FLAG.length))
      remainingFlags.push(arg)
    } else if (arg.startsWith('-')) {
      remainingFlags.push(arg)
    } else {
      targets.push(arg)
    }
  }
  const discovered = discoverTestFiles(targets, ignorePatterns, cwd)
  const selected = selectPartition(discovered, spec, (file) =>
    estimateWeight(file, statSync(resolve(cwd, file)).size),
  )
  if (selected.length === 0) return ['--pass-with-no-tests', ...remainingFlags]
  return [...remainingFlags, ...selected]
}
