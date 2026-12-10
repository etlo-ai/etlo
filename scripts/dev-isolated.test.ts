import { expect, test } from 'bun:test'
import { join, relative } from 'node:path'
import { electronEnv } from '../apps/desktop/scripts/electron-dev'
import manifest from '../package.json' with { type: 'json' }
import { engineCommand, untilEngineListens } from './dev-isolated'

const root = join(import.meta.dir, '..')
const browser = { mockAgent: false, fakeSignIns: false, auth: false }

function flagsOf(args: readonly string[]) {
  const flags: Record<string, string | true> = {}
  for (const [index, arg] of args.entries()) {
    if (!arg.startsWith('--')) continue
    const value = args[index + 1]
    flags[arg] = value === undefined || value.startsWith('--') ? true : value
  }
  return flags
}

function script(name: 'engine' | 'engine:auth') {
  const [entry, ...args] = manifest.scripts[name].split(' ').slice(1)
  return { entry, flags: flagsOf(args) }
}

function started(command: string[]) {
  const [entry, ...args] = command.map((arg) => (arg.startsWith(root) ? relative(root, arg) : arg))
  const { '--exit-with-parent': endsWithThisScript, ...flags } = flagsOf(args)
  expect(endsWithThisScript).toBe(true)
  return { entry, flags }
}

test('without a stand-in or accounts the engine starts as the `engine` script does, ending with this script', () => {
  const command = engineCommand({
    port: '4317',
    modes: browser,
    sessionOrigin: undefined,
    privateNetwork: false,
  })
  expect(started(command)).toEqual(script('engine'))
})

test("with accounts the engine takes `engine:auth`'s flags, its key file in .etlo-dev/auth and the page's origin", () => {
  const origin = 'http://localhost:5999'
  const command = engineCommand({
    port: '4317',
    modes: { ...browser, auth: true },
    sessionOrigin: origin,
    privateNetwork: false,
  })
  const expected = script('engine:auth')
  expected.flags['--secrets-key-file'] = '.etlo-dev/auth/secrets.key'
  expected.flags['--origin'] = origin
  expect(started(command)).toEqual(expected)
})

test.each([
  ['the real engine', browser],
  ['the engine with stand-ins', { ...browser, mockAgent: true }],
])('with --private-network %s may reach a host on this machine', (_name, modes) => {
  const command = engineCommand({ port: '4317', modes, sessionOrigin: undefined, privateNetwork: true })
  expect(started(command).flags['--network-access']).toBe('private')
})

test('without --private-network the engine is started with no network access, so it keeps its default', () => {
  const command = engineCommand({
    port: '4317',
    modes: { ...browser, mockAgent: true },
    sessionOrigin: undefined,
    privateNetwork: false,
  })
  expect(started(command).flags['--network-access']).toBeUndefined()
})

test('electronEnv drops ELECTRON_RUN_AS_NODE while keeping other inherited variables and extras', () => {
  const inherited = { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' }
  const env = electronEnv({ VITE_DEV_SERVER_URL: 'http://localhost:5173' }, inherited)
  expect(env).toEqual({ PATH: '/usr/bin', VITE_DEV_SERVER_URL: 'http://localhost:5173' })
  expect('ELECTRON_RUN_AS_NODE' in env).toBe(false)
})

test('untilEngineListens names Electron when Electron exits before its engine listens', async () => {
  const closed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  })
  await expect(untilEngineListens(closed, 'ETLO_READY ', 'electron')).rejects.toThrow(
    'Electron stopped before its engine listened; its output above says why.',
  )
})

test('untilEngineListens names the engine when the browser engine exits before it listens', async () => {
  const closed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  })
  await expect(untilEngineListens(closed, 'ETLO_READY ', 'engine')).rejects.toThrow(
    'The engine stopped before it listened; its output above says why.',
  )
})
