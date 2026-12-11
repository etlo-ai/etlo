import { runChaoticSeed, type SeedMetrics } from './simulator.ts'
import { runTier1Suite } from './tier1.ts'

type DstTier = 'adversarial' | 'chaotic'

interface CliOptions {
  tier: DstTier
  seed: number | undefined
  seeds: number
  startSeed: number
  rounds: number
  jobs: number
  twice: boolean
  scenario: string | undefined
  verbose: boolean
  stopOnFirst: boolean
}

interface ArgState {
  explicitTier: DstTier | undefined
  seed: number | undefined
  seeds: number
  startSeed: number
  rounds: number
  jobs: number
  twice: boolean
  scenario: string | undefined
  verbose: boolean
  stopOnFirst: boolean
  sawChaoticFlag: boolean
}

function out(line: string) {
  process.stdout.write(`${line}\n`)
}

function parsePositiveInt(raw: string, flag: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid value for ${flag}: "${raw}" (expected integer >= 1)`)
  }
  return value
}

function applyArg(state: ArgState, arg: string) {
  const eq = arg.indexOf('=')
  const key = eq === -1 ? arg : arg.slice(0, eq)
  const val = eq === -1 ? '' : arg.slice(eq + 1)
  switch (key) {
    case '--tier':
      if (val !== 'adversarial' && val !== 'chaotic') throw new Error(`Invalid --tier="${val}"`)
      state.explicitTier = val
      break
    case '--scenario':
      state.scenario = val
      break
    case '--seed':
      state.seed = parsePositiveInt(val, '--seed')
      break
    case '--seeds':
      state.seeds = parsePositiveInt(val, '--seeds')
      state.sawChaoticFlag = true
      break
    case '--start-seed':
      state.startSeed = parsePositiveInt(val, '--start-seed')
      state.sawChaoticFlag = true
      break
    case '--rounds':
      state.rounds = parsePositiveInt(val, '--rounds')
      state.sawChaoticFlag = true
      break
    case '--jobs':
      state.jobs = parsePositiveInt(val, '--jobs')
      state.sawChaoticFlag = true
      break
    case '--twice':
      state.twice = true
      state.sawChaoticFlag = true
      break
    case '--verbose':
    case '-v':
      state.verbose = true
      break
    case '--stop-on-first':
      state.stopOnFirst = true
      break
  }
}

function parseArgs(argv: string[]): CliOptions {
  const state: ArgState = {
    explicitTier: undefined,
    seed: undefined,
    seeds: 30,
    startSeed: 1,
    rounds: 6,
    jobs: 1,
    twice: false,
    scenario: undefined,
    verbose: false,
    stopOnFirst: false,
    sawChaoticFlag: false,
  }
  for (const arg of argv) applyArg(state, arg)
  const inferred: DstTier =
    state.scenario !== undefined
      ? 'adversarial'
      : state.seed !== undefined || state.sawChaoticFlag
        ? 'chaotic'
        : 'adversarial'
  return {
    tier: state.explicitTier ?? inferred,
    seed: state.seed,
    seeds: state.seeds,
    startSeed: state.startSeed,
    rounds: state.rounds,
    jobs: state.jobs,
    twice: state.twice,
    scenario: state.scenario,
    verbose: state.verbose,
    stopOnFirst: state.stopOnFirst,
  }
}

async function runAdversarialCli(opts: CliOptions) {
  const seed = opts.seed ?? 1
  const wallStart = performance.now()
  out(`[DST Tier-1] Running adversarial scenarios (seed=${seed})`)
  const results = await runTier1Suite(seed, opts.scenario)
  let failed = 0
  for (const res of results) {
    if (res.passed) {
      out(`  PASS ${res.name} (${res.durationMs}ms)`)
    } else {
      failed++
      out(`  FAIL ${res.name} (${res.durationMs}ms): ${res.error ?? 'unknown error'}`)
      out(`    reproduce: bun run test:dst --tier=adversarial --scenario=${res.name} --seed=${res.seed}`)
    }
  }
  const wallSec = ((performance.now() - wallStart) / 1000).toFixed(2)
  out(`[DST Tier-1] ${results.length - failed}/${results.length} passed in ${wallSec}s`)
  if (failed > 0) process.exitCode = 1
}

function reportChaoticFailure(res: SeedMetrics, opts: CliOptions, totalSeeds: number) {
  out(`\n  FAIL seed=${res.seed} (${res.durationMs}ms) [${res.invariant ?? 'ERROR'}]`)
  out(`    ${res.error ?? 'unknown error'}`)
  out(`    reproduce: bun run test:dst --seed=${res.seed} --rounds=${opts.rounds} --verbose`)
  if (res.details !== undefined) out(`    details: ${JSON.stringify(res.details, null, 2).slice(0, 1500)}`)
  if ((opts.verbose || totalSeeds === 1) && res.transcript) out(`    transcript:\n${res.transcript}`)
}

function reportChaoticResult(res: SeedMetrics, opts: CliOptions, totalSeeds: number) {
  if (!res.passed) {
    reportChaoticFailure(res, opts, totalSeeds)
    return
  }
  if (opts.verbose || totalSeeds <= 10 || res.seed % 5 === 0) {
    out(
      `  PASS seed=${res.seed} (${res.durationMs}ms) syncs=${res.syncCalls} restarts=${res.restarts} ` +
        `429=${res.injected429} 5xx=${res.injected5xx} drops=${res.injectedDrops} ` +
        `crashes=${res.customCrashes} fp=${res.failpointsFired}`,
    )
  }
}

const DETERMINISM_KEYS: readonly (keyof SeedMetrics)[] = [
  'passed',
  'syncCalls',
  'restarts',
  'dirtyCrashReopens',
  'poisonCycles',
  'resyncs',
  'clockJumps',
  'httpRequests',
  'injected429',
  'injected5xx',
  'injectedDrops',
  'injectedDuplicates',
  'injectedOutOfOrder',
  'customCrashes',
  'customAborts',
  'failpointsFired',
  'invariant',
  'error',
]

function diffMetrics(a: SeedMetrics, b: SeedMetrics): string[] {
  const diffs: string[] = []
  for (const key of DETERMINISM_KEYS) {
    if (a[key] !== b[key]) {
      diffs.push(`${key}: run1=${JSON.stringify(a[key])} vs run2=${JSON.stringify(b[key])}`)
    }
  }
  return diffs
}

async function runSeedWithOptions(seed: number, opts: CliOptions): Promise<SeedMetrics> {
  const first = await runChaoticSeed({ seed, rounds: opts.rounds })
  if (!opts.twice) return first
  const second = await runChaoticSeed({ seed, rounds: opts.rounds })
  const diffs = diffMetrics(first, second)
  if (diffs.length === 0) return first
  return {
    ...first,
    passed: false,
    invariant: 'NONDETERMINISM',
    error: `Seed ${seed} diverged under --twice: ${diffs.join('; ')}`,
    details: { diffs },
  }
}

function printChaoticSummary(results: SeedMetrics[], wallMs: number) {
  const passedCount = results.filter((r) => r.passed).length
  const failedCount = results.length - passedCount
  const sum = (fn: (r: SeedMetrics) => number) => results.reduce((acc, r) => acc + fn(r), 0)
  out('\n=== DST Tier-2 Summary ===')
  out(`Seeds run:         ${results.length} (passed=${passedCount}, failed=${failedCount})`)
  out(
    `Wall-clock:        ${(wallMs / 1000).toFixed(2)}s (${(wallMs / Math.max(1, results.length)).toFixed(0)}ms/seed)`,
  )
  out(`Total syncs:       ${sum((r) => r.syncCalls)}`)
  out(
    `Total restarts:    ${sum((r) => r.restarts)} (dirty crash reopens: ${sum((r) => r.dirtyCrashReopens)})`,
  )
  out(`WAP poison cycles: ${sum((r) => r.poisonCycles)}`)
  out(`Explicit resyncs:  ${sum((r) => r.resyncs)}`)
  out(`Clock jumps:       ${sum((r) => r.clockJumps)}`)
  out(
    `HTTP faults:       requests=${sum((r) => r.httpRequests)} 429=${sum((r) => r.injected429)} 5xx=${sum((r) => r.injected5xx)} drops=${sum((r) => r.injectedDrops)} dups=${sum((r) => r.injectedDuplicates)} ooo=${sum((r) => r.injectedOutOfOrder)}`,
  )
  out(
    `Custom faults:     crashes=${sum((r) => r.customCrashes)} aborts=${sum((r) => r.customAborts)} failpoints=${sum((r) => r.failpointsFired)}`,
  )
}

async function runChaoticPool(seedList: number[], opts: CliOptions): Promise<SeedMetrics[]> {
  const slots: (SeedMetrics | undefined)[] = Array.from({ length: seedList.length })
  let nextIndex = 0
  let stopped = false
  const workerCount = Math.min(opts.jobs, seedList.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!stopped) {
        const index = nextIndex++
        const seed = seedList[index]
        if (seed === undefined) return
        const res = await runSeedWithOptions(seed, opts)
        slots[index] = res
        if (!res.passed && opts.stopOnFirst) stopped = true
      }
    }),
  )
  return slots.filter((entry): entry is SeedMetrics => entry !== undefined)
}

async function runChaoticSequential(seedList: number[], opts: CliOptions): Promise<SeedMetrics[]> {
  const results: SeedMetrics[] = []
  for (const seed of seedList) {
    const res = await runSeedWithOptions(seed, opts)
    results.push(res)
    reportChaoticResult(res, opts, seedList.length)
    if (!res.passed && opts.stopOnFirst) break
  }
  return results
}

async function runChaoticParallel(seedList: number[], opts: CliOptions): Promise<SeedMetrics[]> {
  const results = await runChaoticPool(seedList, opts)
  for (const res of results) reportChaoticResult(res, opts, seedList.length)
  return results
}

async function runChaoticCli(opts: CliOptions) {
  const seedList =
    opts.seed !== undefined
      ? [opts.seed]
      : Array.from({ length: opts.seeds }, (_, index) => opts.startSeed + index)
  const wallStart = performance.now()
  const extra = `${opts.jobs > 1 ? `, jobs=${opts.jobs}` : ''}${opts.twice ? ', --twice' : ''}`
  out(`[DST Tier-2] Running ${seedList.length} chaotic seed(s), ${opts.rounds} rounds/seed${extra}`)

  const results =
    opts.jobs <= 1 ? await runChaoticSequential(seedList, opts) : await runChaoticParallel(seedList, opts)
  const failedCount = results.filter((res) => !res.passed).length
  printChaoticSummary(results, Math.round(performance.now() - wallStart))
  if (failedCount > 0) process.exitCode = 1
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.tier === 'adversarial') await runAdversarialCli(opts)
  else await runChaoticCli(opts)
}

await main()
