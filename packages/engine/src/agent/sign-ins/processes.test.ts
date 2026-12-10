import { afterEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, closeTestEngine, onCleanup, openTestEngine, owner, until } from '../../testing/harness.ts'
import { claudePlan, claudeStage, fakeClaude } from './claude/fake.ts'
import { codexSignIn, fakeCodex } from './codex/fake.ts'
import { engineWithClis, noSignInTurns, tempFolder, untilSetup } from './fakes.ts'
import { CliProcesses } from './processes.ts'

afterEach(cleanup)

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const ended = (pid: number) =>
  until(
    async () => running(pid),
    (alive) => !alive,
  )

function longRunning(argv: string[]) {
  const child = Bun.spawn(argv, { detached: true, stdout: 'ignore', stderr: 'ignore' })
  onCleanup(() => child.kill('SIGKILL'))
  return child.pid
}

const PID = /^[1-9]\d*$/

async function pidWrittenTo(file: string) {
  const text = await until(
    () => readFile(file, 'utf8').catch(() => ''),
    (written) => PID.test(written),
  )
  return Number(text)
}

async function goneProcess() {
  const child = Bun.spawn(['true'])
  await child.exited
  return child.pid
}

test('a CLI an engine process that died left running is ended when the next engine opens; other processes are not', async () => {
  const dir = await tempFolder('etlo-cli-')
  const executable = join(dir, 'codex', '1.0.0', 'codex')
  await mkdir(join(dir, 'codex', '1.0.0'), { recursive: true })
  await writeFile(executable, `#!${process.execPath}\nsetInterval(() => {}, 1000)\n`)
  await chmod(executable, 0o755)
  const leftover = longRunning([executable, 'app-server'])
  const unrelated = longRunning(['sleep', '30'])
  const stillOwned = longRunning([executable, 'app-server'])
  const liveEngine = longRunning(['sleep', '30'])
  const records = join(dir, 'running')
  await mkdir(records)
  const deadEngine = await goneProcess()
  await writeFile(join(records, `${deadEngine}-a`), `${leftover}\n${unrelated}`)
  await writeFile(join(records, `${liveEngine}-b`), `${stillOwned}`)
  await until(
    async () => Bun.spawnSync(['ps', '-ww', '-o', 'args=', '-p', String(leftover)]).stdout.toString(),
    (args) => args.includes(executable),
  )

  await openTestEngine({
    cli: { dir, manifest: {}, codexHome: join(dir, 'codex-home'), ...noSignInTurns(dir) },
  })

  await ended(leftover)
  expect(running(unrelated)).toBe(true)
  expect(running(stillOwned)).toBe(true)
  expect(existsSync(join(records, `${deadEngine}-a`))).toBe(false)
  expect(existsSync(join(records, `${liveEngine}-b`))).toBe(true)
})

test("every workspace's engine shares the data folder, so each keeps a record of its own CLIs: closing one leaves the other's running and recorded", async () => {
  const dir = await tempFolder('etlo-cli-')
  const first = new CliProcesses({ dir, ...grace })
  const second = new CliProcesses({ dir, ...grace })
  const closed = first.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
  const kept = second.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
  onCleanup(() => second.close())
  const records = join(dir, 'running')
  expect(await readdir(records)).toHaveLength(2)

  await first.close()

  expect(await closed.exited).not.toBe(0)
  expect(running(kept.pid)).toBe(true)
  const left = await readdir(records)
  expect(left).toHaveLength(1)
  expect(await readFile(join(records, left[0]!), 'utf8')).toBe(String(kept.pid))
})

test("closing the engine stops a CLI's running turn, even one that ignores SIGTERM", async () => {
  const stage = await tempFolder('etlo-fake-codex-')
  const models = [{ id: 'gpt-codex', model: 'gpt-codex', displayName: 'GPT Codex', hidden: false }]
  await writeFile(join(stage, 'models.json'), JSON.stringify(models))
  const grace = { closeGraceMs: 50, killGraceMs: 50 }
  const { engine, codexHome, data } = await engineWithClis({ chatgpt: fakeCodex(stage) }, { grace })
  await codexSignIn(codexHome)
  await engine.signIn(owner, 'chatgpt')
  await untilSetup(engine, 'chatgpt', 'signed_in')
  const message = { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text: 'hi' }] }
  const turn = await engine.streamAgentTurn(owner, { messages: [message] })
  const reading = Array.fromAsync(turn.stream).catch(() => [])
  const pid = await pidWrittenTo(join(stage, 'turn.pid'))
  const records = join(data, 'cli', 'running')
  const [record] = await Array.fromAsync(new Bun.Glob('*').scan(records))
  expect(await readFile(join(records, record!), 'utf8')).toBe(String(pid))

  await closeTestEngine(engine)

  expect(running(pid)).toBe(false)
  await reading
  expect(existsSync(join(records, record!))).toBe(false)
})

const grace = { closeGraceMs: 50, killGraceMs: 50 }

async function claudeEngine() {
  const stage = await claudeStage(claudePlan)
  const { engine } = await engineWithClis({ claude: fakeClaude(stage) }, { grace })
  return { engine, stage }
}

async function codexEngine() {
  const stage = await tempFolder('etlo-fake-codex-')
  const { engine, codexHome } = await engineWithClis({ chatgpt: fakeCodex(stage) }, { grace })
  await codexSignIn(codexHome)
  return { engine, stage }
}

test.each([
  ['Claude Code', 'claude', claudeEngine],
  ['Codex', 'chatgpt', codexEngine],
] as const)('closing the engine ends a %s that never answers a sign-in read', async (_cli, id, open) => {
  const { engine, stage } = await open()
  await writeFile(join(stage, 'hang'), '')
  await engine.signIn(owner, id)
  await untilSetup(engine, id, 'checking')
  const pid = await pidWrittenTo(join(stage, 'hung.pid'))
  expect(running(pid)).toBe(true)

  await closeTestEngine(engine)

  await ended(pid)
})

test.each([
  ['Claude Code', 'claude', claudeEngine],
  ['Codex', 'chatgpt', codexEngine],
] as const)('closing the engine ends a %s that never answers a model listing', async (_cli, id, open) => {
  const { engine, stage } = await open()
  await engine.signIn(owner, id)
  await untilSetup(engine, id, 'signed_in')
  await writeFile(join(stage, 'hang'), '')
  const listing = engine.agentModels(owner)
  const pid = await pidWrittenTo(join(stage, 'hung.pid'))
  expect(running(pid)).toBe(true)

  await closeTestEngine(engine)

  await ended(pid)
  expect(await listing).toMatchObject({ source: 'default', error: expect.any(String) })
})
