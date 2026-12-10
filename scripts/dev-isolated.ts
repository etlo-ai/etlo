import { mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { ENGINE_READY_NOTE } from '../apps/desktop/electron/engine-ready'
import { electronEnv, prepareElectron } from '../apps/desktop/scripts/electron-dev'

const root = join(import.meta.dir, '..')
const workspace = join(root, '.etlo')
const electronData = join(root, '.etlo-electron')
const authData = join(root, '.etlo-dev/auth')
const signInsData = join(root, '.etlo-dev/sign-ins')

const ENGINE_READY = 'ETLO_READY '
export const DEV_TOKEN = 'dev'
const SETUP_CLOSED = 409
// Bun: under `--watch` a crash at startup waits for an edit instead of exiting.
const ENGINE_START_MS = 60_000
const desktop = join(root, 'apps/desktop')
const OWNER = { name: 'Dev Owner', email: 'owner@etlo.test', password: 'etlo-dev-owner' }

interface Modes {
  mockAgent: boolean
  fakeSignIns: boolean
  auth: boolean
}

interface Vite {
  createServer(config: {
    root: string
    configFile: string
    logLevel?: 'info' | 'warn' | 'error' | 'silent'
    server: { port: number; strictPort: boolean; proxy?: Record<string, string> }
  }): Promise<{ listen(): Promise<unknown>; close(): Promise<void> }>
}

interface PageEngine {
  url: string
  session: boolean
}

function freePort(not?: number): number {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const port = probe.port
  probe.stop(true)
  return port === not ? freePort(not) : port
}

export function validateModes(modes: Modes) {
  const standIns = modes.mockAgent || modes.fakeSignIns
  if (modes.auth && standIns) {
    throw new Error(
      '--auth combines with neither --mock-agent nor --fake-sign-ins: it runs the real engine, which takes no ' +
        'stand-in, and an engine with accounts offers no provider sign-in. Start one or the other.',
    )
  }
}

function parseFlags() {
  const { values } = parseArgs({
    options: {
      electron: { type: 'boolean', default: false },
      'mock-agent': { type: 'boolean', default: false },
      'fake-sign-ins': { type: 'boolean', default: false },
      auth: { type: 'boolean', default: false },
      'private-network': { type: 'boolean', default: false },
    },
  })
  const modes: Modes = {
    mockAgent: values['mock-agent'],
    fakeSignIns: values['fake-sign-ins'],
    auth: values.auth,
  }
  const standIns = modes.mockAgent || modes.fakeSignIns
  if (values.electron && (standIns || modes.auth)) {
    throw new Error('--mock-agent, --fake-sign-ins and --auth start the browser’s app; leave out --electron')
  }
  validateModes(modes)
  if (values.electron && values['private-network']) {
    throw new Error('The desktop window’s engine reaches this machine already; leave out --private-network')
  }
  return { electron: values.electron, modes, privateNetwork: values['private-network'] }
}

interface EngineStart {
  port: string
  workspace?: string
  secretsKeyFile?: string
  signInsDir?: string
  modes: Modes
  // Vite: a proxy target given as a string passes each call on under the target's own `Host`.
  sessionOrigin: string | undefined
  privateNetwork: boolean
}

function mainEngineAccountArgs(sessionOrigin: string | undefined, secretsKeyFile: string | undefined) {
  const keyFile = secretsKeyFile ?? join(authData, 'secrets.key')
  if (sessionOrigin !== undefined) {
    return ['--secrets-key-file', keyFile, '--auth', '--auth-insecure-cookies', '--origin', sessionOrigin]
  }
  return secretsKeyFile ? ['--secrets-key-file', keyFile] : []
}

function standInArgs(modes: Modes, secretsKeyFile: string | undefined, signInsDir: string) {
  return [
    ...(modes.mockAgent ? ['--mock-agent'] : []),
    ...(modes.fakeSignIns ? ['--fake-sign-ins', signInsDir] : []),
    ...(secretsKeyFile ? ['--secrets-key-file', secretsKeyFile] : []),
  ]
}

export function engineCommand({
  port,
  workspace: workspacePath = workspace,
  secretsKeyFile,
  signInsDir = signInsData,
  modes,
  sessionOrigin,
  privateNetwork,
}: EngineStart) {
  const network = privateNetwork ? ['--network-access', 'private'] : []
  const options = [
    '--workspace',
    workspacePath,
    '--port',
    port,
    '--token',
    DEV_TOKEN,
    '--exit-with-parent',
    ...network,
  ]
  if (modes.mockAgent || modes.fakeSignIns) {
    return [
      join(root, 'packages/engine/scripts/dev-engine.ts'),
      ...options,
      ...standInArgs(modes, secretsKeyFile, signInsDir),
    ]
  }
  const accounts = mainEngineAccountArgs(sessionOrigin, secretsKeyFile)
  const main = join(root, 'packages/engine/src/startup/main.ts')
  return [main, ...options, '--dev', '--file-access', 'process', ...accounts]
}

async function startEngine(start: EngineStart, watch = true) {
  const { modes, secretsKeyFile, signInsDir = signInsData } = start
  if (secretsKeyFile) await mkdir(dirname(secretsKeyFile), { recursive: true })
  else if (modes.auth) await mkdir(authData, { recursive: true })
  if (modes.fakeSignIns) await rm(signInsDir, { recursive: true, force: true })
  const args = watch ? ['bun', '--watch', ...engineCommand(start)] : ['bun', ...engineCommand(start)]
  const plainWarehouse = modes.auth || Boolean(secretsKeyFile)
  return Bun.spawn(args, {
    cwd: root,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
    env: plainWarehouse ? { ...process.env, ETLO_PLAIN_WAREHOUSE: '1' } : process.env,
  })
}

const START_MESSAGES = {
  engine: {
    stopped: 'The engine stopped before it listened; its output above says why.',
    timedOut: (seconds: number) => `The engine didn't listen within ${seconds} s; its output above says why.`,
  },
  electron: {
    stopped: 'Electron stopped before its engine listened; its output above says why.',
    timedOut: (seconds: number) =>
      `Electron's engine didn't listen within ${seconds} s; its output above says why.`,
  },
} as const

export function untilEngineListens(
  output: ReadableStream<Uint8Array>,
  marker: string,
  target: keyof typeof START_MESSAGES,
): Promise<void> {
  const messages = START_MESSAGES[target]
  const ready = Promise.withResolvers<void>()
  const decoder = new TextDecoder()
  let seen = ''
  void (async () => {
    for await (const chunk of output) {
      process.stdout.write(chunk)
      seen = (seen + decoder.decode(chunk, { stream: true })).slice(-4_096)
      if (seen.includes(marker)) ready.resolve()
    }
    ready.reject(new Error(messages.stopped))
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(messages.timedOut(ENGINE_START_MS / 1000)))
    }, ENGINE_START_MS)
    timer.unref()
  })
  return Promise.race([ready.promise, late]).finally(() => {
    clearTimeout(timer)
  })
}

async function createOwner(engineAt: string) {
  const response = await fetch(`${engineAt}/api/setup`, {
    method: 'POST',
    headers: { authorization: `Bearer ${DEV_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(OWNER),
  })
  if (response.ok || response.status === SETUP_CLOSED) return
  const { error } = (await response.json()) as { error?: string }
  throw new Error(
    `The engine didn't create the first user (${response.status}): ${error ?? 'no reason given'}\n` +
      `Deleting ${authData} while this script is stopped starts the accounts over.`,
  )
}

async function startWeb(port: number, engine?: PageEngine, quiet = false) {
  if (engine?.session) {
    delete process.env.VITE_ENGINE_URL
  } else if (engine) {
    process.env.VITE_ENGINE_URL = engine.url
    process.env.VITE_ENGINE_TOKEN = DEV_TOKEN
  }
  const proxy = engine?.session ? { '/api': engine.url, '/auth': engine.url } : undefined
  const vite = (await import(Bun.resolveSync('vite', desktop))) as Vite
  const server = await vite.createServer({
    root: desktop,
    configFile: join(desktop, 'vite.config.ts'),
    logLevel: quiet ? 'error' : undefined,
    server: { port, strictPort: true, proxy },
  })
  await server.listen()
  return server
}

function modeNotes(modes: Modes, signInsDir = signInsData) {
  return {
    ...(modes.fakeSignIns
      ? { fakeSignIns: { claude: join(signInsDir, 'claude'), chatgpt: join(signInsDir, 'chatgpt') } }
      : {}),
    ...(modes.auth ? { signIn: { email: OWNER.email, password: OWNER.password } } : {}),
  }
}

export interface BrowserServerOptions {
  modes: Modes
  privateNetwork: boolean
  watch: boolean
  quietVite: boolean
  workspace?: string
  secretsKeyFile?: string
  signInsDir?: string
}

export interface StartedBrowserServer {
  webUrl: string
  engineUrl: string
  notes: ReturnType<typeof modeNotes>
  exited: Promise<number>
  close: () => Promise<void>
}

export async function startIsolatedBrowserServer(
  options: BrowserServerOptions,
): Promise<StartedBrowserServer> {
  const {
    modes,
    privateNetwork,
    watch,
    quietVite,
    workspace: workspacePath,
    secretsKeyFile,
    signInsDir,
  } = options
  validateModes(modes)
  const enginePort = freePort()
  const webPort = freePort(enginePort)
  const engineAt = `http://127.0.0.1:${enginePort}`
  const webAt = `http://localhost:${webPort}`
  const sessionOrigin = modes.auth ? webAt : undefined
  const engine = await startEngine(
    {
      port: String(enginePort),
      workspace: workspacePath,
      secretsKeyFile,
      signInsDir,
      modes,
      sessionOrigin,
      privateNetwork,
    },
    watch,
  )
  let vite: Awaited<ReturnType<typeof startWeb>> | undefined
  try {
    const [engineResult, viteResult] = await Promise.allSettled([
      untilEngineListens(engine.stdout, ENGINE_READY, 'engine'),
      startWeb(webPort, { url: engineAt, session: modes.auth }, quietVite),
    ])
    if (viteResult.status === 'fulfilled') vite = viteResult.value
    if (engineResult.status === 'rejected') throw engineResult.reason
    if (viteResult.status === 'rejected') throw viteResult.reason
    if (modes.auth) await createOwner(engineAt)
  } catch (error) {
    await vite?.close()
    engine.kill()
    await engine.exited
    throw error
  }
  return {
    webUrl: webAt,
    engineUrl: engineAt,
    notes: modeNotes(modes, signInsDir),
    exited: engine.exited,
    close: async () => {
      await vite?.close()
      engine.kill()
      await engine.exited
    },
  }
}

async function runInBrowser(modes: Modes, privateNetwork: boolean): Promise<number> {
  const started = await startIsolatedBrowserServer({
    modes,
    privateNetwork,
    watch: true,
    quietVite: false,
  })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => void started.close())
  }
  console.log(
    `ETLO_DEV ${JSON.stringify({ web: started.webUrl, engine: started.engineUrl, ...started.notes })}`,
  )
  return started.exited
}

async function runInElectron(): Promise<number> {
  const electronPath = await prepareElectron()
  const webAt = `http://localhost:${freePort()}`
  await startWeb(Number(new URL(webAt).port))
  const electron = Bun.spawn([electronPath, '.'], {
    cwd: desktop,
    stdin: 'inherit',
    stdout: 'pipe',
    stderr: 'inherit',
    env: electronEnv({
      VITE_DEV_SERVER_URL: webAt,
      BUN_PATH: process.execPath,
      ETLO_USER_DATA: electronData,
      ETLO_WORKSPACE: join(electronData, 'workspace'),
    }),
  })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => electron.kill())
  try {
    await untilEngineListens(electron.stdout, ENGINE_READY_NOTE, 'electron')
    console.log(`ETLO_DEV ${JSON.stringify({ electron: webAt })}`)
  } catch (error) {
    electron.kill()
    throw error
  }
  return electron.exited
}

if (import.meta.main) {
  const { electron, modes, privateNetwork } = parseFlags()
  process.exit(await (electron ? runInElectron() : runInBrowser(modes, privateNetwork)))
}
