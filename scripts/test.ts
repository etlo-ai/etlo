import type { Subprocess } from 'bun'
import { mkdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { OUTPUT_AFTER_EXIT_MS, readUntilExited, textUntilExited } from './child-output'
import { resolveGitCommonDir } from './process-utils'
import { getOrBuildTestSetup, testSetupKey } from './test-cache'
import { type JunitReport, planRerun, rerunVerdict, testCases, type TestCase } from './test-rerun'
import { removeInBackground, RUN_FOLDER_VARIABLE, runFoldersRoot, startRunFolder } from './test-runs'
import { applyPartitionArgs } from './test-partition'

const MAX_DEFAULT_WORKERS = 16

export interface WorkerBudget {
  main: number
  dom: number
}

export function workerCount(setting: string | undefined, cpus: number = availableParallelism()): number {
  if (setting === undefined) return Math.min(MAX_DEFAULT_WORKERS, Math.max(1, cpus))
  const count = Number(setting)
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`ETLO_TEST_WORKERS is ${setting}; set it to a whole number of 1 or more.`)
  }
  return count
}

export function workerBudget(total: number, hasDom: boolean): WorkerBudget {
  if (!hasDom) return { main: total, dom: 0 }
  const dom = total >= 4 ? Math.min(2, Math.floor(total / 4)) : 1
  return { main: Math.max(1, total - dom), dom }
}

const ENTRY = Bun.fileURLToPath(new URL('../packages/engine/src/testing/connector-entry.ts', import.meta.url))
const SEED_DEMO = Bun.fileURLToPath(
  new URL('../packages/engine/scripts/seed-demo-workspace.ts', import.meta.url),
)

const SSH2_NATIVE_ADDON = 'cpu-features'

const PRELOAD = Bun.fileURLToPath(new URL('./test-preload.ts', import.meta.url))

const SUMMARY_TAIL_CHARACTERS = 4096

// DuckDB: a database opened without `threads` starts a thread per core.
const THREADS = process.env.ETLO_THREADS || '1'

const isDesktopDomTarget = (target: string) => target.replace(/^\.\//, '').startsWith('apps/desktop/src')

const isKnownSplitFlag = (arg: string) =>
  arg.startsWith('--path-ignore-patterns=') ||
  arg.startsWith('--timings=') ||
  arg === '--update-timings' ||
  arg === '--only-failures' ||
  arg === '--bail' ||
  arg === '--changed' ||
  arg.startsWith('--changed=') ||
  arg === '--pass-with-no-tests'

const isChangedRun = (args: string[]) =>
  args.some((arg) => arg === '--changed' || arg.startsWith('--changed='))

export function splitIsolation(args: string[]): { domArgs: string[] | null; mainArgs: string[] } {
  const flags = args.filter((arg) => arg.startsWith('-'))
  const targets = args.filter((arg) => !arg.startsWith('-'))
  if (targets.length === 0 || !flags.every(isKnownSplitFlag)) return { domArgs: null, mainArgs: args }
  const domTargets = targets.filter(isDesktopDomTarget)
  const nodeTargets = targets.filter((target) => !isDesktopDomTarget(target))
  if (nodeTargets.length === 0) return { domArgs: null, mainArgs: args }
  const mainArgs = ['--no-isolate', ...flags, ...nodeTargets]
  if (domTargets.length === 0) return { domArgs: null, mainArgs }
  return { domArgs: ['--isolate', ...flags, ...domTargets], mainArgs }
}

function needsEngineSetup(args: string[]): boolean {
  const targets = args.filter((arg) => !arg.startsWith('-'))
  if (targets.length === 0) return true
  return targets.some((target) => {
    const normalized = target.replace(/^\.\//, '')
    return normalized === 'packages' || normalized.startsWith('packages/engine')
  })
}

const gitCommonDir = resolveGitCommonDir()

function defaultTimingsArgs(args: string[], update = true): string[] {
  if (args.some((arg) => arg === '--timings' || arg.startsWith('--timings='))) return []
  if (!gitCommonDir) return []
  const path = join(gitCommonDir, 'etlo-test-timings.json')
  return update ? [`--timings=${path}`, '--update-timings'] : [`--timings=${path}`]
}

async function seedDemo(dir: string, env: Record<string, string | undefined>): Promise<string> {
  mkdirSync(dir, { recursive: true })
  const run = Bun.spawn([process.execPath, SEED_DEMO, dir], { stdio: ['ignore', 'pipe', 'pipe'], env })
  const exit = { exited: run.exited, afterExitMs: OUTPUT_AFTER_EXIT_MS }
  const [output, errors, exitCode] = await Promise.all([
    textUntilExited(run.stdout, exit),
    textUntilExited(run.stderr, exit),
    run.exited,
  ])
  if (exitCode !== 0) {
    process.stderr.write(output + errors)
    throw new Error(`Couldn't seed the shared demo workspace for tests (exit ${exitCode}).`)
  }
  return dir
}

async function bundleConnectorEntry(dir: string) {
  const built = await Bun.build({
    entrypoints: [ENTRY],
    outdir: dir,
    target: 'bun',
    bytecode: true,
    external: [SSH2_NATIVE_ADDON],
  })
  const bundle = built.outputs.find((output) => output.kind === 'entry-point')
  if (!built.success || !bundle) {
    for (const log of built.logs) console.error(log)
    throw new Error(
      `Couldn't bundle ${ENTRY} for the tests' connector processes; see the build's messages above.`,
    )
  }
  return bundle.path
}

async function readReport(path: string): Promise<JunitReport> {
  const file = Bun.file(path)
  return (await file.exists()) ? { kind: 'written', xml: await file.text() } : { kind: 'missing' }
}

async function passOnKeepingTail(run: Subprocess<'inherit', 'inherit', 'pipe'>): Promise<string> {
  const decoder = new TextDecoder()
  let tail = ''
  await readUntilExited(run.stderr, { exited: run.exited, afterExitMs: OUTPUT_AFTER_EXIT_MS }, (chunk) => {
    process.stderr.write(chunk)
    tail = (tail + decoder.decode(chunk, { stream: true })).slice(-SUMMARY_TAIL_CHARACTERS)
  })
  return tail
}

function startRerun(files: string[], env: Record<string, string | undefined>, reportPath: string) {
  console.error(
    `Rerunning alone the ${files.length === 1 ? 'file' : `${files.length} files`} with a test that failed in the parallel run: ${files.join(', ')}`,
  )
  return Bun.spawn(
    [
      process.execPath,
      'test',
      '--isolate',
      '--only-failures',
      `--preload=${PRELOAD}`,
      '--reporter=junit',
      `--reporter-outfile=${reportPath}`,
      ...files.map((file) => `./${file}`),
    ],
    { stdio: ['inherit', 'pipe', 'pipe'], env },
  )
}

async function settleRerun(
  rerun: Subprocess<'inherit', 'pipe', 'pipe'>,
  failed: TestCase[],
  reportPath: string,
): Promise<number> {
  const exit = { exited: rerun.exited, afterExitMs: OUTPUT_AFTER_EXIT_MS }
  const [output, errors, exitCode] = await Promise.all([
    textUntilExited(rerun.stdout, exit),
    textUntilExited(rerun.stderr, exit),
    rerun.exited,
  ])
  const report = await readReport(reportPath)
  const verdict = rerunVerdict(failed, report.kind === 'written' ? testCases(report.xml) : [], exitCode)
  if (!verdict.passed) process.stderr.write(output + errors)
  for (const line of verdict.lines) console.error(line)
  return verdict.passed ? 0 : 1
}

const STOP_GRACE_MS = 5_000

const running = new Set<Subprocess>()
let toldToStop = false
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    toldToStop = true
    for (const child of running) child.kill(signal)
    setTimeout(() => {
      for (const child of running) child.kill('SIGKILL')
    }, STOP_GRACE_MS).unref()
  })
}

async function trackRun<T>(child: Subprocess, work: () => Promise<T>): Promise<T> {
  running.add(child)
  try {
    return await work()
  } finally {
    running.delete(child)
  }
}

async function parallelRunThenRerun(
  env: Record<string, string | undefined>,
  runFolder: string,
  extraArgs: string[],
  workers: number,
  label = 'parallel',
  updateTimings = true,
): Promise<number> {
  const reportPath = join(runFolder, `${label}.xml`)
  const run = Bun.spawn(
    [
      process.execPath,
      'test',
      `--parallel=${workers}`,
      '--only-failures',
      `--preload=${PRELOAD}`,
      '--reporter=junit',
      `--reporter-outfile=${reportPath}`,
      ...defaultTimingsArgs(extraArgs, updateTimings),
      ...extraArgs,
    ],
    { stdio: ['inherit', 'inherit', 'pipe'], env },
  )
  const { summary, parallelExitCode } = await trackRun(run, async () => {
    const summary = await passOnKeepingTail(run)
    return { summary, parallelExitCode: await run.exited }
  })
  const plan = planRerun({ exitCode: parallelExitCode, report: await readReport(reportPath), summary })
  if (plan.kind === 'passed') return 0
  if (plan.kind === 'not-rerun') {
    console.error(plan.why)
    return parallelExitCode
  }
  if (toldToStop) return parallelExitCode
  const rerunReportPath = join(runFolder, `${label}-rerun.xml`)
  const rerun = startRerun(plan.files, env, rerunReportPath)
  return trackRun(rerun, () => settleRerun(rerun, plan.failed, rerunReportPath))
}

if (import.meta.main) {
  const runFolder = startRunFolder(runFoldersRoot())
  const rawArgs = process.argv.slice(2)
  const isPartitioned = rawArgs.some((arg) => arg.startsWith('--partition='))
  const cliArgs = applyPartitionArgs(rawArgs, process.cwd())
  const { domArgs, mainArgs } = splitIsolation(cliArgs)
  const budget = workerBudget(workerCount(process.env.ETLO_TEST_WORKERS), domArgs !== null)
  const updateTimings = !isChangedRun(cliArgs) && !isPartitioned
  let exitCode = 1
  try {
    const baseEnv: Record<string, string | undefined> = {
      ...process.env,
      ETLO_THREADS: THREADS,
      // Bun: N-API async work (DuckDB queries) uses UV_THREADPOOL_SIZE threads, defaulting to CPU count; 2-vCPU hosts starve with 2 concurrent reads.
      UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || '8',
      TMPDIR: runFolder,
      [RUN_FOLDER_VARIABLE]: runFolder,
    }
    const domRun =
      domArgs && !toldToStop
        ? parallelRunThenRerun(baseEnv, runFolder, domArgs, budget.dom, 'dom', false)
        : Promise.resolve(0)
    if (needsEngineSetup(mainArgs)) {
      const buildSetup = async (dir: string) => {
        await Promise.all([
          bundleConnectorEntry(join(dir, 'connector-bundle')),
          seedDemo(join(dir, 'demo-workspace'), baseEnv),
        ])
      }
      const { bundlePath, demoDir } = gitCommonDir
        ? await getOrBuildTestSetup(
            join(gitCommonDir, 'etlo-test-cache'),
            testSetupKey(process.cwd()),
            buildSetup,
          )
        : await (async () => {
            await buildSetup(runFolder)
            return {
              bundlePath: join(runFolder, 'connector-bundle', 'connector-entry.js'),
              demoDir: join(runFolder, 'demo-workspace'),
            }
          })()
      baseEnv.ETLO_TEST_CONNECTOR_BUNDLE = bundlePath
      baseEnv.ETLO_TEST_DEMO_WORKSPACE = demoDir
    }
    const mainRun = toldToStop
      ? Promise.resolve(1)
      : parallelRunThenRerun(baseEnv, runFolder, mainArgs, budget.main, 'parallel', updateTimings)
    const [domExit, mainExit] = await Promise.all([domRun, mainRun])
    exitCode = domExit !== 0 ? domExit : mainExit
  } finally {
    removeInBackground(runFolder)
  }
  process.exit(toldToStop && exitCode === 0 ? 1 : exitCode)
}
