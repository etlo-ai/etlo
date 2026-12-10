import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { applyMutant, type Mutant } from './ast.ts'
import type { MutationTarget, TargetGroup } from './targets.ts'

type MutantOutcome = 'killed' | 'survived' | 'timeout'
type MutantStage = 'stage1' | 'stage2'

interface MutantExecutionResult {
  mutant: Mutant
  status: MutantOutcome
  killedBy: MutantStage | null
  durationMs: number
  failureSummary: string
}

export interface FileMutationSummary {
  file: string
  group: TargetGroup
  total: number
  ignored: number
  killed: number
  killedStage1: number
  killedStage2: number
  survived: number
  timeout: number
  scorePct: number
  wallMs: number
  stage1Tests: readonly string[]
  stage2Tests: readonly string[]
  survivors: readonly Mutant[]
}

export interface RunFileMutationsOptions {
  target: MutationTarget
  mutants: readonly Mutant[]
  ignoredCount: number
  sourceText: string
  concurrency: number
  timeoutMs: number
  cwd: string
  preloadPath: string
}

interface TestStageOutcome {
  status: 'pass' | 'fail' | 'timeout'
  summary: string
}

export const DEFAULT_PRELOAD_PATH = resolve(import.meta.dir, 'preload.ts')

function extractFailureSummary(output: string): string {
  return output
    .split('\n')
    .filter(
      (line) =>
        line.includes('(fail)') ||
        line.includes('error:') ||
        line.includes('Expected:') ||
        line.includes('Received:'),
    )
    .slice(0, 4)
    .join(' | ')
    .slice(0, 240)
}

async function runTestsForMutant(options: {
  targetSuffix: string
  codePath: string
  tmpDir: string
  testFiles: readonly string[]
  timeoutMs: number
  cwd: string
  preloadPath: string
}): Promise<TestStageOutcome> {
  const proc = Bun.spawn(
    [process.execPath, 'test', '--bail=1', '--preload', options.preloadPath, ...options.testFiles],
    {
      cwd: options.cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        TMPDIR: options.tmpDir,
        ETLO_THREADS: '1',
        // Bun: N-API async work (DuckDB queries) uses UV_THREADPOOL_SIZE threads, defaulting to CPU count.
        UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || '8',
        MUTANT_TARGET_SUFFIX: options.targetSuffix,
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

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)

  if (timedOut) return { status: 'timeout', summary: `Timed out after ${options.timeoutMs}ms` }
  if (exitCode !== 0) return { status: 'fail', summary: extractFailureSummary(`${stderr}\n${stdout}`) }
  return { status: 'pass', summary: '' }
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length })
  let next = 0
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++
      const item = items[index]
      if (item !== undefined) results[index] = await work(item)
    }
  }
  const workerTotal = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(Array.from({ length: workerTotal }, worker))
  return results
}

function stageOutcomeToResult(
  mutant: Mutant,
  stage: MutantStage,
  outcome: TestStageOutcome,
  startedAt: number,
): MutantExecutionResult {
  const durationMs = Math.round(performance.now() - startedAt)
  return {
    mutant,
    status: outcome.status === 'timeout' ? 'timeout' : 'killed',
    killedBy: stage,
    durationMs,
    failureSummary: outcome.summary,
  }
}

function cleanupMutantScratch(codePath: string, mutantTmp: string): void {
  try {
    unlinkSync(codePath)
  } catch {
    // Node: temp file may already be gone after a crash or interruption.
  }
  try {
    rmSync(mutantTmp, { recursive: true, force: true })
  } catch {
    // Node: temp directory may already be gone after a crash or interruption.
  }
}

async function executeSingleMutant(
  mutant: Mutant,
  scratchRoot: string,
  options: RunFileMutationsOptions,
): Promise<MutantExecutionResult> {
  const startedAt = performance.now()
  if (options.target.stage1.length === 0 && options.target.stage2.length === 0) {
    return { mutant, status: 'survived', killedBy: null, durationMs: 0, failureSummary: '' }
  }

  const safeId = mutant.id.replace(/[^a-zA-Z0-9_-]/g, '_')
  const codePath = join(scratchRoot, `${safeId}.ts`)
  const mutantTmp = join(scratchRoot, `tmp-${safeId}`)
  mkdirSync(mutantTmp, { recursive: true })
  writeFileSync(codePath, applyMutant(options.sourceText, mutant), 'utf8')

  try {
    if (options.target.stage1.length > 0) {
      const stage1 = await runTestsForMutant({
        targetSuffix: options.target.file,
        codePath,
        tmpDir: mutantTmp,
        testFiles: options.target.stage1,
        timeoutMs: options.timeoutMs,
        cwd: options.cwd,
        preloadPath: options.preloadPath,
      })
      if (stage1.status !== 'pass') return stageOutcomeToResult(mutant, 'stage1', stage1, startedAt)
    }

    if (options.target.stage2.length > 0) {
      const stage2 = await runTestsForMutant({
        targetSuffix: options.target.file,
        codePath,
        tmpDir: mutantTmp,
        testFiles: options.target.stage2,
        timeoutMs: options.timeoutMs * 2,
        cwd: options.cwd,
        preloadPath: options.preloadPath,
      })
      if (stage2.status !== 'pass') return stageOutcomeToResult(mutant, 'stage2', stage2, startedAt)
    }

    return {
      mutant,
      status: 'survived',
      killedBy: null,
      durationMs: Math.round(performance.now() - startedAt),
      failureSummary: '',
    }
  } finally {
    cleanupMutantScratch(codePath, mutantTmp)
  }
}

function summarizeResults(
  options: RunFileMutationsOptions,
  results: readonly MutantExecutionResult[],
  wallMs: number,
): FileMutationSummary {
  const killedStage1 = results.filter(
    (entry) => entry.status === 'killed' && entry.killedBy === 'stage1',
  ).length
  const killedStage2 = results.filter(
    (entry) => entry.status === 'killed' && entry.killedBy === 'stage2',
  ).length
  const killed = killedStage1 + killedStage2
  const timeout = results.filter((entry) => entry.status === 'timeout').length
  const survivors = results.filter((entry) => entry.status === 'survived').map((entry) => entry.mutant)
  const total = options.mutants.length
  const scorePct = total > 0 ? Math.round(((killed + timeout) / total) * 1000) / 10 : 100

  return {
    file: options.target.file,
    group: options.target.group,
    total,
    ignored: options.ignoredCount,
    killed,
    killedStage1,
    killedStage2,
    survived: survivors.length,
    timeout,
    scorePct,
    wallMs,
    stage1Tests: options.target.stage1,
    stage2Tests: options.target.stage2,
    survivors,
  }
}

export async function runFileMutations(options: RunFileMutationsOptions): Promise<FileMutationSummary> {
  const startedAt = performance.now()
  if (options.mutants.length === 0) return summarizeResults(options, [], 0)

  const scratchRoot = mkdtempSync(join(tmpdir(), 'etlo-mutate-'))
  try {
    const results = await runPool(options.mutants, options.concurrency, (mutant) =>
      executeSingleMutant(mutant, scratchRoot, options),
    )
    return summarizeResults(options, results, Math.round(performance.now() - startedAt))
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true })
  }
}
