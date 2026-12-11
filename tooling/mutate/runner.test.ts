import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateMutants } from './ast.ts'
import { parseCliArgs } from './cli.ts'
import { DEFAULT_PRELOAD_PATH, runFileMutations } from './runner.ts'
import type { MutationTarget } from './targets.ts'

const createdDirs: string[] = []

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeFixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'etlo-mutate-runner-test-'))
  createdDirs.push(dir)
  return dir
}

describe('in-memory Bun.plugin mutation runner', () => {
  test('intercepts modules in memory without modifying disk and separates Stage-1 kills, Stage-2 kills, and survivors', async () => {
    const dir = makeFixtureDir()
    const targetPath = join(dir, 'policy.ts')
    const stage1Path = join(dir, 'stage1.test.ts')
    const stage2Path = join(dir, 'stage2.test.ts')

    const sourceText = [
      'export function withinLimit(count: number, limit: number): boolean {',
      '  return count <= limit',
      '}',
      'export function isAdmin(role: string): boolean {',
      '  return role === "admin"',
      '}',
      'export function untestedLabel(flag: boolean): number {',
      '  return flag ? 1 : 2',
      '}',
    ].join('\n')

    writeFileSync(targetPath, sourceText, 'utf8')
    writeFileSync(
      stage1Path,
      [
        "import { expect, test } from 'bun:test'",
        "import { withinLimit } from './policy.ts'",
        "test('boundary is enforced', () => {",
        '  expect(withinLimit(5, 5)).toBe(true)',
        '  expect(withinLimit(6, 5)).toBe(false)',
        '})',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      stage2Path,
      [
        "import { expect, test } from 'bun:test'",
        "import { isAdmin } from './policy.ts'",
        "test('admin role is checked', () => {",
        "  expect(isAdmin('admin')).toBe(true)",
        "  expect(isAdmin('viewer')).toBe(false)",
        '})',
      ].join('\n'),
      'utf8',
    )

    const beforeMtime = statSync(targetPath).mtimeMs
    const mutants = generateMutants({
      file: 'policy.ts',
      sourceText,
      lineRanges: null,
      includeSqlDurability: false,
    })
    const target: MutationTarget = {
      file: 'policy.ts',
      group: 'custom',
      stage1: [stage1Path],
      stage2: [stage2Path],
      includeSqlDurability: false,
    }

    const summary = await runFileMutations({
      target,
      mutants,
      ignoredCount: 0,
      sourceText,
      concurrency: 2,
      timeoutMs: 10_000,
      cwd: dir,
      preloadPath: DEFAULT_PRELOAD_PATH,
    })

    expect(readFileSync(targetPath, 'utf8')).toBe(sourceText)
    expect(statSync(targetPath).mtimeMs).toBe(beforeMtime)
    expect(summary.total).toBe(4)
    expect(summary.killedStage1).toBe(1)
    expect(summary.killedStage2).toBe(1)
    expect(summary.survived).toBe(2)
    expect(summary.timeout).toBe(0)
    expect(summary.scorePct).toBe(50)
    expect(summary.survivors.map((mutant) => mutant.kind).sort()).toEqual(['ternary-false', 'ternary-true'])
  })

  test('kills hung mutants cleanly on per-mutant timeout', async () => {
    const dir = makeFixtureDir()
    const targetPath = join(dir, 'spin.ts')
    const testPath = join(dir, 'spin.test.ts')

    const sourceText = [
      'export function finish(step: number): number {',
      '  let n = step',
      '  while (n > 0) {',
      '    n = n - 1',
      '  }',
      '  return n',
      '}',
    ].join('\n')

    writeFileSync(targetPath, sourceText, 'utf8')
    writeFileSync(
      testPath,
      [
        "import { expect, test } from 'bun:test'",
        "import { finish } from './spin.ts'",
        "test('terminates at 0', () => {",
        '  expect(finish(2)).toBe(0)',
        '})',
      ].join('\n'),
      'utf8',
    )

    const allMutants = generateMutants({
      file: 'spin.ts',
      sourceText,
      lineRanges: null,
      includeSqlDurability: false,
    })
    const infiniteMutant = allMutants.filter((m) => m.kind === 'arithmetic' && m.original === '-')
    expect(infiniteMutant).toHaveLength(1)

    const summary = await runFileMutations({
      target: {
        file: 'spin.ts',
        group: 'custom',
        stage1: [testPath],
        stage2: [],
        includeSqlDurability: false,
      },
      mutants: infiniteMutant,
      ignoredCount: 0,
      sourceText,
      concurrency: 1,
      timeoutMs: 1_000,
      cwd: dir,
      preloadPath: DEFAULT_PRELOAD_PATH,
    })

    expect(summary.timeout).toBe(1)
    expect(summary.survived).toBe(0)
    expect(summary.scorePct).toBe(100)
  })

  test('refuses to score mutants when an unmutated baseline test fails', async () => {
    const dir = makeFixtureDir()
    const targetPath = join(dir, 'calc.ts')
    const brokenTestPath = join(dir, 'broken.test.ts')
    const sourceText = 'export function add(a: number, b: number) { return a + b }\n'
    writeFileSync(targetPath, sourceText, 'utf8')
    writeFileSync(
      brokenTestPath,
      [
        "import { expect, test } from 'bun:test'",
        "import { add } from './calc.ts'",
        "test('broken baseline', () => { expect(add(1, 1)).toBe(999) })",
      ].join('\n'),
      'utf8',
    )
    const mutants = generateMutants({
      file: 'calc.ts',
      sourceText,
      lineRanges: null,
      includeSqlDurability: false,
    })

    await expect(
      runFileMutations({
        target: {
          file: 'calc.ts',
          group: 'custom',
          stage1: [brokenTestPath],
          stage2: [],
          includeSqlDurability: false,
        },
        mutants,
        ignoredCount: 0,
        sourceText,
        concurrency: 1,
        timeoutMs: 5_000,
        cwd: dir,
        preloadPath: DEFAULT_PRELOAD_PATH,
      }),
    ).rejects.toThrow(/Unmutated baseline test\(s\) failed/)
  })

  test('parses CLI flags and validates invalid options', () => {
    const parsed = parseCliArgs([
      '--changed',
      '--base=origin/release',
      '--ratchet',
      '--dry-run',
      '--jobs=4',
      '--timeout=20000',
      '--json=out.json',
    ])
    expect(parsed).toEqual({
      mode: 'changed',
      baseRef: 'origin/release',
      ratchet: true,
      strict: false,
      dryRun: true,
      group: null,
      concurrency: 4,
      timeoutMs: 20_000,
      jsonOut: 'out.json',
      files: [],
      help: false,
    })

    expect(parseCliArgs(['--changed', '--strict']).strict).toBe(true)

    const targeted = parseCliArgs(['packages/engine/src/sync/source-state.ts'])
    expect(targeted.mode).toBe('files')
    expect(targeted.files).toEqual(['packages/engine/src/sync/source-state.ts'])

    expect(() => parseCliArgs(['--jobs=0'])).toThrow(/whole number >= 1/)
    expect(() => parseCliArgs(['--group=unknown'])).toThrow(/"security" or "sync"/)
    expect(() => parseCliArgs(['--bogus'])).toThrow(/Unknown option/)
  })
})
