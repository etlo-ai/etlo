import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { Page } from 'playwright-core'
import { startBuiltProofServer, type BuiltProofServer } from './proof/built-server'
import { DEFAULT_WALK_ROUTES, runSemanticWalk } from './proof/walk'
import {
  connectOrStartProofRuntime,
  isDaemonAlive,
  readDaemonState,
  runWarmDaemon,
  stopProofDaemon,
  type ProofFlags,
  type ProofNotes,
  type ProofRuntime,
} from './proof/daemon'
import {
  createEngineApi,
  sanitizeProofUrl,
  startMockApi,
  type EngineApi,
  type MockApiServer,
} from './proof/helpers'
import type { LayoutAuditResult } from './proof/layout-audit'
import type { ProofPatternAuditResult, ProofTelemetrySnapshot, ProofUiSdkReport } from './proof/oracles'
import { discoverProofFiles, runProofSuite } from './proof/runner'
import { collectSpecimenFailures, runSpecimenAudit } from './proof/specimen-audit'
import {
  openProofSessionPage,
  type ProofAgentQuery,
  type ProofAgentStep,
  type ProofCapture,
  type ProofColorScheme,
  type ProofErrors,
  type ProofGridlinesCapture,
  type ProofInspection,
  type ProofPatternCheck,
  type ProofSessionPage,
  type SessionPageOptions,
  type SnapOptions,
} from './proof/session'

export interface ProofContext {
  page: Page
  webUrl: string
  engineUrl: string
  outDir: string
  notes: ProofNotes
  errors: ProofErrors
  captures: ProofCapture[]
  goto: (pathOrUrl?: string, timeoutMs?: number) => Promise<void>
  settled: (timeoutMs?: number) => Promise<void>
  go: (view: Record<string, unknown>) => Promise<void>
  openSettings: (section?: string) => Promise<void>
  inspect: (scope?: string) => Promise<ProofInspection>
  snapshot: () => Promise<unknown[]>
  act: (steps: ProofAgentStep[]) => Promise<Record<string, unknown>>
  query: (options: ProofAgentQuery) => Promise<unknown>
  checkPattern: (selector: string, pattern: string) => Promise<ProofPatternCheck>
  auditPatterns: (scope?: string) => Promise<ProofPatternAuditResult>
  uiSdkReport: () => Promise<ProofUiSdkReport>
  telemetry: () => Promise<ProofTelemetrySnapshot>
  resetTelemetry: () => Promise<void>
  freezeClock: (isoTimestamp?: string) => Promise<void>
  audit: (scope?: string) => Promise<LayoutAuditResult>
  snap: (label: string, options?: SnapOptions) => Promise<ProofCapture>
  gridlines: (label: string, options?: SnapOptions) => Promise<ProofGridlinesCapture>
  clearErrors: () => void
  assertNoErrors: () => void
  api: EngineApi
  mockApi: (handler: (request: Request) => Response | Promise<Response>) => MockApiServer
  newPage: (
    overrides?: Partial<Pick<SessionPageOptions, 'width' | 'height' | 'colorScheme'>>,
  ) => Promise<ProofSessionPage>
}

export type ProofFn = (context: ProofContext) => Promise<unknown>

export function defineProof(fn: ProofFn): ProofFn {
  return fn
}

const PROOF_CONTEXT_SHAPE: Record<keyof ProofContext, true> = {
  page: true,
  webUrl: true,
  engineUrl: true,
  outDir: true,
  notes: true,
  errors: true,
  captures: true,
  goto: true,
  settled: true,
  go: true,
  openSettings: true,
  inspect: true,
  snapshot: true,
  act: true,
  query: true,
  checkPattern: true,
  auditPatterns: true,
  uiSdkReport: true,
  telemetry: true,
  resetTelemetry: true,
  freezeClock: true,
  audit: true,
  snap: true,
  gridlines: true,
  clearErrors: true,
  assertNoErrors: true,
  api: true,
  mockApi: true,
  newPage: true,
}

const INLINE_CONTEXT_BINDINGS = `{ ${Object.keys(PROOF_CONTEXT_SHAPE).join(', ')} }`

export function wrapInlineProofSource(source: string): string {
  if (/^\s*export\s+default\b/m.test(source)) return source
  return `export default async function (${INLINE_CONTEXT_BINDINGS}) {\n${source}\n}\n`
}

export function parseViewportFlag(raw: string | undefined): { width?: number; height?: number } {
  if (!raw) return {}
  const match = /^(\d+)x(\d+)$/i.exec(raw.trim())
  if (!match) {
    throw new Error(`Invalid --viewport "${raw}": expected WxH (for example 900x700)`)
  }
  const width = Number(match[1])
  const height = Number(match[2])
  if (width < 320 || height < 240) {
    throw new Error(`Invalid --viewport "${raw}": width must be >= 320 and height >= 240`)
  }
  return { width, height }
}

const worktreeRoot = resolve(import.meta.dir, '..')

interface RunOptions {
  target: string
  flags: ProofFlags
  fresh: boolean
  cleanWorkspace: boolean
  built: boolean
  rebuild: boolean
  width?: number
  height?: number
  colorScheme: ProofColorScheme
  outDir: string
}

function parseProofCli(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'mock-agent': { type: 'boolean', default: false },
      'fake-sign-ins': { type: 'boolean', default: false },
      auth: { type: 'boolean', default: false },
      'private-network': { type: 'boolean', default: false },
      fresh: { type: 'boolean', default: false },
      'clean-workspace': { type: 'boolean', default: false },
      built: { type: 'boolean', default: false },
      rebuild: { type: 'boolean', default: false },
      dark: { type: 'boolean', default: false },
      light: { type: 'boolean', default: false },
      out: { type: 'string' },
      viewport: { type: 'string' },
      selector: { type: 'string' },
      'expand-scroll': { type: 'boolean', default: false },
      stdin: { type: 'boolean', default: false },
      'idle-minutes': { type: 'string' },
      steps: { type: 'string' },
      seed: { type: 'string' },
      'no-shrink': { type: 'boolean', default: false },
      'fail-on-warnings': { type: 'boolean', default: false },
      concurrency: { type: 'string' },
    },
  })
  const flags: ProofFlags = {
    mockAgent: values['mock-agent'],
    fakeSignIns: values['fake-sign-ins'],
    auth: values.auth,
    privateNetwork: values['private-network'],
  }
  const colorScheme: ProofColorScheme = values.light ? 'light' : 'dark'
  return { values, positionals, flags, colorScheme }
}

async function withProofRuntime<Result>(
  options: Pick<RunOptions, 'flags' | 'fresh' | 'cleanWorkspace' | 'built' | 'rebuild'>,
  work: (runtime: ProofRuntime, webUrl: string, builtServer: BuiltProofServer | undefined) => Promise<Result>,
): Promise<Result> {
  const runtime = await connectOrStartProofRuntime(
    worktreeRoot,
    options.flags,
    options.fresh,
    options.cleanWorkspace,
  )
  let builtServer: BuiltProofServer | undefined
  try {
    if (options.built) {
      builtServer = await startBuiltProofServer({
        worktreeRoot,
        engineUrl: runtime.engineUrl,
        authMode: options.flags.auth,
        rebuild: options.rebuild,
      })
    }
    return await work(runtime, builtServer?.url ?? runtime.webUrl, builtServer)
  } finally {
    builtServer?.close()
    await runtime.close()
  }
}

function defaultOutDir(): string {
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-')
  return join(worktreeRoot, '.etlo-dev/proof', stamp)
}

async function runQuickCommand<Payload extends Record<string, unknown>>(
  options: RunOptions,
  action: (session: ProofSessionPage) => Promise<Payload>,
) {
  const startedAt = performance.now()
  await withProofRuntime(options, async (runtime, webUrl) => {
    const session = await openProofSessionPage(runtime.browser, {
      baseUrl: webUrl,
      outDir: options.outDir,
      width: options.width,
      height: options.height,
      colorScheme: options.colorScheme,
      authMode: options.flags.auth,
    })
    try {
      await session.goto(options.target)
      const payload = await action(session)
      console.log(
        JSON.stringify(
          {
            reusedDaemon: runtime.reusedDaemon,
            built: options.built,
            elapsedMs: Math.round(performance.now() - startedAt),
            ...payload,
            errors: session.errors,
          },
          null,
          2,
        ),
      )
    } finally {
      await session.close()
    }
  })
}

async function runScriptCommand(options: RunOptions) {
  const startedAt = performance.now()
  const absoluteScript = resolve(options.target)
  const imported = (await import(Bun.pathToFileURL(absoluteScript).href)) as { default?: ProofFn }
  const proofFn = imported.default
  if (typeof proofFn !== 'function') {
    throw new Error(`Proof script ${absoluteScript} must export a default async function (use defineProof).`)
  }
  await mkdir(options.outDir, { recursive: true })
  await withProofRuntime(options, async (runtime, webUrl) => {
    const mocks: MockApiServer[] = []
    const opened: ProofSessionPage[] = []
    let snapCount = 0
    const nextSnapIndex = () => ++snapCount
    try {
      const openPage: ProofContext['newPage'] = async (overrides) => {
        const session = await openProofSessionPage(runtime.browser, {
          baseUrl: webUrl,
          outDir: options.outDir,
          colorScheme: options.colorScheme,
          authMode: options.flags.auth,
          nextSnapIndex,
          ...overrides,
        })
        opened.push(session)
        return session
      }
      const primary = await openPage()
      try {
        const result = await proofFn({
          page: primary.page,
          webUrl,
          engineUrl: runtime.engineUrl,
          outDir: options.outDir,
          notes: runtime.notes,
          errors: primary.errors,
          captures: primary.captures,
          goto: primary.goto,
          settled: primary.settled,
          go: primary.go,
          openSettings: primary.openSettings,
          inspect: primary.inspect,
          snapshot: primary.snapshot,
          act: primary.act,
          query: primary.query,
          checkPattern: primary.checkPattern,
          auditPatterns: primary.auditPatterns,
          uiSdkReport: primary.uiSdkReport,
          telemetry: primary.telemetry,
          resetTelemetry: primary.resetTelemetry,
          freezeClock: primary.freezeClock,
          audit: primary.audit,
          snap: primary.snap,
          gridlines: primary.gridlines,
          clearErrors: primary.clearErrors,
          assertNoErrors: primary.assertNoErrors,
          api: createEngineApi(runtime.engineUrl),
          mockApi: (handler) => {
            const mock = startMockApi(handler)
            mocks.push(mock)
            return mock
          },
          newPage: openPage,
        })
        console.log(
          JSON.stringify(
            {
              ok: true,
              reusedDaemon: runtime.reusedDaemon,
              built: options.built,
              elapsedMs: Math.round(performance.now() - startedAt),
              outDir: options.outDir,
              captures: opened.flatMap((session) => session.captures),
              errors: {
                console: opened.flatMap((session) => session.errors.console),
                page: opened.flatMap((session) => session.errors.page),
                http: opened.flatMap((session) => session.errors.http),
                csp: opened.flatMap((session) => session.errors.csp),
              },
              result,
            },
            null,
            2,
          ),
        )
      } catch (error) {
        const details = await primary.diagnostics().catch(() => 'Unavailable')
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`${message}\n\n--- Proof diagnostics ---\n${details}`, { cause: error })
      }
    } finally {
      for (const mock of mocks) mock.close()
      for (const session of opened) await session.close().catch(() => {})
    }
  })
}

async function runInlineCommand(options: Omit<RunOptions, 'target'>) {
  const source = await Bun.stdin.text()
  if (source.trim().length === 0) {
    throw new Error(
      "No proof script received on stdin. Pipe code via heredoc, e.g. bun run proof - <<'EOF' ... EOF",
    )
  }
  const dir = await mkdtemp(join(tmpdir(), 'etlo-proof-inline-'))
  const file = join(dir, 'proof.ts')
  try {
    await writeFile(file, wrapInlineProofSource(source), 'utf8')
    await runScriptCommand({ ...options, target: file })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function assertValidStdinInvocation(stdinFlag: boolean, command: string | undefined) {
  if (stdinFlag && command && command !== '-') {
    throw new Error(
      `Cannot combine --stdin with script path "${command}". Omit the script path (use "bun run proof --stdin" or "bun run proof -") or drop --stdin.`,
    )
  }
}

async function runStatusCommand() {
  const state = await readDaemonState(worktreeRoot)
  if (!state) {
    console.log(JSON.stringify({ running: false }))
    return
  }
  const alive = await isDaemonAlive(state, 800)
  console.log(JSON.stringify({ running: alive, ...state }, null, 2))
}

async function runSnapCommand(options: RunOptions, selector: string | undefined, expandScroll: boolean) {
  const snapOptions: SnapOptions = selector ? { selector, expandScroll } : {}
  const label = sanitizeProofUrl(options.target)
  await runQuickCommand(options, async (session) => ({
    capture: await session.snap(label, snapOptions),
  }))
}

async function runGridlinesCommand(options: RunOptions, selector: string | undefined) {
  const label = `${sanitizeProofUrl(options.target)}-gridlines`
  await runQuickCommand(options, async (session) => ({
    gridlines: await session.gridlines(label, selector ? { selector } : {}),
  }))
}

async function runSpecimenCommand(options: RunOptions) {
  await runQuickCommand({ ...options, target: '/?specimen=components' }, async (session) => {
    const report = await runSpecimenAudit(session)
    const gridlines = await session.gridlines('specimen-gridlines')
    const failures = [
      ...collectSpecimenFailures(report),
      ...gridlines.report.issues.map((issue) => `gridlines ${issue.kind} (${issue.target}): ${issue.detail}`),
    ]
    if (failures.length > 0) {
      throw new Error(`Specimen audit failed:\n- ${failures.join('\n- ')}`)
    }
    session.assertNoErrors()
    return {
      ok: true,
      patterns: report.patterns,
      overlays: report.overlays.map(({ name, opened, violations, patternResult }) => ({
        name,
        opened,
        violations,
        patternOk: patternResult?.ok ?? null,
      })),
      baseViolations: report.baseAudit.violations.length,
      snapshotBytes: report.snapshotBytes,
      gridlines,
    }
  })
}

async function runPatternsCommand(options: RunOptions, selector: string | undefined) {
  await runQuickCommand(options, async (session) => ({
    patterns: await session.auditPatterns(selector),
    uiSdk: await session.uiSdkReport(),
  }))
}

async function runWalkCommand(
  options: Omit<RunOptions, 'target'>,
  routeArg: string | undefined,
  walkConfig: { steps: number; seed: number; shrink: boolean; failOnWarnings: boolean },
) {
  await mkdir(options.outDir, { recursive: true })
  const routes = routeArg ? [routeArg] : DEFAULT_WALK_ROUTES
  const report = await withProofRuntime(options, (runtime, webUrl) =>
    runSemanticWalk({
      browser: runtime.browser,
      webUrl,
      outDir: options.outDir,
      width: options.width,
      height: options.height,
      colorScheme: options.colorScheme,
      authMode: options.flags.auth,
      seed: walkConfig.seed,
      steps: walkConfig.steps,
      routes,
      shrink: walkConfig.shrink,
    }),
  )
  console.log(JSON.stringify(report, null, 2))
  if (report.hardFailures > 0 || (walkConfig.failOnWarnings && report.warnings > 0)) {
    throw new Error(
      `Semantic walk found ${report.hardFailures} hard failure(s) and ${report.warnings} warning(s) (seed=${report.seed}).`,
    )
  }
}

async function runSuiteCommand(
  options: Omit<RunOptions, 'target'>,
  targets: readonly string[],
  concurrency: number,
) {
  const files = await discoverProofFiles(worktreeRoot, targets)
  if (files.length === 0) {
    throw new Error(
      `No *.proof.ts files found${targets.length > 0 ? ` in ${targets.join(', ')}` : ' in scripts/proof/suites or apps/desktop/src'}.`,
    )
  }
  await mkdir(options.outDir, { recursive: true })
  const report = await withProofRuntime(options, (runtime, webUrl) =>
    runProofSuite({
      worktreeRoot,
      files,
      runtime,
      webUrl,
      outDir: options.outDir,
      colorScheme: options.colorScheme,
      authMode: options.flags.auth,
      built: options.built,
      concurrency,
    }),
  )
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) {
    throw new Error(`Proof suite failed: ${report.failed} of ${report.total} proof(s) failed.`)
  }
}

type ParsedCli = ReturnType<typeof parseProofCli>

async function dispatchProofCommand(
  command: string,
  argument: string | undefined,
  parsed: ParsedCli,
  shared: Omit<RunOptions, 'target'>,
) {
  const target = argument ?? '/'
  const baseOptions = (nextTarget: string): RunOptions => ({ target: nextTarget, ...shared })
  switch (command) {
    case 'up':
      await runWarmDaemon(worktreeRoot, parsed.flags, Number(parsed.values['idle-minutes'] || 20))
      return
    case 'down':
      console.log(JSON.stringify({ stopped: await stopProofDaemon(worktreeRoot) }))
      return
    case 'status':
      await runStatusCommand()
      return
    case 'inspect':
      await runQuickCommand(baseOptions(target), async (session) => ({
        inspection: await session.inspect(),
      }))
      return
    case 'snapshot':
      await runQuickCommand(baseOptions(target), async (session) => ({
        components: await session.snapshot(),
      }))
      return
    case 'snap':
      await runSnapCommand(baseOptions(target), parsed.values.selector, parsed.values['expand-scroll'])
      return
    case 'gridlines':
      await runGridlinesCommand(baseOptions(target), parsed.values.selector)
      return
    case 'patterns':
      await runPatternsCommand(baseOptions(target), parsed.values.selector)
      return
    case 'specimen':
      await runSpecimenCommand(baseOptions('/?specimen=components'))
      return
    case 'walk':
      await runWalkCommand(shared, argument, {
        steps: Math.max(1, Number(parsed.values.steps || 60)),
        seed: Number(parsed.values.seed || 1337),
        shrink: !parsed.values['no-shrink'],
        failOnWarnings: parsed.values['fail-on-warnings'],
      })
      return
    case 'run':
      await runSuiteCommand(
        shared,
        parsed.positionals.slice(1),
        Math.max(1, Number(parsed.values.concurrency || 6)),
      )
      return
    default:
      await runScriptCommand(baseOptions(command))
  }
}

async function main() {
  const parsed = parseProofCli(process.argv.slice(2))
  const [command, argument] = parsed.positionals
  const outDir = parsed.values.out ? resolve(parsed.values.out) : defaultOutDir()
  const viewport = parseViewportFlag(parsed.values.viewport)
  const shared = {
    flags: parsed.flags,
    fresh: parsed.values.fresh,
    cleanWorkspace: parsed.values['clean-workspace'],
    built: parsed.values.built,
    rebuild: parsed.values.rebuild,
    width: viewport.width,
    height: viewport.height,
    colorScheme: parsed.colorScheme,
    outDir,
  }
  if (parsed.values.stdin || command === '-') {
    assertValidStdinInvocation(parsed.values.stdin, command)
    await runInlineCommand(shared)
    return
  }
  if (!command) {
    throw new Error(
      'Usage: bun run proof <script.ts> | - | --stdin | up | status | down | run [targets...] [--built] [--concurrency N] | walk [path] [--steps N] [--seed N] | patterns [path] | inspect [path] | snapshot [path] | snap [path] [--selector ...] [--expand-scroll] | gridlines [path] [--selector ...] | specimen',
    )
  }
  await dispatchProofCommand(command, argument, parsed, shared)
}

if (import.meta.main) {
  await main()
}
