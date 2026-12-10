import { existsSync } from 'node:fs'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ProofContext, ProofFn } from '../proof'
import type { ProofRuntime } from './daemon'
import { createEngineApi, startMockApi, type MockApiServer } from './helpers'
import {
  openProofSessionPage,
  type ProofColorScheme,
  type ProofErrors,
  type ProofSessionPage,
} from './session'

interface ProofSuiteEntry {
  file: string
  ok: boolean
  elapsedMs: number
  captures: number
  errors: ProofErrors
  result?: unknown
  failure?: string
}

export interface ProofSuiteRunReport {
  ok: boolean
  built: boolean
  reusedDaemon: boolean
  concurrency: number
  elapsedMs: number
  total: number
  passed: number
  failed: number
  entries: ProofSuiteEntry[]
}

const DEFAULT_PROOF_DIRS = ['scripts/proof/suites', 'apps/desktop/src'] as const
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron', 'release', '.git'])

async function walkProofFiles(dir: string, found: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await walkProofFiles(full, found)
    } else if (entry.isFile() && entry.name.endsWith('.proof.ts')) {
      found.push(full)
    }
  }
}

export async function discoverProofFiles(
  worktreeRoot: string,
  targets: readonly string[],
): Promise<string[]> {
  const roots =
    targets.length > 0
      ? targets.map((target) => resolve(worktreeRoot, target))
      : DEFAULT_PROOF_DIRS.map((dir) => join(worktreeRoot, dir))
  const found: string[] = []
  for (const target of roots) {
    if (!existsSync(target)) continue
    const info = await stat(target)
    if (info.isFile()) {
      found.push(target)
    } else if (info.isDirectory()) {
      await walkProofFiles(target, found)
    }
  }
  return [...new Set(found)].sort()
}

export async function runWithConcurrency<Input, Output>(
  items: readonly Input[],
  concurrency: number,
  worker: (item: Input, index: number) => Promise<Output>,
): Promise<Output[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1))
  const results = Array.from<Output>({ length: items.length })
  let nextIndex = 0
  async function runWorker() {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await worker(items[index] as Input, index)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

function buildProofContext(
  primary: ProofSessionPage,
  runtime: ProofRuntime,
  webUrl: string,
  outDir: string,
  openPage: ProofContext['newPage'],
  mocks: MockApiServer[],
): ProofContext {
  return {
    page: primary.page,
    webUrl,
    engineUrl: runtime.engineUrl,
    outDir,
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
  }
}

async function runOneProofFile(options: {
  worktreeRoot: string
  file: string
  runtime: ProofRuntime
  webUrl: string
  outDir: string
  colorScheme: ProofColorScheme
  authMode: boolean
}): Promise<ProofSuiteEntry> {
  const startedAt = performance.now()
  const label = relative(options.worktreeRoot, options.file)
  const fileOutDir = join(options.outDir, label.replaceAll(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, ''))
  await mkdir(fileOutDir, { recursive: true })
  const mocks: MockApiServer[] = []
  const opened: ProofSessionPage[] = []
  let snapCount = 0
  const nextSnapIndex = () => ++snapCount
  const openPage: ProofContext['newPage'] = async (overrides) => {
    const session = await openProofSessionPage(options.runtime.browser, {
      baseUrl: options.webUrl,
      outDir: fileOutDir,
      colorScheme: options.colorScheme,
      authMode: options.authMode,
      nextSnapIndex,
      ...overrides,
    })
    opened.push(session)
    return session
  }
  const primary = await openPage()
  try {
    const imported = (await import(pathToFileURL(options.file).href)) as { default?: ProofFn }
    if (typeof imported.default !== 'function') {
      throw new Error(`Proof file ${label} must export a default async function (use defineProof).`)
    }
    const context = buildProofContext(primary, options.runtime, options.webUrl, fileOutDir, openPage, mocks)
    const result = await imported.default(context)
    return {
      file: label,
      ok: true,
      elapsedMs: Math.round(performance.now() - startedAt),
      captures: opened.reduce((sum, s) => sum + s.captures.length, 0),
      errors: {
        console: opened.flatMap((s) => s.errors.console),
        page: opened.flatMap((s) => s.errors.page),
        http: opened.flatMap((s) => s.errors.http),
        csp: opened.flatMap((s) => s.errors.csp),
      },
      result,
    }
  } catch (error) {
    const details = await primary.diagnostics().catch(() => '')
    const message = error instanceof Error ? error.message : String(error)
    return {
      file: label,
      ok: false,
      elapsedMs: Math.round(performance.now() - startedAt),
      captures: opened.reduce((sum, s) => sum + s.captures.length, 0),
      errors: {
        console: opened.flatMap((s) => s.errors.console),
        page: opened.flatMap((s) => s.errors.page),
        http: opened.flatMap((s) => s.errors.http),
        csp: opened.flatMap((s) => s.errors.csp),
      },
      failure: details ? `${message}\n${details}` : message,
    }
  } finally {
    for (const mock of mocks) mock.close()
    for (const session of opened) await session.close().catch(() => {})
  }
}

export async function runProofSuite(options: {
  worktreeRoot: string
  files: readonly string[]
  runtime: ProofRuntime
  webUrl: string
  outDir: string
  colorScheme: ProofColorScheme
  authMode: boolean
  built: boolean
  concurrency: number
}): Promise<ProofSuiteRunReport> {
  const startedAt = performance.now()
  const entries = await runWithConcurrency(options.files, options.concurrency, (file) =>
    runOneProofFile({
      worktreeRoot: options.worktreeRoot,
      file,
      runtime: options.runtime,
      webUrl: options.webUrl,
      outDir: options.outDir,
      colorScheme: options.colorScheme,
      authMode: options.authMode,
    }),
  )
  const failed = entries.filter((entry) => !entry.ok).length
  return {
    ok: failed === 0,
    built: options.built,
    reusedDaemon: options.runtime.reusedDaemon,
    concurrency: options.concurrency,
    elapsedMs: Math.round(performance.now() - startedAt),
    total: entries.length,
    passed: entries.length - failed,
    failed,
    entries,
  }
}
