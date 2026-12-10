import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { generateMutants, type LineRange, type Mutant } from './ast.ts'
import {
  evaluateChangedGate,
  evaluateRatchet,
  filterIgnoredMutants,
  loadBaselines,
  type ChangedGateEvaluation,
  type RatchetEvaluation,
} from './baselines.ts'
import { getChangedHighStakesFiles } from './diff.ts'
import { DEFAULT_PRELOAD_PATH, runFileMutations, type FileMutationSummary } from './runner.ts'
import { CURATED_TARGETS, resolveMutationTarget, type MutationTarget } from './targets.ts'

type RunMode = 'changed' | 'all' | 'files'
type GroupFilter = 'security' | 'sync' | null

export interface CliOptions {
  mode: RunMode
  baseRef: string
  ratchet: boolean
  strict: boolean
  dryRun: boolean
  group: GroupFilter
  concurrency: number
  timeoutMs: number
  jsonOut: string | null
  files: string[]
  help: boolean
}

interface PlannedTarget {
  target: MutationTarget
  sourceText: string
  mutants: Mutant[]
  ignoredCount: number
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_CONCURRENCY = 6

function defaultConcurrency(): number {
  return Math.max(1, Math.min(DEFAULT_MAX_CONCURRENCY, availableParallelism()))
}

function parsePositiveInt(flag: string, raw: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} must be a whole number >= 1 (received "${raw}").`)
  }
  return value
}

function parseGroupFilter(raw: string): GroupFilter {
  if (raw === 'security' || raw === 'sync') return raw
  throw new Error(`--group must be "security" or "sync" (received "${raw}").`)
}

function applyBooleanFlag(arg: string, state: CliOptions): boolean {
  switch (arg) {
    case '--changed':
      state.mode = 'changed'
      return true
    case '--all':
      state.mode = 'all'
      return true
    case '--ratchet':
      state.ratchet = true
      return true
    case '--strict':
      state.strict = true
      return true
    case '--dry-run':
      state.dryRun = true
      return true
    case '--help':
    case '-h':
      state.help = true
      return true
    default:
      return false
  }
}

function applyValueFlag(arg: string, state: CliOptions): boolean {
  const eqIndex = arg.indexOf('=')
  if (eqIndex === -1) return false
  const name = arg.slice(0, eqIndex)
  const value = arg.slice(eqIndex + 1)
  switch (name) {
    case '--base':
      state.baseRef = value
      return true
    case '--group':
      state.group = parseGroupFilter(value)
      return true
    case '--jobs':
      state.concurrency = parsePositiveInt('--jobs', value)
      return true
    case '--timeout':
      state.timeoutMs = parsePositiveInt('--timeout', value)
      return true
    case '--json':
      state.jsonOut = value
      return true
    default:
      return false
  }
}

function applyFlag(arg: string, state: CliOptions): void {
  if (applyBooleanFlag(arg, state) || applyValueFlag(arg, state)) return
  throw new Error(`Unknown option "${arg}". Run with --help to see supported flags.`)
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    mode: 'files',
    baseRef: 'origin/main',
    ratchet: false,
    strict: false,
    dryRun: false,
    group: null,
    concurrency: defaultConcurrency(),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    jsonOut: null,
    files: [],
    help: false,
  }
  for (const arg of argv) {
    if (arg.startsWith('-')) applyFlag(arg, options)
    else options.files.push(arg)
  }
  return options
}

function printUsage(): void {
  console.log(
    [
      'Usage:',
      '  bun run mutate --changed [--base=origin/main] [--strict] [--jobs=6] [--timeout=15000] [--dry-run]',
      '  bun run mutate --all [--ratchet] [--group=security|sync] [--jobs=6] [--json=report.json]',
      '  bun run mutate <file...> [--ratchet] [--jobs=6] [--timeout=15000] [--dry-run]',
    ].join('\n'),
  )
}

function buildPlanEntries(
  entries: readonly { target: MutationTarget; lineRanges: readonly LineRange[] | null }[],
  cwd: string,
): PlannedTarget[] {
  const baselines = loadBaselines()
  const planned: PlannedTarget[] = []
  for (const { target, lineRanges } of entries) {
    const absoluteFile = resolve(cwd, target.file)
    if (!existsSync(absoluteFile)) {
      throw new Error(`Target file not found: ${target.file}`)
    }
    const sourceText = readFileSync(absoluteFile, 'utf8')
    const generated = generateMutants({
      file: target.file,
      sourceText,
      lineRanges,
      includeSqlDurability: target.includeSqlDurability,
    })
    const { active, ignored } = filterIgnoredMutants(generated, baselines.ignored)
    planned.push({ target, sourceText, mutants: active, ignoredCount: ignored.length })
  }
  return planned
}

function resolvePlan(options: CliOptions, cwd: string): PlannedTarget[] {
  if (options.mode === 'changed') {
    const changed = getChangedHighStakesFiles(options.baseRef, cwd)
    const entries = changed.map((entry) => ({
      target: resolveMutationTarget(entry.file, cwd),
      lineRanges: entry.ranges,
    }))
    return buildPlanEntries(entries, cwd)
  }
  if (options.mode === 'all') {
    const selected = CURATED_TARGETS.filter((target) => !options.group || target.group === options.group)
    return buildPlanEntries(
      selected.map((target) => ({ target, lineRanges: null })),
      cwd,
    )
  }
  if (options.files.length === 0) {
    throw new Error('Specify --changed, --all, or one or more target files. Run with --help for usage.')
  }
  return buildPlanEntries(
    options.files.map((file) => ({ target: resolveMutationTarget(file, cwd), lineRanges: null })),
    cwd,
  )
}

function printPlanOverview(planned: readonly PlannedTarget[]): void {
  const totalActive = planned.reduce((sum, entry) => sum + entry.mutants.length, 0)
  const totalIgnored = planned.reduce((sum, entry) => sum + entry.ignoredCount, 0)
  console.log(
    `Targets: ${planned.length} file(s) | Active mutants: ${totalActive} | Ignored equivalent: ${totalIgnored}`,
  )
  for (const { target, mutants, ignoredCount } of planned) {
    const kindCounts: Record<string, number> = {}
    for (const mutant of mutants) kindCounts[mutant.kind] = (kindCounts[mutant.kind] ?? 0) + 1
    const breakdown = Object.entries(kindCounts)
      .map(([kind, count]) => `${kind}:${count}`)
      .join(', ')
    const ignoredTag = ignoredCount > 0 ? ` ignored=${ignoredCount}` : ''
    console.log(
      `  [${target.group.padEnd(8)}] ${target.file.padEnd(56)} ${String(mutants.length).padStart(4)} mutants${ignoredTag} (${breakdown})`,
    )
  }
}

function printFileSummary(summary: FileMutationSummary): void {
  console.log(
    `DONE [${summary.group.padEnd(8)}] ${summary.file.padEnd(54)} ` +
      `total=${String(summary.total).padStart(3)} killed=${String(summary.killed).padStart(3)} ` +
      `(s1=${summary.killedStage1}, s2=${summary.killedStage2}) to=${summary.timeout} ` +
      `surv=${String(summary.survived).padStart(3)} score=${summary.scorePct.toFixed(1)}% ` +
      `(${(summary.wallMs / 1000).toFixed(1)}s)`,
  )
}

function printSurvivors(summaries: readonly FileMutationSummary[]): void {
  const withSurvivors = summaries.filter((summary) => summary.survivors.length > 0)
  if (withSurvivors.length === 0) return
  console.error('\nSurviving mutants:')
  for (const summary of withSurvivors) {
    const testsRun = [...summary.stage1Tests, ...summary.stage2Tests]
    const testLabel = testsRun.length > 0 ? testsRun.join(', ') : '(none)'
    for (const survivor of summary.survivors) {
      console.error(
        `  ${survivor.file}:${survivor.line}:${survivor.col} [${survivor.kind}] ` +
          `"${survivor.original}" -> "${survivor.replacement}"`,
      )
      console.error(`    line:  ${survivor.lineText}`)
      console.error(`    tests: ${testLabel}`)
    }
  }
}

function printRatchetResult(evaluation: RatchetEvaluation): void {
  if (evaluation.improvements.length > 0) {
    console.log('\nBaseline ratchet can be tightened in tooling/mutate/baselines.json:')
    for (const item of evaluation.improvements) {
      console.log(
        `  ${item.file}: ${item.floorPct}% -> ${item.suggestedFloorPct}% (measured ${item.actualPct.toFixed(1)}%)`,
      )
    }
  }
  if (evaluation.regressions.length > 0) {
    console.error('\nBaseline ratchet regressions:')
    for (const item of evaluation.regressions) {
      console.error(
        `  ${item.file}: measured ${item.actualPct.toFixed(1)}% dropped below baseline floor ${item.floorPct}%`,
      )
    }
  }
}

function printChangedGateResult(evaluation: ChangedGateEvaluation): void {
  if (evaluation.criticalSurvivors.length > 0) {
    console.error('\nCritical security/durability surviving mutants:')
    for (const survivor of evaluation.criticalSurvivors) {
      console.error(
        `  ${survivor.file}:${survivor.line}:${survivor.col} [${survivor.kind}] ` +
          `"${survivor.original}" -> "${survivor.replacement}"`,
      )
      console.error(`    line:  ${survivor.lineText}`)
    }
  }
  printRatchetResult(evaluation.ratchet)
}

function exitCodeForRun(options: CliOptions, summaries: readonly FileMutationSummary[]): number {
  if (options.ratchet) {
    const evaluation = evaluateRatchet(summaries, loadBaselines())
    printRatchetResult(evaluation)
    return evaluation.passed ? 0 : 1
  }
  if (options.mode === 'changed' && !options.strict) {
    const evaluation = evaluateChangedGate(summaries, loadBaselines())
    printChangedGateResult(evaluation)
    return evaluation.passed ? 0 : 1
  }
  printSurvivors(summaries)
  const totalSurvivors = summaries.reduce((sum, summary) => sum + summary.survived, 0)
  return totalSurvivors === 0 ? 0 : 1
}

async function runCli(argv: readonly string[], cwd: string): Promise<number> {
  const options = parseCliArgs(argv)
  if (options.help) {
    printUsage()
    return 0
  }

  const planned = resolvePlan(options, cwd)
  const totalActive = planned.reduce((sum, entry) => sum + entry.mutants.length, 0)
  if (options.mode === 'changed' && totalActive === 0) {
    console.log(
      `No high-stakes lines with active mutants changed since ${options.baseRef}; mutation gate passed.`,
    )
    return 0
  }

  printPlanOverview(planned)
  if (options.dryRun) return 0

  const startedAt = performance.now()
  const summaries: FileMutationSummary[] = []
  for (const entry of planned) {
    const summary = await runFileMutations({
      target: entry.target,
      mutants: entry.mutants,
      ignoredCount: entry.ignoredCount,
      sourceText: entry.sourceText,
      concurrency: options.concurrency,
      timeoutMs: options.timeoutMs,
      cwd,
      preloadPath: DEFAULT_PRELOAD_PATH,
    })
    summaries.push(summary)
    printFileSummary(summary)
  }

  const totalWallMs = Math.round(performance.now() - startedAt)
  if (options.jsonOut) {
    const report = {
      generatedAt: new Date().toISOString(),
      mode: options.mode,
      totalWallMs,
      concurrency: options.concurrency,
      timeoutMs: options.timeoutMs,
      files: summaries,
    }
    writeFileSync(resolve(cwd, options.jsonOut), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }

  return exitCodeForRun(options, summaries)
}

if (import.meta.main) {
  runCli(process.argv.slice(2), process.cwd())
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    })
}
