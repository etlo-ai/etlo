import { afterEach, expect, test } from 'bun:test'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, owner, until } from '../../testing/harness.ts'
import { claudePlan, claudeSignedOut, claudeStage, fakeClaude } from './claude/fake.ts'
import { codexSignIn, fakeCodex } from './codex/fake.ts'
import {
  engineWithClis,
  setupOf,
  statusOf,
  tempFolder,
  untilSetup,
  untilStatus,
  usersOwnHome,
} from './fakes.ts'
import { claudeSignIns, codexSignIns, exists } from './provider-sign-ins-fixtures.ts'

afterEach(cleanup)

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('through the engine, a plan sign-in shows its link while it waits, then is signed in with the email and runs the agent', async () => {
  const stage = await claudeStage(claudeSignedOut)
  const { engine } = await engineWithClis({ claude: fakeClaude(stage) })

  await engine.signIn(owner, 'claude')
  const waiting = await until(
    () => setupOf(engine, 'claude'),
    (status) => status?.state === 'signing_in' && status.link !== undefined,
  )
  expect(waiting).toEqual({
    id: 'claude',
    state: 'signing_in',
    link: 'https://claude.com/cai/oauth/authorize?code=true&state=abc',
  })

  await writeFile(join(stage, 'finish'), JSON.stringify(claudePlan))
  const signedIn = await untilSetup(engine, 'claude', 'signed_in')
  expect(signedIn).toEqual({ id: 'claude', state: 'signed_in', email: 'ada@example.com', plan: 'max' })
  expect((await engine.agentSettings(owner)).runsOn).toBe('claude')
})

test('Sign in with my plan runs Claude Code’s login over its API-key sign-in, and uses the plan it ends with', async () => {
  const { signIns, stage, used } = await claudeSignIns({ ...claudePlan, apiKeySource: 'ANTHROPIC_API_KEY' })
  await signIns.start('claude')
  await untilStatus(signIns, 'claude', 'signed_in_without_plan')

  await signIns.logIn('claude')
  await untilStatus(signIns, 'claude', 'signing_in')
  await writeFile(join(stage, 'finish'), JSON.stringify(claudePlan))

  expect(await untilStatus(signIns, 'claude', 'signed_in')).toMatchObject({
    email: 'ada@example.com',
    plan: 'max',
  })
  expect(used).toEqual(['claude'])
  const runs = await readFile(join(stage, 'runs.log'), 'utf8')
  expect(runs).toContain('auth login --claudeai')
})

test('Codex signed in with an API key is reported without a plan until Sign in with my plan logs in', async () => {
  const { signIns, stage, codexHome, used } = await codexSignIns()
  await codexSignIn(codexHome, { type: 'apiKey' })

  await signIns.start('chatgpt')
  await untilStatus(signIns, 'chatgpt', 'signed_in_without_plan')
  const before = await readFile(join(stage, 'runs.log'), 'utf8')
  expect(before.split('\n')).not.toContain('login')

  await signIns.logIn('chatgpt')
  await untilStatus(signIns, 'chatgpt', 'signing_in')
  await writeFile(
    join(stage, 'finish'),
    JSON.stringify({ type: 'chatgpt', email: 'ada@example.com', planType: 'pro' }),
  )

  expect(await untilStatus(signIns, 'chatgpt', 'signed_in')).toMatchObject({ plan: 'pro' })
  expect(used).toEqual(['chatgpt'])
})

test('a Claude Code login that ends on a Console sign-in, with its API key, is signed in without a plan', async () => {
  const { signIns, stage, used } = await claudeSignIns(claudeSignedOut)
  await signIns.start('claude')
  await untilStatus(signIns, 'claude', 'signing_in')

  await writeFile(
    join(stage, 'finish'),
    JSON.stringify({ ...claudePlan, apiKeySource: '/login managed key' }),
  )
  expect(await untilStatus(signIns, 'claude', 'signed_in_without_plan')).toEqual({
    id: 'claude',
    state: 'signed_in_without_plan',
    why: 'Claude Code is signed in with an API key (/login managed key), not a Claude plan.',
  })
  expect(used).toEqual([])
})

test("Codex's login lands in Etlo's Codex folder and nowhere else, and is signed in with the plan", async () => {
  const home = await usersOwnHome()
  const { signIns, stage, codexHome, used } = await codexSignIns()

  await signIns.start('chatgpt')
  const waiting = await until(
    () => statusOf(signIns, 'chatgpt'),
    (status) => status?.state === 'signing_in' && status.link !== undefined,
  )
  expect(waiting).toMatchObject({
    link: 'https://auth.openai.com/oauth/authorize?response_type=code&state=xyz',
  })

  const account = { type: 'chatgpt', email: 'ada@example.com', planType: 'plus', workspaceName: null }
  await writeFile(join(stage, 'finish'), JSON.stringify(account))
  expect(await untilStatus(signIns, 'chatgpt', 'signed_in')).toEqual({
    id: 'chatgpt',
    state: 'signed_in',
    email: 'ada@example.com',
    plan: 'plus',
  })
  expect(used).toEqual(['chatgpt'])
  expect(exists(join(codexHome, 'auth.json'))).toBe(true)
  expect(await readdir(home, { recursive: true })).toEqual(['own-codex'])
  const originators = await readFile(join(stage, 'originators.log'), 'utf8')
  expect(originators).toContain('login etlo\n')
  expect(originators).toContain('app-server etlo\n')
  expect(originators).not.toContain('codex_cli_rs')
})

test('Codex signed in with an API key is signed in without a plan', async () => {
  const { signIns, stage, used } = await codexSignIns()
  await signIns.start('chatgpt')
  await untilStatus(signIns, 'chatgpt', 'signing_in')

  await writeFile(join(stage, 'finish'), JSON.stringify({ type: 'apiKey' }))
  expect(await untilStatus(signIns, 'chatgpt', 'signed_in_without_plan')).toEqual({
    id: 'chatgpt',
    state: 'signed_in_without_plan',
    why: 'Codex is signed in with an API key, not a ChatGPT plan.',
  })
  expect(used).toEqual([])
})

test('cancel stops the login and what it started, and the agent stays as it was', async () => {
  const { signIns, stage, used } = await claudeSignIns(claudeSignedOut)
  await signIns.start('claude')
  await until(
    () => statusOf(signIns, 'claude'),
    (status) => status?.state === 'signing_in' && status.link !== undefined,
  )
  const child = Number(await readFile(join(stage, 'child.pid'), 'utf8'))
  expect(alive(child)).toBe(true)

  expect(await signIns.cancel('claude')).toEqual({ id: 'claude', state: 'signed_out' })
  await until(
    async () => alive(child),
    (running) => !running,
  )
  expect(used).toEqual([])
})

test('a login that waits too long is stopped and says so', async () => {
  const { signIns, stage } = await claudeSignIns(claudeSignedOut, { loginTimeoutMs: 100 })
  await signIns.start('claude')

  expect(await untilStatus(signIns, 'claude', 'failed')).toEqual({
    id: 'claude',
    state: 'failed',
    message:
      'Signing in to Claude took longer than 100 ms, so it was stopped. Try again, or pick another way to run the agent.',
  })
  const child = Number(await readFile(join(stage, 'child.pid'), 'utf8'))
  await until(
    async () => alive(child),
    (running) => !running,
  )
})

test('starting a second provider sign-in while another is running is refused until it finishes or is cancelled', async () => {
  const stage = await claudeStage(claudeSignedOut)
  const codexStage = await tempFolder('etlo-fake-codex-')
  const { engine } = await engineWithClis({ claude: fakeClaude(stage), chatgpt: fakeCodex(codexStage) })

  await engine.signIn(owner, 'claude')
  await untilSetup(engine, 'claude', 'signing_in')

  await expect(engine.signIn(owner, 'chatgpt')).rejects.toThrow(
    'Finish or cancel the Claude sign-in before starting another',
  )

  await engine.cancelSignIn(owner, 'claude')
  await engine.signIn(owner, 'chatgpt')
  await untilSetup(engine, 'chatgpt', 'signing_in')
  await engine.cancelSignIn(owner, 'chatgpt')
})

test('Claude Code already signed in with a plan, as in the terminal, is used without signing in again', async () => {
  const { signIns, stage, used } = await claudeSignIns(claudePlan)

  await signIns.start('claude')

  expect(await untilStatus(signIns, 'claude', 'signed_in')).toMatchObject({ email: 'ada@example.com' })
  expect(used).toEqual(['claude'])
  const runs = await readFile(join(stage, 'runs.log'), 'utf8')
  expect(runs).not.toContain('auth login')
})

test("a downloaded CLI's sign-in is read before it is picked, and the agent keeps running as it was", async () => {
  const { signIns, used } = await claudeSignIns(claudePlan, { preinstalled: false })

  await signIns.downloadStart('claude')

  expect(await untilStatus(signIns, 'claude', 'signed_in')).toMatchObject({
    email: 'ada@example.com',
    plan: 'max',
  })
  expect(used).toEqual([])
})

test('a CLI signed in some other way than a plan says nothing about it until it is picked', async () => {
  const { signIns } = await claudeSignIns(
    { ...claudePlan, apiKeySource: 'ANTHROPIC_API_KEY' },
    { preinstalled: false },
  )

  await signIns.downloadStart('claude')

  expect(await untilStatus(signIns, 'claude', 'downloaded')).toMatchObject({
    id: 'claude',
    state: 'downloaded',
  })
  await signIns.start('claude')
  expect(await untilStatus(signIns, 'claude', 'signed_in_without_plan')).toMatchObject({ id: 'claude' })
})

test('picking a downloaded sign-in first says it is checking, not waiting for the browser', async () => {
  const { signIns, used } = await claudeSignIns(claudePlan, { preinstalled: false })
  await signIns.downloadStart('claude')
  await untilStatus(signIns, 'claude', 'signed_in')

  expect(await signIns.start('claude')).toEqual({ id: 'claude', state: 'checking' })
  await until(
    async () => used,
    (ids) => ids.includes('claude'),
  )
})

test('Claude Code signed in with an API key is reported without a plan, and Use Claude runs no login', async () => {
  const { signIns, stage, used } = await claudeSignIns({ ...claudePlan, apiKeySource: 'ANTHROPIC_API_KEY' })

  await signIns.start('claude')

  expect(await untilStatus(signIns, 'claude', 'signed_in_without_plan')).toEqual({
    id: 'claude',
    state: 'signed_in_without_plan',
    why: 'Claude Code is signed in with an API key (ANTHROPIC_API_KEY), not a Claude plan.',
  })
  const runs = await readFile(join(stage, 'runs.log'), 'utf8')
  expect(runs).not.toContain('auth login')
  expect(used).toEqual([])
})

test('a ChatGPT plan Codex reports as unknown, or not at all, counts as a plan; free and Go do not', async () => {
  const { signIns, codexHome } = await codexSignIns()
  const read = async (signedInAs: object) => {
    await codexSignIn(codexHome, signedInAs)
    await signIns.start('chatgpt')
    return until(
      () => statusOf(signIns, 'chatgpt'),
      (status) => status?.state === 'signed_in' || status?.state === 'signed_in_without_plan',
    )
  }
  const chatgpt = { type: 'chatgpt', email: 'ada@example.com' }

  expect(await read({ ...chatgpt, planType: 'unknown' })).toMatchObject({ state: 'signed_in', plan: null })
  expect(await read(chatgpt)).toMatchObject({ state: 'signed_in', plan: null })
  expect(await read({ ...chatgpt, planType: 'free' })).toMatchObject({ state: 'signed_in_without_plan' })
  expect(await read({ ...chatgpt, planType: 'go' })).toMatchObject({ state: 'signed_in_without_plan' })
})
