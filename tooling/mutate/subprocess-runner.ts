import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveGitCommonDir } from '../../scripts/process-utils.ts'
import { testSetupKey } from '../../scripts/test-cache.ts'
import { applyMutant, type Mutant } from './ast.ts'
import type { MutationTarget } from './targets.ts'

export type MutantStage = 'stage1' | 'stage2'

export function sharedTestEnv(cwd: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ETLO_THREADS: '1',
    // Bun: N-API async work (DuckDB queries) uses UV_THREADPOOL_SIZE threads, defaulting to CPU count.
    UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || '8',
  }
  if (env.ETLO_TEST_CONNECTOR_BUNDLE && env.ETLO_TEST_DEMO_WORKSPACE) return env
  const gitCommonDir = resolveGitCommonDir()
  if (!gitCommonDir) return env
  const cacheDir = join(gitCommonDir, 'etlo-test-cache', testSetupKey(cwd))
  const bundlePath = join(cacheDir, 'connector-bundle', 'connector-entry.js')
  const demoDir = join(cacheDir, 'demo-workspace')
  if (existsSync(bundlePath) && existsSync(demoDir)) {
    env.ETLO_TEST_CONNECTOR_BUNDLE = bundlePath
    env.ETLO_TEST_DEMO_WORKSPACE = demoDir
  }
  return env
}

export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  work: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++
      const item = items[index]
      if (item !== undefined) await work(item, index)
    }
  }
  const workerTotal = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(Array.from({ length: workerTotal }, worker))
}

export class SlotPool {
  private available: number
  private readonly waiters: (() => void)[] = []

  constructor(maxSlots: number) {
    this.available = Math.max(1, maxSlots)
  }

  private release(): void {
    const next = this.waiters.shift()
    if (next) {
      next()
      return
    }
    this.available += 1
  }

  tryAcquire(): (() => void) | null {
    if (this.available <= 0) return null
    this.available -= 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.release()
    }
  }

  async acquire(): Promise<() => void> {
    const immediate = this.tryAcquire()
    if (immediate) return immediate
    await new Promise<void>((resolveWait) => {
      this.waiters.push(resolveWait)
    })
    let released = false
    return () => {
      if (released) return
      released = true
      this.release()
    }
  }
}

async function runSubprocessStage(options: {
  targetFile: string
  codePath: string
  tmpDir: string
  testFiles: readonly string[]
  timeoutMs: number
  cwd: string
  preloadPath: string
  testPreloadPath: string
  baseEnv: Record<string, string | undefined>
}): Promise<'pass' | 'fail' | 'timeout'> {
  const proc = Bun.spawn(
    [
      process.execPath,
      'test',
      '--bail=1',
      '--preload',
      options.testPreloadPath,
      '--preload',
      options.preloadPath,
      ...options.testFiles,
    ],
    {
      cwd: options.cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...options.baseEnv,
        TMPDIR: options.tmpDir,
        MUTANT_TARGET_SUFFIX: options.targetFile,
        MUTANT_CODE_PATH: options.codePath,
      },
    },
  )
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill('SIGKILL')
    } catch {
      return
    }
  }, options.timeoutMs)
  const exitCode = await proc.exited
  clearTimeout(timer)
  if (timedOut) return 'timeout'
  return exitCode !== 0 ? 'fail' : 'pass'
}

export interface SubprocessMutantMatch {
  status: 'killed' | 'timeout'
  killedBy: MutantStage
  durationMs: number
}

export async function runSubprocessMutant(options: {
  target: MutationTarget
  sourceText: string
  mutant: Mutant
  safeId: string
  scratchRoot: string
  timeoutMs: number
  cwd: string
  preloadPath: string
  testPreloadPath: string
  baseEnv: Record<string, string | undefined>
}): Promise<SubprocessMutantMatch | null> {
  const startedAt = performance.now()
  const codePath = join(options.scratchRoot, `${options.safeId}.ts`)
  const mutantTmp = join(options.scratchRoot, `tmp-${options.safeId}`)
  mkdirSync(mutantTmp, { recursive: true })
  writeFileSync(codePath, applyMutant(options.sourceText, options.mutant), 'utf8')
  try {
    const stages: readonly { stage: MutantStage; files: readonly string[]; limitMs: number }[] = [
      { stage: 'stage1', files: options.target.stage1, limitMs: options.timeoutMs },
      { stage: 'stage2', files: options.target.stage2, limitMs: options.timeoutMs * 2 },
    ]
    for (const { stage, files, limitMs } of stages) {
      if (files.length === 0) continue
      const outcome = await runSubprocessStage({
        targetFile: options.target.file,
        codePath,
        tmpDir: mutantTmp,
        testFiles: files,
        timeoutMs: limitMs,
        cwd: options.cwd,
        preloadPath: options.preloadPath,
        testPreloadPath: options.testPreloadPath,
        baseEnv: options.baseEnv,
      })
      if (outcome !== 'pass') {
        return {
          status: outcome === 'timeout' ? 'timeout' : 'killed',
          killedBy: stage,
          durationMs: Math.round(performance.now() - startedAt),
        }
      }
    }
    return null
  } finally {
    try {
      unlinkSync(codePath)
    } catch {
      // Node: temp file may already be gone.
    }
    rmSync(mutantTmp, { recursive: true, force: true })
  }
}
