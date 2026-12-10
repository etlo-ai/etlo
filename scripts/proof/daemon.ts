import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import {
  startIsolatedBrowserServer,
  validateModes,
  type BrowserServerOptions,
  type StartedBrowserServer,
} from '../dev-isolated'
import { isProcessAlive } from '../process-utils'
import { launchChromeProcess, type LaunchedChrome } from './chrome'
import { cloneWorkspace } from './helpers'
import { openProofSessionPage } from './session'

export interface ProofFlags {
  mockAgent: boolean
  fakeSignIns: boolean
  auth: boolean
  privateNetwork: boolean
}

export interface ProofNotes {
  fakeSignIns?: { claude: string; chatgpt: string }
  signIn?: { email: string; password: string }
}

export interface ProofDaemonState {
  pid: number
  worktree: string
  webUrl: string
  engineUrl: string
  chromeWsUrl: string
  flags: ProofFlags
  notes: ProofNotes
  startedAt: string
}

interface ProofDaemonStartingState {
  pid: number
  flags: ProofFlags
}

function daemonStatePath(worktree: string): string {
  return join(worktree, '.etlo-dev/proof-daemon.json')
}

function daemonStartingPath(worktree: string): string {
  return join(worktree, '.etlo-dev/proof-daemon.starting')
}

function chromeHttpOrigin(wsUrl: string): string {
  return wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '')
}

export function sameFlags(left: ProofFlags, right: ProofFlags): boolean {
  return (
    left.mockAgent === right.mockAgent &&
    left.fakeSignIns === right.fakeSignIns &&
    left.auth === right.auth &&
    left.privateNetwork === right.privateNetwork
  )
}

export async function readDaemonState(worktree: string): Promise<ProofDaemonState | undefined> {
  const path = daemonStatePath(worktree)
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(await readFile(path, 'utf8')) as ProofDaemonState
  } catch {
    return undefined
  }
}

async function probeEndpoint(url: string, timeoutMs = 800): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return response.ok
  } catch {
    return false
  }
}

export async function isDaemonAlive(state: ProofDaemonState, waitForReloadMs = 3_000): Promise<boolean> {
  if (!isProcessAlive(state.pid)) return false
  const chromeOk = await probeEndpoint(`${chromeHttpOrigin(state.chromeWsUrl)}/json/version`)
  if (!chromeOk) return false
  const deadline = performance.now() + waitForReloadMs
  while (performance.now() < deadline) {
    if (await probeEndpoint(`${state.engineUrl}/api/version`)) return true
    if (!isProcessAlive(state.pid)) return false
    await Bun.sleep(100)
  }
  return false
}

async function readStartingState(worktree: string): Promise<ProofDaemonStartingState | undefined> {
  const path = daemonStartingPath(worktree)
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(await readFile(path, 'utf8')) as ProofDaemonStartingState
  } catch {
    return undefined
  }
}

type StartingDaemonStatus = 'none' | 'ready' | 'busy'

async function readLiveStartingState(worktree: string): Promise<ProofDaemonStartingState | undefined> {
  const starting = await readStartingState(worktree)
  if (!starting) return undefined
  if (isProcessAlive(starting.pid)) return starting
  await rm(daemonStartingPath(worktree), { force: true })
  return undefined
}

async function waitForStartingDaemon(worktree: string, flags: ProofFlags): Promise<StartingDaemonStatus> {
  const starting = await readLiveStartingState(worktree)
  if (!starting) return 'none'
  if (!sameFlags(starting.flags, flags)) return 'busy'
  const deadline = performance.now() + 15_000
  while (performance.now() < deadline && isProcessAlive(starting.pid)) {
    if (await readDaemonState(worktree)) return 'ready'
    await Bun.sleep(100)
  }
  return isProcessAlive(starting.pid) ? 'busy' : 'none'
}

export async function stopProofDaemon(worktree: string): Promise<boolean> {
  const state = await readDaemonState(worktree)
  const starting = await readStartingState(worktree)
  const pid = state?.pid ?? starting?.pid
  if (!pid) return false
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    void 0
  }
  const deadline = performance.now() + 2_000
  while (performance.now() < deadline && isProcessAlive(pid)) {
    await Bun.sleep(25)
  }
  await rm(daemonStatePath(worktree), { force: true })
  await rm(daemonStartingPath(worktree), { force: true })
  return true
}

async function prepareEphemeralWorkspace(
  worktree: string,
  isolate: boolean,
  cleanWorkspace = false,
): Promise<{
  workspacePath: string | undefined
  secretsKeyFile: string | undefined
  signInsDir: string | undefined
  cleanup: () => Promise<void>
}> {
  if (!isolate && !cleanWorkspace) {
    return {
      workspacePath: undefined,
      secretsKeyFile: undefined,
      signInsDir: undefined,
      cleanup: async () => {},
    }
  }
  const tempRoot = await mkdtemp(join(tmpdir(), 'etlo-proof-ws-'))
  const dest = join(tempRoot, 'workspace')
  const source = join(worktree, '.etlo')
  if (!cleanWorkspace && existsSync(source)) await cloneWorkspace(source, dest)
  else await mkdir(dest, { recursive: true })
  return {
    workspacePath: dest,
    secretsKeyFile: join(tempRoot, 'secrets.key'),
    signInsDir: join(tempRoot, 'sign-ins'),
    cleanup: async () => {
      await rm(tempRoot, { recursive: true, force: true })
    },
  }
}

async function startServerAndChrome(
  options: BrowserServerOptions,
): Promise<{ server: StartedBrowserServer; chrome: LaunchedChrome }> {
  const [serverResult, chromeResult] = await Promise.allSettled([
    startIsolatedBrowserServer(options),
    launchChromeProcess(),
  ])
  if (serverResult.status === 'fulfilled' && chromeResult.status === 'fulfilled') {
    return { server: serverResult.value, chrome: chromeResult.value }
  }
  if (chromeResult.status === 'fulfilled') await chromeResult.value.close().catch(() => {})
  if (serverResult.status === 'fulfilled') await serverResult.value.close().catch(() => {})
  if (serverResult.status === 'rejected') throw serverResult.reason
  throw (chromeResult as PromiseRejectedResult).reason
}

export interface ProofRuntime {
  webUrl: string
  engineUrl: string
  notes: ProofNotes
  browser: Browser
  reusedDaemon: boolean
  close: () => Promise<void>
}

async function tryAttachWarmDaemon(
  existing: ProofDaemonState,
  flags: ProofFlags,
): Promise<ProofRuntime | undefined> {
  if (!sameFlags(existing.flags, flags)) return undefined
  if (!(await isDaemonAlive(existing))) return undefined
  const browser = await chromium.connectOverCDP(existing.chromeWsUrl)
  return {
    webUrl: existing.webUrl,
    engineUrl: existing.engineUrl,
    notes: existing.notes,
    browser,
    reusedDaemon: true,
    close: async () => {
      await browser.close()
    },
  }
}

async function startEphemeralProofRuntime(
  worktree: string,
  flags: ProofFlags,
  isolate: boolean,
  cleanWorkspace = false,
): Promise<ProofRuntime> {
  const isolated = await prepareEphemeralWorkspace(worktree, isolate, cleanWorkspace)
  let server: StartedBrowserServer | undefined
  let chrome: LaunchedChrome | undefined
  try {
    const started = await startServerAndChrome({
      modes: flags,
      privateNetwork: flags.privateNetwork,
      watch: false,
      quietVite: true,
      workspace: isolated.workspacePath,
      secretsKeyFile: isolated.secretsKeyFile,
      signInsDir: isolated.signInsDir,
    })
    server = started.server
    chrome = started.chrome
    const browser = await chromium.connectOverCDP(chrome.wsUrl)
    return {
      webUrl: server.webUrl,
      engineUrl: server.engineUrl,
      notes: server.notes,
      browser,
      reusedDaemon: false,
      close: async () => {
        await browser.close().catch(() => {})
        await chrome?.close()
        await server?.close()
        await isolated.cleanup()
      },
    }
  } catch (error) {
    await chrome?.close().catch(() => {})
    await server?.close().catch(() => {})
    await isolated.cleanup()
    throw error
  }
}

const AUTO_DAEMON_IDLE_MINUTES = 10
const AUTO_DAEMON_BOOT_MS = 25_000

export function daemonArgsForFlags(flags: ProofFlags, idleMinutes = AUTO_DAEMON_IDLE_MINUTES): string[] {
  return [
    'up',
    '--idle-minutes',
    String(idleMinutes),
    ...(flags.mockAgent ? ['--mock-agent'] : []),
    ...(flags.fakeSignIns ? ['--fake-sign-ins'] : []),
    ...(flags.auth ? ['--auth'] : []),
    ...(flags.privateNetwork ? ['--private-network'] : []),
  ]
}

async function tryStartAutoWarmDaemon(
  worktree: string,
  flags: ProofFlags,
): Promise<ProofRuntime | undefined> {
  if (process.env.ETLO_PROOF_NO_AUTO_DAEMON === '1') return undefined
  const proofEntry = join(import.meta.dir, '../proof.ts')
  const child = Bun.spawn([process.execPath, proofEntry, ...daemonArgsForFlags(flags)], {
    cwd: worktree,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    detached: true,
  })
  child.unref()
  const deadline = performance.now() + AUTO_DAEMON_BOOT_MS
  while (performance.now() < deadline && isProcessAlive(child.pid)) {
    const state = await readDaemonState(worktree)
    if (state) {
      const attached = await tryAttachWarmDaemon(state, flags)
      if (attached) return attached
    }
    await Bun.sleep(100)
  }
  return undefined
}

async function tryConnectWarmDaemon(
  worktree: string,
  flags: ProofFlags,
  existing: ProofDaemonState | undefined,
  startingBusy: boolean,
): Promise<ProofRuntime | undefined> {
  if (existing) return tryAttachWarmDaemon(existing, flags)
  if (!startingBusy) return tryStartAutoWarmDaemon(worktree, flags)
  return undefined
}

export async function connectOrStartProofRuntime(
  worktree: string,
  flags: ProofFlags,
  fresh: boolean,
  cleanWorkspace = false,
): Promise<ProofRuntime> {
  validateModes(flags)
  if (cleanWorkspace) {
    return startEphemeralProofRuntime(worktree, flags, true, true)
  }
  const startingBusy = fresh
    ? (await readLiveStartingState(worktree)) !== undefined
    : (await waitForStartingDaemon(worktree, flags)) === 'busy'
  const existing = await readLiveDaemonState(worktree)
  if (!fresh) {
    const warm = await tryConnectWarmDaemon(worktree, flags, existing, startingBusy)
    if (warm) return warm
  }
  return startEphemeralProofRuntime(worktree, flags, fresh || existing !== undefined || startingBusy)
}

async function prewarmVite(wsUrl: string, webUrl: string, worktree: string, authMode: boolean) {
  const browser = await chromium.connectOverCDP(wsUrl)
  try {
    const session = await openProofSessionPage(browser, {
      baseUrl: webUrl,
      outDir: join(worktree, '.etlo-dev/proof'),
      authMode,
    })
    try {
      await session.goto('/?view=data')
    } finally {
      await session.close()
    }
  } finally {
    await browser.close()
  }
}

async function hasActiveProofTabs(wsUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${chromeHttpOrigin(wsUrl)}/json/list`, {
      signal: AbortSignal.timeout(800),
    })
    if (!response.ok) return false
    const targets = (await response.json()) as { type?: string; url?: string }[]
    return targets.some((target) => target.type === 'page' && target.url && target.url !== 'about:blank')
  } catch {
    return false
  }
}

async function readLiveDaemonState(worktree: string): Promise<ProofDaemonState | undefined> {
  const existing = await readDaemonState(worktree)
  if (!existing) return undefined
  if (isProcessAlive(existing.pid)) return existing
  await rm(daemonStatePath(worktree), { force: true })
  return undefined
}

async function closeStartedDaemon(
  worktree: string,
  started: { server: StartedBrowserServer; chrome: LaunchedChrome } | undefined,
) {
  const chromeClosed = started?.chrome.close().catch(() => {})
  const serverClosed = started?.server.close().catch(() => {})
  await Promise.all([
    chromeClosed,
    serverClosed,
    rm(daemonStatePath(worktree), { force: true }),
    rm(daemonStartingPath(worktree), { force: true }),
  ])
}

function bindDaemonSignals(onSignal: () => void) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.removeAllListeners(signal)
    process.on(signal, onSignal)
  }
}

export async function runWarmDaemon(worktree: string, flags: ProofFlags, idleMinutes = 20): Promise<never> {
  validateModes(flags)
  await stopProofDaemon(worktree)
  await mkdir(join(worktree, '.etlo-dev'), { recursive: true })
  await writeFile(daemonStartingPath(worktree), JSON.stringify({ pid: process.pid, flags }))

  let stopping = false
  let startupInFlight = true
  let started: { server: StartedBrowserServer; chrome: LaunchedChrome } | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  async function shutdown() {
    if (stopping) return
    stopping = true
    clearTimeout(idleTimer)
    if (startupInFlight && !started) {
      await rm(daemonStartingPath(worktree), { force: true })
      return
    }
    await closeStartedDaemon(worktree, started)
    process.exit(0)
  }

  const onSignal = () => void shutdown()
  bindDaemonSignals(onSignal)

  try {
    started = await startServerAndChrome({
      modes: flags,
      privateNetwork: flags.privateNetwork,
      watch: true,
      quietVite: true,
    })
    bindDaemonSignals(onSignal)
    if (stopping) {
      await closeStartedDaemon(worktree, started)
      process.exit(0)
    }
    await prewarmVite(started.chrome.wsUrl, started.server.webUrl, worktree, flags.auth)
    startupInFlight = false
  } catch (error) {
    await closeStartedDaemon(worktree, started)
    if (stopping) process.exit(0)
    throw error
  }
  const { server, chrome } = started

  const state: ProofDaemonState = {
    pid: process.pid,
    worktree,
    webUrl: server.webUrl,
    engineUrl: server.engineUrl,
    chromeWsUrl: chrome.wsUrl,
    flags,
    notes: server.notes,
    startedAt: new Date().toISOString(),
  }
  await writeFile(daemonStatePath(worktree), JSON.stringify(state, null, 2))
  await rm(daemonStartingPath(worktree), { force: true })
  console.log(`ETLO_PROOF ${JSON.stringify(state)}`)

  function scheduleIdleCheck() {
    idleTimer = setTimeout(() => {
      void (async () => {
        if (await hasActiveProofTabs(chrome.wsUrl)) {
          scheduleIdleCheck()
          return
        }
        await shutdown()
      })()
    }, idleMinutes * 60_000)
    idleTimer.unref()
  }
  scheduleIdleCheck()
  await server.exited
  await shutdown()
  process.exit(0)
}
