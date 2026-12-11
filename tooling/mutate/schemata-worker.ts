import { plugin } from 'bun'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'

interface WorkerCommandRun {
  kind: 'run'
  mutantNum: number
  testIndices: number[]
}

interface WorkerCommandQuit {
  kind: 'quit'
}

type WorkerCommand = WorkerCommandRun | WorkerCommandQuit

type ShimModule = typeof import('./test-shim.ts')

const targetSuffix = (process.env.SCHEMATA_TARGET_SUFFIX ?? '').replaceAll('\\', '/')
const schemataPath = process.env.SCHEMATA_CODE_PATH ?? ''
const testFile = resolve(process.env.SCHEMATA_TEST_FILE ?? '')
const mutantCount = Number(process.env.SCHEMATA_MUTANT_COUNT ?? '0')
const skipBaseline = process.env.SCHEMATA_SKIP_BASELINE === '1'
const shimPath = realpathSync(resolve(import.meta.dir, 'test-shim.ts'))

const schemataCode = readFileSync(schemataPath, 'utf8')
const escaped = targetSuffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const targetFilter = new RegExp(`(?:^|/)${escaped}$`)
const targetLoader = targetSuffix.endsWith('.tsx') ? 'tsx' : 'ts'
const BUN_TEST_IMPORT = /from\s+(['"])bun:test\1/g

plugin({
  name: 'etlo-schemata-worker',
  setup(build) {
    build.onLoad({ filter: targetFilter }, () => ({
      contents: schemataCode,
      loader: targetLoader,
    }))
    build.onLoad({ filter: /\.tsx?$/ }, (args) => {
      const fileLoader = args.path.endsWith('.tsx') ? 'tsx' : 'ts'
      const src = readFileSync(args.path, 'utf8')
      if (args.path === shimPath || args.path.includes('node_modules') || !src.includes('bun:test')) {
        return { contents: src, loader: fileLoader }
      }
      return {
        contents: src.replace(BUN_TEST_IMPORT, `from ${JSON.stringify(shimPath)}`),
        loader: fileLoader,
      }
    })
  },
})

let activeReject: ((err: unknown) => void) | null = null
let activeAsyncErr: unknown = null
let sawAsyncError = false

function onAsyncError(err: unknown): void {
  activeAsyncErr = err
  sawAsyncError = true
  const reject = activeReject
  activeReject = null
  if (reject) reject(err)
}

process.on('unhandledRejection', onAsyncError)
process.on('uncaughtException', onAsyncError)

const globals = globalThis as Record<string, unknown>
const hits = new Uint8Array(mutantCount + 1)
globals.__ETLO_M__ = 0
globals.__ETLO_H__ = hits

function collectHits(): number[] {
  const out: number[] = []
  for (let i = 1; i <= mutantCount; i++) {
    if (hits[i]) {
      out.push(i)
      hits[i] = 0
    }
  }
  return out
}

function sendMessage(msg: unknown): void {
  process.send?.(msg)
}

async function runWithAsyncGuard(
  shim: ShimModule,
  entry: ShimModule['registeredTests'][number],
): Promise<void> {
  activeAsyncErr = null
  const asyncFailure = new Promise<never>((_, reject) => {
    activeReject = reject
  })
  asyncFailure.catch(() => undefined)
  try {
    await Promise.race([shim.runSingleTest(entry), asyncFailure])
    if (activeAsyncErr !== null) {
      throw activeAsyncErr instanceof Error ? activeAsyncErr : new Error(String(activeAsyncErr))
    }
  } finally {
    activeReject = null
    activeAsyncErr = null
  }
}

async function runCommand(shim: ShimModule, cmd: WorkerCommand): Promise<boolean> {
  if (cmd.kind === 'quit') {
    await shim.runAllAfterAlls()
    return true
  }
  globals.__ETLO_M__ = cmd.mutantNum
  sawAsyncError = false
  let killed = false
  let killedByTest = -1
  for (const idx of cmd.testIndices) {
    const entry = shim.registeredTests[idx]
    if (!entry) continue
    try {
      await runWithAsyncGuard(shim, entry)
    } catch {
      killed = true
      killedByTest = idx
      break
    }
  }
  globals.__ETLO_M__ = 0
  sendMessage({ kind: 'result', mutantNum: cmd.mutantNum, killed, killedByTest, tainted: sawAsyncError })
  return false
}

async function main(): Promise<void> {
  const shim = (await import(shimPath)) as ShimModule
  await import(testFile)
  const importTimeIds = collectHits()

  await shim.runAllBeforeAlls()
  const beforeAllIds = collectHits()

  const baselineTests: { idx: number; ms: number; hits: number[] }[] = []
  if (!skipBaseline) {
    for (const entry of shim.registeredTests) {
      if (entry.skip) continue
      hits.fill(0)
      const startedAt = performance.now()
      try {
        await runWithAsyncGuard(shim, entry)
      } catch (err) {
        sendMessage({
          kind: 'baseline-error',
          test: entry.name,
          error: String(err instanceof Error ? err.message : err),
        })
        process.exit(2)
      }
      baselineTests.push({
        idx: entry.index,
        ms: Math.round(performance.now() - startedAt),
        hits: collectHits(),
      })
    }
  }

  globals.__ETLO_H__ = null
  process.on('message', (raw: unknown) => {
    void (async () => {
      const shouldQuit = await runCommand(shim, raw as WorkerCommand)
      if (shouldQuit) process.exit(0)
    })()
  })
  sendMessage({ kind: 'ready', importTimeIds, beforeAllIds, tests: baselineTests })
}

await main()
