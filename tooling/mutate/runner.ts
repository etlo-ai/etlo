import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Mutant } from './ast.ts'
import { compileSchemata } from './schemata.ts'
import {
  runPool,
  runSubprocessMutant,
  sharedTestEnv,
  SlotPool,
  type MutantStage,
} from './subprocess-runner.ts'
import type { MutationTarget, TargetGroup } from './targets.ts'
import { BaselineTestError, PersistentSchemataWorker, type WorkerReadyMessage } from './worker-client.ts'

type MutantOutcome = 'killed' | 'survived' | 'timeout'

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

interface PlannedMutationEntry {
  target: MutationTarget
  mutants: readonly Mutant[]
  ignoredCount: number
  sourceText: string
}

export interface RunMutationPlanOptions {
  entries: readonly PlannedMutationEntry[]
  concurrency: number
  timeoutMs: number
  cwd: string
  preloadPath: string
  testPreloadPath?: string
  onFileComplete?: (summary: FileMutationSummary) => void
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
  testPreloadPath?: string
}

interface StageProbe {
  readonly testFile: string
  readonly stage: MutantStage
  readonly ready: WorkerReadyMessage
  readonly byMutant: Map<number, { idx: number; ms: number }[]>
  readonly worker: PersistentSchemataWorker
}

interface TargetPlanState {
  readonly entryIndex: number
  readonly entry: PlannedMutationEntry
  readonly schemataPath: string
  readonly stageEntries: { testFile: string; stage: MutantStage }[]
  readonly fallbackNums: Set<number>
  readonly verifySurvivedNums: Set<number>
  readonly results: MutantExecutionResult[]
  readonly probes: (StageProbe | undefined)[]
  estimatedWorkMs: number
}

interface StageTodoItem {
  num: number
  covering: { idx: number; ms: number }[]
  sumMs: number
}

const MIN_ADAPTIVE_TIMEOUT_MS = 3_000
const ADAPTIVE_TIMEOUT_MULTIPLIER = 15

export const DEFAULT_PRELOAD_PATH = resolve(import.meta.dir, 'preload.ts')
const DEFAULT_TEST_PRELOAD_PATH = resolve(import.meta.dir, '../../scripts/test-preload.ts')

function buildStageEntries(target: MutationTarget): { testFile: string; stage: MutantStage }[] {
  const seen = new Set<string>()
  const out: { testFile: string; stage: MutantStage }[] = []
  for (const testFile of target.stage1) {
    if (seen.has(testFile)) continue
    seen.add(testFile)
    out.push({ testFile, stage: 'stage1' })
  }
  for (const testFile of target.stage2) {
    if (seen.has(testFile)) continue
    seen.add(testFile)
    out.push({ testFile, stage: 'stage2' })
  }
  return out
}

function indexCoverage(ready: WorkerReadyMessage): Map<number, { idx: number; ms: number }[]> {
  const byMutant = new Map<number, { idx: number; ms: number }[]>()
  for (const testInfo of ready.tests) {
    for (const num of testInfo.hits) {
      const list = byMutant.get(num)
      if (list) list.push({ idx: testInfo.idx, ms: testInfo.ms })
      else byMutant.set(num, [{ idx: testInfo.idx, ms: testInfo.ms }])
    }
  }
  for (const list of byMutant.values()) list.sort((a, b) => a.ms - b.ms)
  return byMutant
}

function desiredWorkersFor(
  todoCount: number,
  totalEstMs: number,
  concurrency: number,
  activeTargets: number,
): number {
  const fairCap =
    activeTargets > 1 ? Math.max(2, Math.ceil(concurrency / Math.min(3, activeTargets))) : concurrency
  const maxWorkers = Math.max(1, Math.min(todoCount, fairCap))
  if (totalEstMs > 12_000 || todoCount >= 80) return maxWorkers
  if (totalEstMs > 5_000 || todoCount >= 50) return Math.min(maxWorkers, 8)
  if (totalEstMs > 1_500 || todoCount >= 30) return Math.min(maxWorkers, 6)
  if (totalEstMs > 400) return Math.min(maxWorkers, 4)
  if (totalEstMs > 100) return Math.min(maxWorkers, 2)
  return 1
}

function prioritizeCoveringTests(
  covering: readonly { idx: number; ms: number }[],
  killCounts: ReadonlyMap<number, number>,
): number[] {
  if (killCounts.size === 0 || covering.length <= 1) return covering.map((item) => item.idx)
  return [...covering]
    .sort((a, b) => {
      const scoreA = ((killCounts.get(a.idx) ?? 0) + 0.25) / (a.ms + 5)
      const scoreB = ((killCounts.get(b.idx) ?? 0) + 0.25) / (b.ms + 5)
      return scoreB - scoreA
    })
    .map((item) => item.idx)
}

function collectStageTodo(state: TargetPlanState, probe: StageProbe): StageTodoItem[] {
  const todo: StageTodoItem[] = []
  for (let num = 1; num <= state.entry.mutants.length; num++) {
    const current = state.results[num - 1]
    if (!current || current.status !== 'survived' || state.fallbackNums.has(num)) continue
    const covering = probe.byMutant.get(num)
    if (!covering || covering.length === 0) continue
    todo.push({ num, covering, sumMs: covering.reduce((sum, item) => sum + item.ms, 0) })
  }
  todo.sort((a, b) => b.sumMs - a.sumMs)
  return todo
}

async function spawnStageWorkers(options: {
  state: TargetPlanState
  probe: StageProbe
  probeIndex: number
  desiredExtras: number
  scratchRoot: string
  baseEnv: Record<string, string | undefined>
  cwd: string
  slotPool: SlotPool
}): Promise<{ worker: PersistentSchemataWorker; release?: () => void }[]> {
  const extraReleases: (() => void)[] = []
  for (let i = 0; i < options.desiredExtras; i++) {
    const release = options.slotPool.tryAcquire()
    if (!release) break
    extraReleases.push(release)
  }
  const workers: { worker: PersistentSchemataWorker; release?: () => void }[] = [
    { worker: options.probe.worker },
  ]
  if (extraReleases.length === 0) return workers
  const extras = await Promise.all(
    extraReleases.map(async (release, slotIndex) => {
      const extra = new PersistentSchemataWorker({
        targetFile: options.state.entry.target.file,
        schemataPath: options.state.schemataPath,
        testFile: options.probe.testFile,
        mutantCount: options.state.entry.mutants.length,
        cwd: options.cwd,
        scratchRoot: options.scratchRoot,
        workerId: `${options.state.entryIndex}-${options.probeIndex}-w${slotIndex + 1}`,
        baseEnv: options.baseEnv,
        skipBaseline: true,
      })
      try {
        await extra.start()
        return { worker: extra, release }
      } catch (err) {
        release()
        throw err
      }
    }),
  )
  workers.push(...extras)
  return workers
}

async function runProbeStage(
  state: TargetPlanState,
  probe: StageProbe,
  probeIndex: number,
  scratchRoot: string,
  baseEnv: Record<string, string | undefined>,
  options: RunMutationPlanOptions,
  slotPool: SlotPool,
  getRemainingTargets: () => number,
): Promise<void> {
  const todo = collectStageTodo(state, probe)
  if (todo.length === 0) {
    await probe.worker.close()
    return
  }
  const totalEstMs = todo.reduce((sum, item) => sum + item.sumMs, 0)
  const desiredExtras =
    desiredWorkersFor(todo.length, totalEstMs, options.concurrency, getRemainingTargets()) - 1
  const workers = await spawnStageWorkers({
    state,
    probe,
    probeIndex,
    desiredExtras,
    scratchRoot,
    baseEnv,
    cwd: options.cwd,
    slotPool,
  })
  const killCounts = new Map<number, number>()
  let next = 0
  await Promise.all(
    workers.map(async ({ worker, release }) => {
      try {
        while (next < todo.length) {
          const item = todo[next++]
          const mutant = item ? state.entry.mutants[item.num - 1] : undefined
          if (!item || !mutant) continue
          const limitMs = Math.min(
            options.timeoutMs,
            Math.max(MIN_ADAPTIVE_TIMEOUT_MS, item.sumMs * ADAPTIVE_TIMEOUT_MULTIPLIER),
          )
          const startedAt = performance.now()
          const verdict = await worker.runMutant(
            item.num,
            prioritizeCoveringTests(item.covering, killCounts),
            limitMs,
          )
          if (verdict.killedByTest >= 0) {
            killCounts.set(verdict.killedByTest, (killCounts.get(verdict.killedByTest) ?? 0) + 1)
          }
          if (verdict.status !== 'survived') {
            state.results[item.num - 1] = {
              mutant,
              status: verdict.status,
              killedBy: probe.stage,
              durationMs: Math.round(performance.now() - startedAt),
              failureSummary: '',
            }
          }
        }
      } finally {
        await worker.close()
        release?.()
      }
    }),
  )
}

function summarizeResults(
  entry: PlannedMutationEntry,
  results: readonly MutantExecutionResult[],
  wallMs: number,
): FileMutationSummary {
  const killedStage1 = results.filter((item) => item.status === 'killed' && item.killedBy === 'stage1').length
  const killedStage2 = results.filter((item) => item.status === 'killed' && item.killedBy === 'stage2').length
  const killed = killedStage1 + killedStage2
  const timeout = results.filter((item) => item.status === 'timeout').length
  const survivors = results.filter((item) => item.status === 'survived').map((item) => item.mutant)
  const total = entry.mutants.length
  const scorePct = total > 0 ? Math.round(((killed + timeout) / total) * 1000) / 10 : 100

  return {
    file: entry.target.file,
    group: entry.target.group,
    total,
    ignored: entry.ignoredCount,
    killed,
    killedStage1,
    killedStage2,
    survived: survivors.length,
    timeout,
    scorePct,
    wallMs,
    stage1Tests: entry.target.stage1,
    stage2Tests: entry.target.stage2,
    survivors,
  }
}

function createTargetStates(
  entries: readonly PlannedMutationEntry[],
  scratchRoot: string,
): TargetPlanState[] {
  return entries.map((entry, entryIndex) => {
    const compiled = compileSchemata(entry.target.file, entry.sourceText, entry.mutants)
    const schemataPath = join(scratchRoot, `sch-${entryIndex}.ts`)
    writeFileSync(schemataPath, compiled.code, 'utf8')
    const results: MutantExecutionResult[] = entry.mutants.map((mutant) => ({
      mutant,
      status: 'survived',
      killedBy: null,
      durationMs: 0,
      failureSummary: '',
    }))
    return {
      entryIndex,
      entry,
      schemataPath,
      stageEntries: entry.mutants.length > 0 ? buildStageEntries(entry.target) : [],
      fallbackNums: new Set(compiled.fallbackNums),
      verifySurvivedNums: new Set<number>(),
      results,
      probes: [],
      estimatedWorkMs: 0,
    }
  })
}

async function bootSingleProbe(
  state: TargetPlanState,
  stageEntry: { testFile: string; stage: MutantStage },
  stageIndex: number,
  workerSuffix: string,
  scratchRoot: string,
  baseEnv: Record<string, string | undefined>,
  options: RunMutationPlanOptions,
): Promise<void> {
  const worker = new PersistentSchemataWorker({
    targetFile: state.entry.target.file,
    schemataPath: state.schemataPath,
    testFile: stageEntry.testFile,
    mutantCount: state.entry.mutants.length,
    cwd: options.cwd,
    scratchRoot,
    workerId: `${state.entryIndex}-${stageIndex}-${workerSuffix}`,
    baseEnv,
  })
  const ready = await worker.start(Math.max(options.timeoutMs * 2, 30_000))
  for (const num of ready.importTimeIds) state.verifySurvivedNums.add(num)
  for (const num of ready.beforeAllIds) state.verifySurvivedNums.add(num)
  const byMutant = indexCoverage(ready)
  for (const list of byMutant.values()) {
    state.estimatedWorkMs += list.reduce((sum, item) => sum + item.ms, 0)
  }
  state.probes[stageIndex] = {
    testFile: stageEntry.testFile,
    stage: stageEntry.stage,
    ready,
    byMutant,
    worker,
  }
}

async function bootAllProbes(
  states: readonly TargetPlanState[],
  scratchRoot: string,
  baseEnv: Record<string, string | undefined>,
  options: RunMutationPlanOptions,
): Promise<void> {
  const probeJobs = states.flatMap((state) =>
    state.stageEntries.map((stageEntry, stageIndex) => ({ state, stageEntry, stageIndex })),
  )
  const canRetryBaseline = probeJobs.length > 1 && options.concurrency > 1
  const baselineRetries: typeof probeJobs = []
  await runPool(probeJobs, options.concurrency, async (job) => {
    try {
      await bootSingleProbe(job.state, job.stageEntry, job.stageIndex, '0', scratchRoot, baseEnv, options)
    } catch (err) {
      if (err instanceof BaselineTestError) {
        if (canRetryBaseline) {
          baselineRetries.push(job)
          return
        }
        throw err
      }
      for (let num = 1; num <= job.state.entry.mutants.length; num++) job.state.fallbackNums.add(num)
    }
  })
  for (const job of baselineRetries) {
    await bootSingleProbe(job.state, job.stageEntry, job.stageIndex, 'retry', scratchRoot, baseEnv, options)
  }
}

async function runSubprocessVerifications(
  state: TargetPlanState,
  scratchRoot: string,
  baseEnv: Record<string, string | undefined>,
  options: RunMutationPlanOptions,
  testPreloadPath: string,
  slotPool: SlotPool,
): Promise<void> {
  const subprocessNums = new Set<number>(state.fallbackNums)
  for (const num of state.verifySurvivedNums) {
    if (state.results[num - 1]?.status === 'survived') subprocessNums.add(num)
  }
  const pending = [...subprocessNums]
  if (pending.length === 0) return

  const extraReleases: (() => void)[] = []
  const desiredExtras = Math.min(pending.length - 1, Math.max(0, options.concurrency - 1))
  for (let i = 0; i < desiredExtras; i++) {
    const release = slotPool.tryAcquire()
    if (!release) break
    extraReleases.push(release)
  }
  let next = 0
  const runners: ((() => void) | undefined)[] = [undefined, ...extraReleases]
  await Promise.all(
    runners.map(async (release) => {
      try {
        while (next < pending.length) {
          const num = pending[next++]
          const mutant = num !== undefined ? state.entry.mutants[num - 1] : undefined
          if (num === undefined || !mutant) continue
          const match = await runSubprocessMutant({
            target: state.entry.target,
            sourceText: state.entry.sourceText,
            mutant,
            safeId: `fb_${state.entryIndex}_${num}`,
            scratchRoot,
            timeoutMs: options.timeoutMs,
            cwd: options.cwd,
            preloadPath: options.preloadPath,
            testPreloadPath,
            baseEnv,
          })
          if (match) {
            state.results[num - 1] = {
              mutant,
              status: match.status,
              killedBy: match.killedBy,
              durationMs: match.durationMs,
              failureSummary: '',
            }
          }
        }
      } finally {
        release?.()
      }
    }),
  )
}

async function closeRemainingWorkers(states: readonly TargetPlanState[]): Promise<void> {
  const closes: Promise<void>[] = []
  for (const state of states) {
    for (const probe of state.probes) {
      if (probe) closes.push(probe.worker.close())
    }
  }
  await Promise.all(closes)
}

async function runTargetState(
  state: TargetPlanState,
  scratchRoot: string,
  baseEnv: Record<string, string | undefined>,
  options: RunMutationPlanOptions,
  testPreloadPath: string,
  slotPool: SlotPool,
  getRemainingTargets: () => number,
): Promise<FileMutationSummary> {
  const releasePrimary = await slotPool.acquire()
  const startedAt = performance.now()
  try {
    const probes = state.probes.filter((probe): probe is StageProbe => probe !== undefined)
    for (let stageIndex = 0; stageIndex < probes.length; stageIndex++) {
      const probe = probes[stageIndex]
      if (!probe) continue
      await runProbeStage(
        state,
        probe,
        stageIndex,
        scratchRoot,
        baseEnv,
        options,
        slotPool,
        getRemainingTargets,
      )
    }
    await runSubprocessVerifications(state, scratchRoot, baseEnv, options, testPreloadPath, slotPool)
  } finally {
    releasePrimary()
  }
  return summarizeResults(state.entry, state.results, Math.round(performance.now() - startedAt))
}

export async function runMutationPlan(options: RunMutationPlanOptions): Promise<FileMutationSummary[]> {
  if (options.entries.length === 0) return []
  const testPreloadPath = options.testPreloadPath ?? DEFAULT_TEST_PRELOAD_PATH
  const scratchRoot = mkdtempSync(join(tmpdir(), 'etlo-mutate-'))
  const baseEnv = sharedTestEnv(options.cwd)
  const states = createTargetStates(options.entries, scratchRoot)

  try {
    await bootAllProbes(states, scratchRoot, baseEnv, options)
    const summaries = Array.from<FileMutationSummary>({ length: states.length })
    const orderedStates = [...states].sort(
      (a, b) =>
        b.estimatedWorkMs + b.entry.mutants.length * 150 - (a.estimatedWorkMs + a.entry.mutants.length * 150),
    )
    const slotPool = new SlotPool(options.concurrency)
    const targetConcurrency = Math.max(1, Math.min(3, options.concurrency))
    let remainingTargets = orderedStates.length

    await runPool(orderedStates, targetConcurrency, async (state) => {
      const summary = await runTargetState(
        state,
        scratchRoot,
        baseEnv,
        options,
        testPreloadPath,
        slotPool,
        () => remainingTargets,
      )
      remainingTargets -= 1
      summaries[state.entryIndex] = summary
      options.onFileComplete?.(summary)
    })

    return summaries
  } finally {
    await closeRemainingWorkers(states)
    rmSync(scratchRoot, { recursive: true, force: true })
  }
}

export async function runFileMutations(options: RunFileMutationsOptions): Promise<FileMutationSummary> {
  const [summary] = await runMutationPlan({
    entries: [
      {
        target: options.target,
        mutants: options.mutants,
        ignoredCount: options.ignoredCount,
        sourceText: options.sourceText,
      },
    ],
    concurrency: options.concurrency,
    timeoutMs: options.timeoutMs,
    cwd: options.cwd,
    preloadPath: options.preloadPath,
    testPreloadPath: options.testPreloadPath,
  })
  return (
    summary ??
    summarizeResults(
      {
        target: options.target,
        mutants: options.mutants,
        ignoredCount: options.ignoredCount,
        sourceText: options.sourceText,
      },
      [],
      0,
    )
  )
}
