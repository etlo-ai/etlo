import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PRELOAD = fileURLToPath(new URL('./test-preload.ts', import.meta.url))

const STARTS_CLEAN = 'starts from the real clock, real timers, UTC and the real fetch'
const CLOCK_REAL_AGAIN = 'the test after a late write reads the real clock'

const LEAVES_EVERYTHING_CHANGED = `
import { expect, jest, setSystemTime, test } from 'bun:test'
const shared = () => ({
  clockIsReal: new Date().getFullYear() > 2025,
  fakeTimers: jest.isFakeTimers(),
  zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  fetchIsNative: globalThis.fetch.toString().includes('[native code]'),
})
test('${STARTS_CLEAN}', () => {
  expect(shared()).toEqual({ clockIsReal: true, fakeTimers: false, zone: 'UTC', fetchIsNative: true })
})
test('ends before its timer moves the clock to 1990', () => {
  setTimeout(() => setSystemTime(new Date('1990-01-01T00:00:00Z')), 50)
})
test('the timer moves the clock while this test waits', async () => {
  await Bun.spawn(['sleep', '0.3']).exited
  expect(new Date().getFullYear()).toBe(1990)
})
test('${CLOCK_REAL_AGAIN}', () => expect(shared().clockIsReal).toBe(true))
test('leaves fake timers on, the clock in 2000, dates in New York and fetch replaced', () => {
  jest.useFakeTimers()
  setSystemTime(new Date('2000-01-01T00:00:00Z'))
  process.env.TZ = 'America/New_York'
  globalThis.fetch = (async () => new Response('fake')) as unknown as typeof fetch
})
`

const folders: string[] = []

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

async function runInOneWorker(folder: string, preload: string[], env: Record<string, string | undefined>) {
  const run = Bun.spawn([process.execPath, 'test', '--parallel=1', '--no-isolate', ...preload, folder], {
    cwd: folder,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const output = (await new Response(run.stdout).text()) + (await new Response(run.stderr).text())
  const exitCode = await run.exited
  const failures = [...output.matchAll(/^(?:\(fail\)|✗) (.+?) \[/gm)].map((match) => match[1])
  return { exitCode, failures, output }
}

async function runOfTwoFilesInOneWorkerStartedInUtc(preload: string[]) {
  const folder = mkdtempSync(join(tmpdir(), 'etlo-test-preload-'))
  folders.push(folder)
  writeFileSync(join(folder, 'first.test.ts'), LEAVES_EVERYTHING_CHANGED)
  writeFileSync(join(folder, 'second.test.ts'), LEAVES_EVERYTHING_CHANGED)
  const { exitCode, failures } = await runInOneWorker(folder, preload, { ...process.env, TZ: 'UTC' })
  return { exitCode, failures }
}

test('every test in a shared worker starts from the real clock, real timers, the zone and fetch the worker started with', async () => {
  expect(await runOfTwoFilesInOneWorkerStartedInUtc(['--preload', PRELOAD])).toEqual({
    exitCode: 0,
    failures: [],
  })
})

test('without the preload, a test sees the clock, timers, zone and fetch that the tests before it left', async () => {
  const { failures } = await runOfTwoFilesInOneWorkerStartedInUtc([])
  expect(failures).toEqual(expect.arrayContaining([STARTS_CLEAN, CLOCK_REAL_AGAIN]))
})

test('with the preload, a test that leaves nodes in document.body fails the next test and clears the leak', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'etlo-test-preload-dom-'))
  folders.push(folder)
  writeFileSync(
    join(folder, 'dom.test.ts'),
    `
import { expect, test } from 'bun:test'
const nodes: { id?: string; remove: () => void }[] = []
const makeNode = (id?: string) => {
  const node = {
    id,
    remove: () => {
      const index = nodes.indexOf(node)
      if (index >= 0) nodes.splice(index, 1)
    },
  }
  return node
}
;(globalThis as unknown as { document: unknown }).document = {
  body: { childNodes: nodes },
}
test('leaks a node without afterEach cleanup, alongside Recharts measurement span', () => {
  nodes.push(makeNode('recharts_measurement_span'), makeNode())
})
test('catches the leaked node', () => {
  expect(nodes.map((node) => node.id)).toEqual(['recharts_measurement_span'])
})
test('starts clean after the preload cleared the leak and kept Recharts span', () => {
  expect(nodes.map((node) => node.id)).toEqual(['recharts_measurement_span'])
})
`,
  )
  const { exitCode, failures, output } = await runInOneWorker(folder, ['--preload', PRELOAD], process.env)
  expect(exitCode).toBe(1)
  expect(failures).toEqual(['catches the leaked node'])
  expect(output).toContain('The previous test left 1 node in document.body')
})

test('with the preload, a test that mutates process.env fails the next test and restores the env', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'etlo-test-preload-env-'))
  folders.push(folder)
  writeFileSync(
    join(folder, 'env.test.ts'),
    `
import { expect, test } from 'bun:test'
test('leaks an env var without afterEach restoration', () => {
  process.env.ETLO_PRELOAD_TEST_LEAK = 'oops'
})
test('catches the leaked env var', () => {
  expect(process.env.ETLO_PRELOAD_TEST_LEAK).toBeUndefined()
})
test('starts clean after the preload restored process.env', () => {
  expect(process.env.ETLO_PRELOAD_TEST_LEAK).toBeUndefined()
})
`,
  )
  const { exitCode, failures, output } = await runInOneWorker(folder, ['--preload', PRELOAD], process.env)
  expect(exitCode).toBe(1)
  expect(failures).toEqual(['catches the leaked env var'])
  expect(output).toContain('The previous test mutated process.env (ETLO_PRELOAD_TEST_LEAK)')
})

test('with the preload, simultaneous env and DOM leaks are both cleaned up and later env leaks stay guarded', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'etlo-test-preload-both-'))
  folders.push(folder)
  writeFileSync(
    join(folder, 'both.test.ts'),
    `
import { expect, test } from 'bun:test'
const nodes: { id?: string; remove: () => void }[] = []
const makeNode = () => {
  const node = {
    remove: () => {
      const index = nodes.indexOf(node)
      if (index >= 0) nodes.splice(index, 1)
    },
  }
  return node
}
;(globalThis as unknown as { document: unknown }).document = {
  body: { childNodes: nodes },
}
test('leaks both env and DOM node', () => {
  process.env.ETLO_PRELOAD_BOTH_1 = 'a'
  nodes.push(makeNode())
})
test('catches both leaks', () => {
  expect(true).toBe(true)
})
test('starts clean and leaks another env var', () => {
  expect(process.env.ETLO_PRELOAD_BOTH_1).toBeUndefined()
  expect(nodes).toHaveLength(0)
  process.env.ETLO_PRELOAD_BOTH_2 = 'b'
})
test('catches the second env leak', () => {
  expect(process.env.ETLO_PRELOAD_BOTH_2).toBeUndefined()
})
`,
  )
  const { exitCode, failures, output } = await runInOneWorker(folder, ['--preload', PRELOAD], process.env)
  expect(exitCode).toBe(1)
  expect(failures).toEqual(['catches both leaks', 'catches the second env leak'])
  expect(output).toContain('The previous test mutated process.env (ETLO_PRELOAD_BOTH_1)')
  expect(output).toContain('The previous test left 1 node in document.body')
  expect(output).toContain('The previous test mutated process.env (ETLO_PRELOAD_BOTH_2)')
})

test('with the preload, Claude Agent SDK process-wide env writes do not fail the next test', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'etlo-test-preload-sdk-env-'))
  folders.push(folder)
  writeFileSync(
    join(folder, 'sdk-env.test.ts'),
    `
import { expect, test } from 'bun:test'
test('simulates Claude Agent SDK import and query env writes', () => {
  process.env.NoDefaultCurrentDirectoryInExePath = '1'
  process.env.CLAUDE_AGENT_SDK_VERSION = '0.3.336'
})
test('does not fail on shared SDK env keys', () => {
  expect(process.env.NoDefaultCurrentDirectoryInExePath).toBe('1')
})
`,
  )
  const cleanEnv = { ...process.env }
  delete cleanEnv.NoDefaultCurrentDirectoryInExePath
  delete cleanEnv.CLAUDE_AGENT_SDK_VERSION
  const { exitCode, failures } = await runInOneWorker(folder, ['--preload', PRELOAD], cleanEnv)
  expect(exitCode).toBe(0)
  expect(failures).toEqual([])
})
