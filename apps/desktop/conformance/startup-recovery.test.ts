import { afterAll, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ELECTRON_MAIN_BUNDLE } from '../scripts/build-electron'

const RUN_MS = 60_000
const MAX_MAIN_ENTRY_BYTES = 16 * 1024

const tempDirs: string[] = []

afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function runElectronRecovery(mode: 'import-throw' | 'boot-throw') {
  const work = await makeTempDir(`etlo-startup-${mode}-`)
  const outdir = join(work, 'main')
  const build = await Bun.build({
    ...ELECTRON_MAIN_BUNDLE,
    entrypoints: [join(import.meta.dir, 'startup-recovery-main.ts')],
    outdir,
    splitting: true,
    naming: '[name].mjs',
  })
  if (!build.success) throw new AggregateError(build.logs, "Couldn't bundle startup-recovery-main")

  const binary = createRequire(import.meta.url)('electron') as string
  // Electron: ELECTRON_RUN_AS_NODE, which a shell started by an Electron app may carry, starts it as plain Node.
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...inherited } = process.env
  const linuxCiFlags =
    process.platform === 'linux' && process.env.CI ? ['--no-sandbox', '--disable-dev-shm-usage'] : []
  const electron = Bun.spawn([binary, ...linuxCiFlags, join(outdir, 'startup-recovery-main.mjs')], {
    env: {
      ...inherited,
      ETLO_TEST_USER_DATA: join(work, 'user-data'),
      ETLO_TEST_STARTUP_MODE: mode,
    },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const output = await new Response(electron.stdout).text()
  const code = await electron.exited
  const line = output.split('\n').find((text) => text.startsWith('STARTUP_RECOVERY '))
  if (!line) throw new Error(`Electron exited with ${code} without reporting recovery:\n${output}`)
  return JSON.parse(line.slice('STARTUP_RECOVERY '.length)) as {
    events: string[]
    checkNowCalls: number
    reportedError: string
  }
}

test('main.ts bundles as a thin bootstrap shell without eagerly pulling app-boot, updater, or bonjour', async () => {
  const outdir = await makeTempDir('etlo-main-bundle-')
  const build = await Bun.build({
    ...ELECTRON_MAIN_BUNDLE,
    entrypoints: [join(import.meta.dir, '../electron/main.ts')],
    outdir,
    minify: true,
    splitting: true,
  })
  if (!build.success) throw new AggregateError(build.logs, "Couldn't bundle electron/main.ts")

  const entryPath = join(outdir, 'main.js')
  const entryStat = await stat(entryPath)
  const entryText = await readFile(entryPath, 'utf8')

  expect(entryStat.size).toBeLessThan(MAX_MAIN_ENTRY_BYTES)
  expect(entryText).not.toContain('electron-updater')
  expect(entryText).not.toContain('bonjour-service')
  expect(entryText).not.toContain('etlo:themes-state')
})

test(
  'Electron still initializes setupUpdates and checks immediately when app-boot throws on import',
  async () => {
    const result = await runElectronRecovery('import-throw')
    expect(result.events).toContain('setupUpdates')
    expect(result.events.indexOf('setupUpdates')).toBeLessThan(result.events.indexOf('checkNow'))
    expect(result.events.indexOf('checkNow')).toBeLessThan(result.events.indexOf('reportFailure'))
    expect(result.checkNowCalls).toBe(1)
    expect(result.reportedError).toContain('simulated app-boot import throw')
  },
  RUN_MS,
)

test(
  'Electron still initializes setupUpdates and checks immediately when bootApp throws synchronously',
  async () => {
    const result = await runElectronRecovery('boot-throw')
    expect(result.events).toEqual([
      'prepareUserData',
      'loadApp',
      'setupUpdates',
      'bootApp',
      'checkNow',
      'reportFailure',
    ])
    expect(result.checkNowCalls).toBe(1)
    expect(result.reportedError).toContain('simulated bootApp throw')
  },
  RUN_MS,
)
