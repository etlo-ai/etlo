import { afterAll, beforeAll } from 'bun:test'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Subprocess } from 'bun'
import { tokenAuthenticator } from '../../../packages/engine/src/auth/principal.ts'
import { BrowserHosts } from '../../../packages/engine/src/browser/browser-hosts.ts'
import {
  hostSocketHandlers,
  upgradeHost,
  type HostSocketData,
} from '../../../packages/engine/src/browser/host-socket.ts'
import { browserHostConformance } from '../../../packages/engine/src/testing/browser-conformance.ts'
import { memoryPartitionLedger } from '../../../packages/engine/src/testing/browser-host.ts'
import { owner, silentLogger, until } from '../../../packages/engine/src/testing/harness.ts'
import { ELECTRON_MAIN_BUNDLE } from '../scripts/build-electron'

const TOKEN = 'launch-token'

const CONNECT_MS = 30_000

const hosts = new BrowserHosts(memoryPartitionLedger(), silentLogger)
let electron: Subprocess | undefined
let work = ''
let server: ReturnType<typeof Bun.serve<HostSocketData>> | undefined

async function buildMain(outdir: string) {
  const build = await Bun.build({
    ...ELECTRON_MAIN_BUNDLE,
    entrypoints: [join(import.meta.dir, 'host-main.ts')],
    outdir,
    naming: '[name].mjs',
  })
  if (!build.success) throw new AggregateError(build.logs, "Couldn't bundle the Electron host's main")
  return join(outdir, 'host-main.mjs')
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'etlo-electron-host-'))
  const authenticator = tokenAuthenticator(TOKEN, owner.subject)
  server = Bun.serve<HostSocketData>({
    port: 0,
    hostname: '127.0.0.1',
    websocket: hostSocketHandlers,
    fetch: (request, served) => upgradeHost(request, served, hosts, authenticator),
  })
  const main = await buildMain(join(work, 'main'))
  // Electron: the package's main is the path of its binary.
  const binary = createRequire(import.meta.url)('electron') as string
  // Electron: ELECTRON_RUN_AS_NODE, which a shell started by an Electron app may carry, starts it as plain Node.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...inherited } = process.env
  const linuxCiFlags =
    process.platform === 'linux' && process.env.CI ? ['--no-sandbox', '--disable-dev-shm-usage'] : []
  electron = Bun.spawn([binary, ...linuxCiFlags, main], {
    env: {
      ...inherited,
      ETLO_TEST_ENGINE_URL: `http://127.0.0.1:${server.port}`,
      ETLO_TEST_ENGINE_TOKEN: TOKEN,
      ETLO_TEST_USER_DATA: join(work, 'user-data'),
    },
    stdout: 'inherit',
    stderr: 'inherit',
  })
  await until(
    () => {
      const exitCode = electron?.exitCode
      if (exitCode !== null && exitCode !== undefined) {
        throw new Error(`Electron exited with code ${exitCode} before its browser host connected`)
      }
      return hosts.connected
    },
    (connected) => connected,
    CONNECT_MS,
  )
}, CONNECT_MS + 30_000)

afterAll(async () => {
  electron?.kill()
  await electron?.exited
  await server?.stop(true)
  if (work) await rm(work, { recursive: true, force: true })
})

browserHostConformance(
  'the Electron host',
  () => {
    if (!hosts.host) throw new Error('The Electron host is not connected')
    return hosts.host
  },
  { signsIn: false },
)
