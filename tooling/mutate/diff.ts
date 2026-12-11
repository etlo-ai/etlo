import type { LineRange } from './ast.ts'

export interface ChangedFileLines {
  file: string
  ranges: LineRange[]
}

const HIGH_STAKES_PREFIXES = [
  'packages/engine/src/auth/',
  'packages/engine/src/http/',
  'packages/engine/src/mcp/',
  'packages/engine/src/sync/',
  'packages/connector-sdk/src/declarative/zip-',
]

const HIGH_STAKES_FILES = new Set([
  'apps/desktop/electron/startup.ts',
  'packages/engine/src/shared/net.ts',
  'packages/connector-sdk/src/network.ts',
  'packages/connector-sdk/src/redact.ts',
  'packages/connector-sdk/src/declarative/expressions.ts',
  'packages/connector-sdk/src/declarative/expression-limits.ts',
])

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/

export function normalizeRepoPath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '')
}

function isProductionTsFile(path: string): boolean {
  if (!path.endsWith('.ts') && !path.endsWith('.tsx')) return false
  if (path.endsWith('.d.ts') || path.endsWith('.test.ts') || path.endsWith('.test.tsx')) return false
  if (path.endsWith('-fixtures.ts')) return false
  return !path.startsWith('packages/engine/src/auth/migrations/')
}

export function isHighStakesPath(path: string): boolean {
  const normalized = normalizeRepoPath(path)
  if (!isProductionTsFile(normalized)) return false
  if (HIGH_STAKES_FILES.has(normalized)) return true
  return HIGH_STAKES_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  if (ranges.length <= 1) return [...ranges]
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)
  const merged: LineRange[] = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last && range.startLine <= last.endLine + 1) {
      last.endLine = Math.max(last.endLine, range.endLine)
    } else {
      merged.push({ startLine: range.startLine, endLine: range.endLine })
    }
  }
  return merged
}

function parseHunkRange(line: string): LineRange | null {
  const match = HUNK_HEADER.exec(line)
  if (!match) return null
  const startLine = Number(match[1])
  const count = match[2] === undefined ? 1 : Number(match[2])
  if (!Number.isInteger(startLine) || !Number.isInteger(count) || count <= 0) return null
  return { startLine, endLine: startLine + count - 1 }
}

export function parseUnifiedDiff(diffText: string): ChangedFileLines[] {
  const byFile = new Map<string, LineRange[]>()
  let currentFile: string | null = null

  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim()
      currentFile = target.startsWith('b/') ? normalizeRepoPath(target.slice(2)) : null
      continue
    }
    if (!currentFile || !line.startsWith('@@ ')) continue
    const range = parseHunkRange(line)
    if (!range) continue
    const existing = byFile.get(currentFile)
    if (existing) existing.push(range)
    else byFile.set(currentFile, [range])
  }

  return [...byFile.entries()].map(([file, ranges]) => ({ file, ranges: mergeRanges(ranges) }))
}

export function filterHighStakesChanges(changes: readonly ChangedFileLines[]): ChangedFileLines[] {
  return changes.filter((entry) => entry.ranges.length > 0 && isHighStakesPath(entry.file))
}

function runGit(args: readonly string[], cwd: string): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' })
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  }
}

function resolveDiffTarget(baseRef: string, cwd: string): string {
  const mergeBase = runGit(['merge-base', baseRef, 'HEAD'], cwd)
  if (mergeBase.exitCode === 0) {
    const sha = mergeBase.stdout.trim()
    if (sha) return sha
  }
  if (baseRef === 'origin/main') {
    const fallback = runGit(['merge-base', 'main', 'HEAD'], cwd)
    if (fallback.exitCode === 0) {
      const sha = fallback.stdout.trim()
      if (sha) return sha
    }
  }
  throw new Error(
    `Could not resolve git merge-base for '${baseRef}' and HEAD. ` +
      `Fetch '${baseRef}' (e.g. git fetch origin main) or pass --base=<ref>.`,
  )
}

export function getChangedHighStakesFiles(baseRef: string, cwd: string): ChangedFileLines[] {
  const mergeBase = resolveDiffTarget(baseRef, cwd)
  const diff = runGit(['diff', '--unified=0', '--no-color', '--diff-filter=AMR', mergeBase], cwd)
  if (diff.exitCode !== 0) {
    throw new Error(`git diff against '${baseRef}' failed: ${diff.stderr.trim() || `exit ${diff.exitCode}`}`)
  }
  return filterHighStakesChanges(parseUnifiedDiff(diff.stdout))
}
