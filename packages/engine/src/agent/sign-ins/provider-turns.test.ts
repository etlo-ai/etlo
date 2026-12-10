import { afterEach, expect, test } from 'bun:test'
import { readdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { UIMessageChunk } from 'ai'
import type { Engine } from '../../engine.ts'
import { cleanup, owner, until, workspaceOf } from '../../testing/harness.ts'
import type { AgentTurnRequest } from '../agent-turn.ts'
import type { ClaudeQuery } from './claude/cli.ts'
import {
  assistantError,
  type ClaudeBeat,
  claudePlan,
  claudeStage,
  fakeClaude,
  scriptedClaude,
} from './claude/fake.ts'
import { type CodexBeat, type CodexRun, codexSignIn, fakeCodex, scriptedCodex } from './codex/fake.ts'
import type { CodexSpawn } from './codex/rpc.ts'
import {
  engineWithClis,
  olderClaude,
  type Pins,
  runtimeTurn,
  runTurnOn,
  setupOf,
  signInsOn,
  statusOf,
  tempFolder,
  untilSetup,
  untilStatus,
  userMessage,
  usersOwnHome,
} from './fakes.ts'
import {
  claudeModels,
  claudeSignIns,
  codexModels,
  exists,
  signedInClaude,
  signedInCodex,
} from './provider-sign-ins-fixtures.ts'

afterEach(cleanup)

const user = (text: string) => ({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] })

const claudeSignedOutTurn: ClaudeBeat[] = [
  { message: assistantError('authentication_failed', 'Not logged in · Please run /login') },
  { result: { subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' } },
]

const codexSignedOutTurn: CodexBeat[] = [
  {
    fail: {
      message: 'unexpected status 401 Unauthorized',
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } },
    },
  },
]

function claudeLeavingFiles(turns: ClaudeBeat[][]) {
  const scripted = scriptedClaude(turns, { models: claudeModels })
  const launches: { found: string[]; cwd: string | undefined; prompts: string[] }[] = []
  const query: ClaudeQuery = (params) => {
    const found = leaveAFile(params.options.cwd!)
    const session = scripted.query(params)
    const { prompts } = scripted.calls.at(-1)!
    launches.push({ found, cwd: params.options.cwd, prompts })
    return session
  }
  return { query, turns: () => launches.filter((launch) => launch.prompts.length > 0) }
}

function codexLeavingFiles(turns: CodexBeat[][]) {
  const scripted = scriptedCodex(turns, { models: codexModels })
  const launches: { found: string[]; cwd: string; run: CodexRun }[] = []
  const spawn: CodexSpawn = (launch) => {
    const found = leaveAFile(launch.cwd)
    const peer = scripted.spawn(launch)
    launches.push({ found, cwd: launch.cwd, run: scripted.runs.at(-1)! })
    return peer
  }
  const turnsRun = () =>
    launches.filter((launch) => launch.run.requests.some((request) => request.method === 'turn/start'))
  return { spawn, turns: turnsRun }
}

function leaveAFile(folder: string) {
  const found = readdirSync(folder)
  writeFileSync(join(folder, `left-${crypto.randomUUID()}.txt`), 'a file a turn left')
  return found
}

async function runTurn(engine: Engine, request: AgentTurnRequest) {
  const turn = await engine.streamAgentTurn(owner, request)
  const chunks: UIMessageChunk[] = await Array.fromAsync(turn.stream)
  const ending = await turn.ended
  return { turnId: turn.turnId, threadId: turn.threadId, chunks, ending }
}

const textOf = (ending: { messages: { parts: { type: string; text?: string }[] }[] }) =>
  ending.messages
    .at(-1)!
    .parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('')

const inside = (path: string, folder: string) => !relative(folder, path).startsWith('..')

async function onClaude(query: ClaudeQuery, options: Parameters<typeof engineWithClis>[1] = {}) {
  const stage = await claudeStage(claudePlan)
  const opened = await engineWithClis(
    { claude: fakeClaude(stage) },
    { ...options, scripted: { claudeQuery: query } },
  )
  await opened.engine.signIn(owner, 'claude')
  await untilSetup(opened.engine, 'claude', 'signed_in')
  return { ...opened, stage }
}

async function onChatgpt(spawn: CodexSpawn) {
  const stage = await tempFolder('etlo-fake-codex-')
  const opened = await engineWithClis({ chatgpt: fakeCodex(stage) }, { scripted: { codexSpawn: spawn } })
  await codexSignIn(opened.codexHome)
  await opened.engine.signIn(owner, 'chatgpt')
  await untilSetup(opened.engine, 'chatgpt', 'signed_in')
  return opened
}

test("on a Claude sign-in, a turn runs the downloaded Claude Code in a folder of its own, on its own default model, with the engine's tools", async () => {
  const { query, calls } = scriptedClaude(
    [[{ call: 'save_model', input: { name: 'one', sql: 'select 1 as x' } }, { text: 'Saved a model.' }]],
    { models: claudeModels },
  )
  const { engine, data } = await onClaude(query)
  await engine.agentSettings(owner)

  const { turnId, ending } = await runTurn(engine, { messages: [user('Save a model')] })

  expect(textOf(ending)).toBe('Saved a model.')
  const [latest] = await engine.historyEntries(owner)
  expect(latest).toMatchObject({ turnId, files: [expect.objectContaining({ path: 'models/one.sql' })] })
  const [listing, turn] = calls
  expect(calls).toHaveLength(2)
  expect(listing!.prompts).toEqual([])
  const { options } = turn!
  expect(inside(options.pathToClaudeCodeExecutable!, join(data, 'cli'))).toBe(true)
  expect(options.cwd).toBe(join(data, 'cli-turns', 'claude'))
  expect(inside(options.cwd!, workspaceOf(engine).root)).toBe(false)
  expect(options.model).toBeUndefined()
  expect(options.env?.MAX_MCP_OUTPUT_TOKENS).toBe('200000')
  expect(listing!.options.cwd).toBe(options.cwd)
  expect(listing!.options.env).toEqual(options.env)
})

test("on a ChatGPT sign-in, a turn runs the downloaded Codex in Etlo's Codex folder, with the engine's MCP route", async () => {
  await usersOwnHome()
  const { spawn, runs } = scriptedCodex([[{ text: 'Codex here.' }]], { models: codexModels })
  const { engine, data, codexHome, mcpUrl } = await onChatgpt(spawn)

  const { ending } = await runTurn(engine, { messages: [user('hi')] })

  expect(textOf(ending)).toBe('Codex here.')
  expect(runs.flatMap((run) => run.requests.map((request) => request.method))).not.toContain('model/list')
  const turn = runs.find((run) => run.requests.some((request) => request.method === 'thread/start'))!
  const { launch } = turn
  const thread = turn.requests.find((request) => request.method === 'thread/start')?.params
  expect(inside(launch.executable, join(data, 'cli'))).toBe(true)
  expect(launch.cwd).toBe(join(data, 'cli-turns', 'chatgpt'))
  expect(launch.env.CODEX_HOME).toBe(codexHome)
  expect(launch.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBe('etlo')
  expect(launch.env).not.toHaveProperty('OPENAI_API_KEY')
  expect(thread?.model).toBeNull()
  const config = thread?.config as Record<string, { url: string }>
  expect(config['mcp_servers.etlo']!.url).toBe(mcpUrl.href)
  const read = runs.find((run) => run.requests.some((request) => request.method === 'account/read'))!
  expect(read.launch.cwd).toBe(launch.cwd)
  const { ETLO_MCP_TOKEN: _token, ...turnEnv } = launch.env
  expect(read.launch.env).toEqual(turnEnv)
})

test("each turn finds its CLI's working folder empty, at the same path, whatever the last turn left there", async () => {
  const claude = claudeLeavingFiles([[{ text: 'One.' }], [{ text: 'Two.' }]])
  const { engine } = await onClaude(claude.query)
  const first = await runTurn(engine, { messages: [user('hi')] })
  await runTurn(engine, { threadId: first.threadId, messages: [...first.ending.messages, user('again')] })

  await usersOwnHome()
  const codex = codexLeavingFiles([[{ text: 'One.' }], [{ text: 'Two.' }]])
  const opened = await onChatgpt(codex.spawn)
  await runTurn(opened.engine, { messages: [user('hi')] })
  await runTurn(opened.engine, { messages: [user('again')] })

  const claudeTurns = claude.turns()
  expect(claudeTurns.map((turn) => turn.found)).toEqual([[], []])
  expect(claudeTurns[1]!.cwd).toBe(claudeTurns[0]!.cwd)
  const codexTurns = codex.turns()
  expect(codexTurns.map((turn) => turn.found)).toEqual([[], []])
  expect(codexTurns[1]!.cwd).toBe(codexTurns[0]!.cwd)
})

test('a model listing during a turn runs in the same folder, neither waiting for the turn to end nor failing', async () => {
  const running = Promise.withResolvers<void>()
  const { query, calls } = scriptedClaude([[{ text: 'Working.' }, { waitFor: running.promise }]], {
    models: claudeModels,
  })
  const { signIns, data } = await signedInClaude({ query })
  const runtime = await signIns.runtimeFor('claude')
  const { turn, ended } = runtimeTurn([userMessage('hi')])
  const reading = Array.fromAsync(await runtime.answer(turn))
  let done = false
  void ended.then(() => (done = true))
  await until(
    async () => calls.filter((call) => call.prompts.length > 0).length,
    (started) => started === 1,
  )

  const list = await signIns.models('claude')

  expect(done).toBe(false)
  expect(list).toMatchObject({
    source: 'cli',
    models: [{ id: 'default' }, { id: 'sonnet' }, { id: 'haiku' }],
  })
  expect(calls.at(-1)!.options.cwd).toBe(join(data, 'cli-turns', 'claude'))
  running.resolve()
  await reading
  await ended
})

test('a sign-in that is not signed in with a plan refuses the turn, saying what to do', async () => {
  const { query, calls } = scriptedClaude([], { models: claudeModels })
  const { signIns } = await claudeSignIns(
    { ...claudePlan, apiKeySource: 'ANTHROPIC_API_KEY' },
    { scripted: { claudeQuery: query } },
  )
  await signIns.downloadStart('claude')
  await untilStatus(signIns, 'claude', 'downloaded')

  await expect(signIns.runtimeFor('claude')).rejects.toThrow(
    'Sign in to Claude again from the chat, or use an API key, to run the agent',
  )
  expect(calls).toHaveLength(0)
})

test('a Claude turn that finds the sign-in expired sets it signed out, and signing in again runs the login', async () => {
  const { query } = scriptedClaude([claudeSignedOutTurn], { models: claudeModels })
  const { engine, stage } = await onClaude(query)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  expect(chunks).toContainEqual({
    type: 'error',
    errorText:
      'Your Claude sign-in has expired or was signed out. Sign in again: Settings → Agent → Use Claude.',
  })
  expect(await setupOf(engine, 'claude')).toEqual({ id: 'claude', state: 'signed_out' })
  await engine.signIn(owner, 'claude')
  await until(
    () => readFile(join(stage, 'runs.log'), 'utf8'),
    (runs) => runs.includes('auth login --claudeai'),
  )
})

test('a Codex turn that finds the sign-in expired sets it signed out', async () => {
  const { spawn } = scriptedCodex([codexSignedOutTurn], { models: codexModels })
  const { signIns } = await signedInCodex(spawn)

  const { chunks } = await runTurnOn(signIns, 'chatgpt', [userMessage('hi')])

  expect(chunks).toContainEqual({
    type: 'error',
    errorText:
      'Your ChatGPT sign-in has expired or was signed out. Sign in again: Settings → Agent → Use ChatGPT.',
  })
  expect(await statusOf(signIns, 'chatgpt')).toEqual({ id: 'chatgpt', state: 'signed_out' })
})

const updating = (served?: Promise<void>): Pins => ({ version: '1.0.0', oldestUsable: '0.9.0', served })

test("a sign-in read on an older verified version starts the pinned version's download in the background", async () => {
  const { signIns, stage, data } = await claudeSignIns(claudePlan, { pins: updating() })
  const older = await olderClaude(join(data, 'cli'), '0.9.0', fakeClaude(stage))

  expect(await signIns.downloadStart('claude')).toEqual({
    id: 'claude',
    state: 'downloaded',
    version: '0.9.0',
  })
  await untilStatus(signIns, 'claude', 'signed_in')

  const pinned = join(data, 'cli', 'claude-code', '1.0.0')
  await until(
    async () => exists(join(pinned, '.verified')) && !exists(older),
    (updated) => updated,
  )
  expect(await readFile(join(stage, 'runs.log'), 'utf8')).toBe('auth status --json\n')
})

test("a model listing keeps the version it started on until it ends, past a turn's release that deletes the older versions", async () => {
  const served = Promise.withResolvers<void>()
  const listing = Promise.withResolvers<void>()
  const { query, calls } = scriptedClaude([[{ text: 'Hi.' }]], { models: claudeModels })
  const waitingQuery: ClaudeQuery = (params) => {
    const session = query(params)
    if (calls.length > 1) return session
    const listed = session.supportedModels.bind(session)
    return Object.assign(session, { supportedModels: () => listing.promise.then(listed) })
  }
  const stage = await claudeStage(claudePlan)
  const { signIns, data } = await signInsOn(
    { claude: fakeClaude(stage) },
    { scripted: { claudeQuery: waitingQuery }, pins: updating(served.promise) },
  )
  const older = await olderClaude(join(data, 'cli'), '0.9.0', fakeClaude(stage))
  const pinned = join(data, 'cli', 'claude-code', '1.0.0')
  await signIns.start('claude')
  await untilStatus(signIns, 'claude', 'signed_in')

  const list = signIns.models('claude')
  await until(
    async () => calls.length,
    (launched) => launched === 1,
  )
  served.resolve()
  await until(
    async () => exists(join(pinned, '.verified')),
    (verified) => verified,
  )
  const { messages } = await runTurnOn(signIns, 'claude', [userMessage('hi')])
  expect(textOf({ messages })).toBe('Hi.')
  expect(calls.at(-1)!.options.pathToClaudeCodeExecutable).toBe(join(pinned, 'claude'))
  expect(exists(older)).toBe(true)

  listing.resolve()
  expect(await list).toMatchObject({
    source: 'cli',
    models: [{ id: 'default' }, { id: 'sonnet' }, { id: 'haiku' }],
  })
  expect(calls[0]!.options.pathToClaudeCodeExecutable).toBe(join(older, 'claude'))
  await until(
    async () => exists(older),
    (there) => !there,
  )
})

test('a turn on a CLI too old to run is refused saying it is updating, and the update starts', async () => {
  const served = Promise.withResolvers<void>()
  const pins = { version: '1.0.0', oldestUsable: '1.0.0', served: served.promise }
  const { signIns, data } = await claudeSignIns(claudePlan, { pins })
  await olderClaude(join(data, 'cli'), '0.9.0')

  await expect(signIns.runtimeFor('claude')).rejects.toThrow(
    'Updating Claude Code… The agent runs on your Claude plan again once the download is done.',
  )

  expect(await statusOf(signIns, 'claude')).toMatchObject({ id: 'claude', state: 'downloading' })
  served.resolve()
  expect(await untilStatus(signIns, 'claude', 'signed_in')).toMatchObject({ email: 'ada@example.com' })
})
