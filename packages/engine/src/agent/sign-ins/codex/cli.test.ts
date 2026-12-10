import { UTC } from '@etlo/calendar'
import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUIMessageStream, type UIMessageChunk } from 'ai'
import type { Engine, EngineOptions } from '../../../engine.ts'
import {
  cleanup,
  demoEngine,
  onCleanup,
  owner,
  recordingLogger,
  serveTestEngine,
  silentLogger,
  workspaceOf,
} from '../../../testing/harness.ts'
import { AGENT_EFFORT, agentInstructions } from '../../agent.ts'
import type { AgentRuntime, AgentTurnRequest } from '../../agent-turn.ts'
import { cliTurnFor, downloadedClis, fakeBinary, resultText, testProcesses } from '../fakes.ts'
import { CodexCli } from './cli.ts'
import { type CodexRun, scriptedCodex } from './fake.ts'
import type { CodexSpawn } from './rpc.ts'

afterEach(cleanup)

const user = (text: string) => ({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] })

const signInEnvironment = { HOME: '/Users/ada', PATH: '/usr/bin:/bin', CODEX_HOME: '/data/codex' }

interface RunsOn {
  runtime: 'chatgpt' | 'claude'
}

const claudeStandIn: AgentRuntime = {
  answer: async (turn) =>
    createUIMessageStream({
      originalMessages: turn.messages,
      execute: ({ writer }) => {
        turn.recordSession({ signIn: 'claude', id: crypto.randomUUID(), instructionsHash: 'any' })
        writer.write({ type: 'start', messageMetadata: turn.metadata })
        writer.write({ type: 'text-start', id: 'text-0' })
        writer.write({ type: 'text-delta', id: 'text-0', delta: 'Claude here.' })
        writer.write({ type: 'text-end', id: 'text-0' })
        writer.write({ type: 'finish' })
      },
      onEnd: ({ messages }) => turn.end(messages),
    }),
}

async function codexEngine(
  spawn: CodexSpawn | undefined,
  options: Partial<EngineOptions> = {},
  build = fakeBinary('codex'),
  turn: { startTimeoutMs?: number } = {},
) {
  const folder = await mkdtemp(join(tmpdir(), 'etlo-codex-'))
  onCleanup(() => rm(folder, { recursive: true, force: true }))
  const workingFolder = join(folder, 'codex-cwd')
  const log = options.log ?? silentLogger
  const processes = await testProcesses()
  const codex = new CodexCli({ processes, log, scripted: { codexSpawn: spawn } })
  const { downloads } = await downloadedClis({ chatgpt: build })
  const executable = (await downloads.executable('chatgpt'))!
  const runsOn: RunsOn = { runtime: 'chatgpt' }
  let url: URL | undefined
  const engine: Engine = await demoEngine({
    ...options,
    agentRuntime: async () => {
      if (runsOn.runtime === 'claude') return claudeStandIn
      return cliTurnFor(engine, {
        id: 'chatgpt',
        cli: codex,
        hold: () => downloads.hold('chatgpt'),
        processes,
        mcpUrl: url!,
        workingFolder,
        environment: signInEnvironment,
        log,
        ...turn,
      })
    },
  })
  const server = serveTestEngine(engine)
  url = new URL('/_mcp/turn', server.url)
  return { engine, runsOn, workingFolder, executable }
}

async function runTurn(engine: Engine, request: AgentTurnRequest) {
  const turn = await engine.streamAgentTurn(owner, request)
  const chunks: UIMessageChunk[] = await Array.fromAsync(turn.stream)
  const ending = await turn.ended
  return { turnId: turn.turnId, threadId: turn.threadId, chunks, ending }
}

const wonDeals = { name: 'won_deals', sql: 'select * from models.deals where is_won' }
const wonWidget = {
  id: 'won_by_owner',
  title: 'Won by owner',
  type: 'bar',
  x: 'owner',
  y: 'won',
  sql: 'select owner, sum(amount) as won from models.won_deals group by 1 order by 2 desc',
}

test('a Codex turn that saves a model and a dashboard is one history entry, and undoes as one', async () => {
  const { spawn } = scriptedCodex([
    [
      { call: 'save_model', input: wonDeals },
      { call: 'save_dashboard', input: { id: 'won', title: 'Won', blocks: [wonWidget] } },
      { text: 'Saved a model and a dashboard.' },
    ],
  ])
  const { engine } = await codexEngine(spawn)

  const { turnId, ending } = await runTurn(engine, { messages: [user('Chart won deals by owner')] })

  expect(JSON.stringify(ending.messages.at(-1))).toContain('Saved a model and a dashboard.')
  const [latest] = await engine.historyEntries(owner)
  expect(latest).toMatchObject({ turnId, title: 'Agent: Chart won deals by owner' })
  expect(await workspaceOf(engine).models()).toContainEqual(expect.objectContaining({ name: 'won_deals' }))
  expect((await workspaceOf(engine).dashboards()).map((dashboard) => dashboard.id)).toContain('won')

  await engine.undo(owner, { turnId })
  expect(await workspaceOf(engine).models()).not.toContainEqual(
    expect.objectContaining({ name: 'won_deals' }),
  )
  expect((await workspaceOf(engine).dashboards()).map((dashboard) => dashboard.id)).not.toContain('won')
})

test("the stream carries Codex's reasoning summaries, its text and the engine's tool parts with a connector test's progress", async () => {
  const api = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json([{ id: 'falcon' }]) })
  onCleanup(() => api.stop(true))
  const { spawn, runs } = scriptedCodex([
    [
      { reasoning: 'Testing the connector first.' },
      { call: 'test_connector', input: { id: 'spacex' } },
      { text: 'The SpaceX connector works.' },
    ],
  ])
  const { engine } = await codexEngine(spawn, { allowPrivateNetwork: true })
  await engine.saveConnector(owner, {
    id: 'spacex',
    name: 'SpaceX',
    hosts: ['127.0.0.1'],
    baseUrl: new URL('/v4', api.url).href,
    auth: { type: 'none' },
    streams: [
      {
        name: 'launches',
        path: '/launches',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ],
  })

  const { turnId, threadId, chunks, ending } = await runTurn(engine, {
    messages: [user('Test the SpaceX connector')],
  })

  expect(chunks[0]).toMatchObject({ type: 'start', messageMetadata: { turnId, threadId } })
  expect(chunks).toContainEqual({
    type: 'reasoning-delta',
    id: expect.any(String),
    delta: 'Testing the connector first.',
  })
  expect(chunks).toContainEqual(
    expect.objectContaining({
      type: 'tool-input-available',
      toolName: 'test_connector',
      input: { id: 'spacex' },
    }),
  )
  expect(chunks).toContainEqual(
    expect.objectContaining({
      type: 'tool-output-available',
      preliminary: true,
      output: { status: 'running', progress: ['Reading launches'] },
    }),
  )
  expect(chunks.at(-1)).toEqual({ type: 'finish' })
  expect(JSON.parse(resultText(runs[0]!.results[0]))).toMatchObject({ status: 'tested', ok: true })
  const answer = ending.messages.at(-1)!
  expect(answer.parts.map((part) => part.type)).toEqual(['reasoning', 'tool-test_connector', 'text'])
  expect(answer.parts.at(-1)).toMatchObject({ type: 'text', text: 'The SpaceX connector works.' })
  expect(ending.usage).toEqual({
    model: 'gpt-test',
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 6,
    cacheWriteTokens: null,
  })
  expect(runs[0]!.closed).toBe(true)
})

test("Codex's thread switches its own tools off and names only Etlo's tools, prompt and an empty folder", async () => {
  const { spawn, runs } = scriptedCodex([[{ text: 'Hi.' }]])
  const { engine, workingFolder, executable } = await codexEngine(spawn)

  await runTurn(engine, { messages: [user('hi')], dashboardId: 'sales' })

  const { launch, requests } = runs[0]!
  expect(requests.map((request) => request.method)).toEqual(['initialize', 'thread/start', 'turn/start'])
  const start = requests[1]!.params
  const config = start.config as Record<string, unknown>
  for (const feature of ['shell_tool', 'unified_exec', 'view_image', 'multi_agent', 'apps', 'plugins']) {
    expect(config[`features.${feature}`]).toBe(false)
  }
  expect(config['agents.enabled']).toBe(false)
  expect(config.tool_output_token_limit).toBe(200_000)
  expect(config.model_verbosity).toBe('medium')
  expect(config['features.multi_agent_v2']).toBe(false)
  expect(config.web_search).toBe('disabled')
  expect(config['tools.update_plan.enabled']).toBe(false)
  expect(config['mcp_servers.etlo']).toMatchObject({
    url: expect.stringMatching(/\/_mcp\/turn$/),
    bearer_token_env_var: 'ETLO_MCP_TOKEN',
    default_tools_approval_mode: 'approve',
  })
  const context = await engine.projectContext(owner)
  expect(start).toMatchObject({
    approvalPolicy: 'never',
    sandbox: 'read-only',
    baseInstructions: agentInstructions({
      principal: owner,
      timezone: UTC,
      dashboardId: 'sales',
      projectContext: context,
    }),
  })
  expect(start.cwd).toBe(workingFolder)
  expect(launch.cwd).toBe(workingFolder)
  expect(workingFolder.startsWith(workspaceOf(engine).root)).toBe(false)
  expect(await readdir(workingFolder)).toEqual([])
  expect(requests[2]!.params).toMatchObject({ effort: AGENT_EFFORT, summary: 'auto' })
  expect(launch.executable).toBe(executable)
  expect(launch.args).toEqual(['app-server'])
  const token = launch.env.ETLO_MCP_TOKEN!
  expect(token.length).toBeGreaterThan(20)
  expect(launch.env).toEqual({ ...signInEnvironment, ETLO_MCP_TOKEN: token })
  expect(JSON.stringify(requests)).not.toContain(token)
})

function sent(run: CodexRun | undefined, method: string) {
  const request = run?.requests.find((candidate) => candidate.method === method)
  if (!request) throw new Error(`The runtime sent no ${method}`)
  return request.params
}

function promptOf(run: CodexRun | undefined) {
  const { input } = sent(run, 'turn/start') as { input: { type: string; text: string }[] }
  return input.map((part) => part.text).join('')
}

test('a thread switched from Claude starts a Codex thread from its transcript; the next turn resumes it', async () => {
  const { spawn, runs } = scriptedCodex([[{ text: 'Charted.' }], [{ text: 'By owner.' }]])
  const { engine, runsOn } = await codexEngine(spawn)
  runsOn.runtime = 'claude'
  const first = await runTurn(engine, { messages: [user('Save won deals as a model')] })
  const { threadId } = first

  runsOn.runtime = 'chatgpt'
  const second = await runTurn(engine, {
    threadId,
    messages: [...first.ending.messages, user('Now chart them')],
  })
  expect(runs[0]!.requests.map((request) => request.method)).not.toContain('thread/resume')
  const transcript = promptOf(runs[0])
  expect(transcript).toContain('User: Save won deals as a model')
  expect(transcript).toContain('Assistant: Claude here.')
  expect(transcript).toEndWith('Now chart them')

  await runTurn(engine, { threadId, messages: [...second.ending.messages, user('And by owner?')] })
  const resumed = sent(runs[1], 'thread/resume')
  const { threadId: started } = sent(runs[0], 'turn/start')
  expect(resumed.threadId).toBe(started)
  expect(resumed.config).toEqual(sent(runs[0], 'thread/start').config)
  expect(promptOf(runs[1])).toBe('And by owner?')
})

test('a thread Codex no longer has is started again from the transcript, in the same turn', async () => {
  const { spawn, runs, forget } = scriptedCodex([[{ text: 'First answer.' }], [{ text: 'Second answer.' }]])
  const { engine } = await codexEngine(spawn)
  const first = await runTurn(engine, { messages: [user('Hello')] })

  forget()
  const second = await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('Still there?')],
  })

  expect(runs[1]!.requests.map((request) => request.method)).toEqual(['initialize', 'thread/resume'])
  expect(runs[1]!.closed).toBe(true)
  expect(runs[2]!.requests.map((request) => request.method)).toEqual([
    'initialize',
    'thread/start',
    'turn/start',
  ])
  expect(promptOf(runs[2])).toContain('Assistant: First answer.')
  expect(promptOf(runs[2])).toEndWith('Still there?')
  expect(JSON.stringify(second.ending.messages.at(-1))).toContain('Second answer.')
  expect(second.chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }))

  await runTurn(engine, { threadId: first.threadId, messages: [...second.ending.messages, user('And now?')] })
  expect(sent(runs[3], 'thread/resume').threadId).toBe(sent(runs[2], 'turn/start').threadId)
})

test('stop interrupts the Codex turn; the late save joins the turn and the unfinished call is closed on the next', async () => {
  const { spawn, runs } = scriptedCodex([
    [{ call: 'save_model', input: wonDeals }, { text: 'Never sent.' }],
    [{ text: 'Here.' }],
  ])
  const { engine } = await codexEngine(spawn)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const saveModel = engine.saveModel.bind(engine)
  engine.saveModel = async (principal, name, sql, options) => {
    started.resolve()
    await release.promise
    return saveModel(principal, name, sql, options)
  }

  const ask = user('Save won deals as a model')
  const stop = new AbortController()
  const turn = await engine.streamAgentTurn(owner, { messages: [ask], signal: stop.signal })
  const reading = Array.fromAsync(turn.stream)
  await started.promise
  stop.abort()
  release.resolve()
  const chunks = await reading
  const ending = await turn.ended

  const { threadId, turnId } = sent(runs[0], 'turn/interrupt')
  expect(threadId).toBe(sent(runs[0], 'turn/start').threadId)
  expect(turnId).toEqual(expect.any(String))
  expect(chunks.at(-1)).toEqual({ type: 'abort' })
  expect(JSON.stringify(chunks)).not.toContain('Never sent.')
  const entry = (await engine.historyEntries(owner)).find((e) => e.turnId === turn.turnId)
  expect(entry?.title).toBe('Agent: Save won deals as a model')
  expect(await workspaceOf(engine).models()).toContainEqual(expect.objectContaining({ name: 'won_deals' }))
  const stopped = ending.messages.at(-1)!
  expect(stopped.parts).toContainEqual(
    expect.objectContaining({ type: 'tool-save_model', state: 'input-available' }),
  )

  const next = await runTurn(engine, {
    threadId: turn.threadId,
    messages: [ask, stopped, user('Are you there?')],
  })
  expect(next.ending.messages[1]!.parts).toContainEqual(
    expect.objectContaining({
      type: 'tool-save_model',
      state: 'output-error',
      errorText: expect.stringMatching(/^The user pressed stop/),
    }),
  )
  expect(sent(runs[1], 'thread/resume').threadId).toBe(threadId)
  expect(promptOf(runs[1])).toBe('Are you there?')
})

const errorOf = (chunks: UIMessageChunk[]) => chunks.find((chunk) => chunk.type === 'error')

test("a plan's usage limit ends the turn saying when it resets and pointing to Use an API key", async () => {
  const resetsAt = 1793383200
  const window = (usedPercent: number, at: number) => ({ usedPercent, windowDurationMins: 300, resetsAt: at })
  const { spawn } = scriptedCodex([
    [
      {
        notify: 'account/rateLimits/updated',
        params: { rateLimits: { primary: window(100, resetsAt), secondary: window(40, resetsAt + 86400) } },
      },
      {
        fail: {
          message: "You've hit your usage limit. Try again at 6:00 PM.",
          codexErrorInfo: 'usageLimitExceeded',
          additionalDetails: null,
        },
      },
    ],
  ])
  const { engine } = await codexEngine(spawn)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  expect(errorOf(chunks)).toEqual({
    type: 'error',
    errorText:
      "You've reached your ChatGPT plan's usage limit; it resets at 2026-10-30 18:00 UTC. To keep going now, switch to Use an API key in Settings → Agent.",
  })
  expect(chunks).toContainEqual({ type: 'message-metadata', messageMetadata: { failure: 'usage_limit' } })
})

test('a usage limit Codex gives no reset time for ends the turn without one', async () => {
  const { spawn } = scriptedCodex([
    [
      {
        notify: 'account/rateLimits/updated',
        params: { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: null } } },
      },
      {
        fail: {
          message: "You've hit your usage limit.",
          codexErrorInfo: 'usageLimitExceeded',
          additionalDetails: null,
        },
      },
    ],
  ])
  const { engine } = await codexEngine(spawn)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  expect(errorOf(chunks)).toEqual({
    type: 'error',
    errorText:
      "You've reached your ChatGPT plan's usage limit. To keep going now, switch to Use an API key in Settings → Agent.",
  })
})

test('Codex with no account reads as signed out', async () => {
  const { spawn } = scriptedCodex([])
  const codexHome = await mkdtemp(join(tmpdir(), 'etlo-codex-home-'))
  onCleanup(() => rm(codexHome, { recursive: true, force: true }))
  const codex = new CodexCli({
    processes: await testProcesses(),
    log: silentLogger,
    scripted: { codexSpawn: spawn },
  })

  const run = {
    executable: 'codex',
    env: { CODEX_HOME: codexHome },
    cwd: codexHome,
    timeoutMs: 5000,
    log: silentLogger,
  }

  expect(await codex.readSignIn(run)).toEqual({ state: 'signed_out' })
})

test('an expired sign-in ends the turn asking the user to sign in to ChatGPT again', async () => {
  const { spawn } = scriptedCodex([
    [
      {
        fail: {
          message: 'unexpected status 401 Unauthorized',
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } },
          additionalDetails: null,
        },
      },
    ],
  ])
  const { engine } = await codexEngine(spawn)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  expect(errorOf(chunks)).toEqual({
    type: 'error',
    errorText:
      'Your ChatGPT sign-in has expired or was signed out. Sign in again: Settings → Agent → Use ChatGPT.',
  })
  expect(chunks).toContainEqual({ type: 'message-metadata', messageMetadata: { failure: 'signed_out' } })
})

test('any other failure ends the turn with what Codex said', async () => {
  const { spawn } = scriptedCodex([
    [
      {
        fail: {
          message: 'The model is overloaded.',
          codexErrorInfo: 'serverOverloaded',
          additionalDetails: null,
        },
      },
    ],
  ])
  const { engine } = await codexEngine(spawn)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  expect(errorOf(chunks)).toEqual({
    type: 'error',
    errorText: 'Codex ended the turn with an error: The model is overloaded.',
  })
  expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'message-metadata' }))
})

function fakeAppServer(stage: string) {
  return `#!${process.execPath}
import fs from 'node:fs'
import path from 'node:path'
if (process.argv[2] === '--version') {
  console.log('codex 1.0.0')
  process.exit(0)
}
const stage = ${JSON.stringify(stage)}
const run = { args: process.argv.slice(2), token: Boolean(process.env.ETLO_MCP_TOKEN) }
fs.writeFileSync(path.join(stage, 'run.json'), JSON.stringify(run))
const send = (message) => console.log(JSON.stringify(message))
console.error('codex: starting with Bearer ' + process.env.ETLO_MCP_TOKEN)
for await (const line of console) {
  if (!line.trim()) continue
  const message = JSON.parse(line)
  if (message.method === 'initialize') send({ id: message.id, result: { userAgent: 'fake' } })
  if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: 'th-1' }, model: 'gpt-fake' } })
  if (message.method === 'turn/start') {
    send({ id: message.id, result: { turn: { id: 'tu-1', status: 'inProgress', error: null } } })
    send({ method: 'item/agentMessage/delta', params: { threadId: 'th-1', turnId: 'tu-1', itemId: 'm', delta: 'Answered by a process.' } })
    send({ method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 'tu-1', status: 'completed', error: null } } })
  }
}
fs.writeFileSync(path.join(stage, 'exited'), '')
`
}

test('the downloaded Codex runs as an app-server on stdio and exits with the turn', async () => {
  const stage = await mkdtemp(join(tmpdir(), 'etlo-codex-bin-'))
  onCleanup(() => rm(stage, { recursive: true, force: true }))
  const { log, lines } = recordingLogger()
  const { engine } = await codexEngine(undefined, { log }, fakeAppServer(stage))

  const { chunks, ending } = await runTurn(engine, { messages: [user('hi')] })

  expect(chunks).toContainEqual({
    type: 'text-delta',
    id: expect.any(String),
    delta: 'Answered by a process.',
  })
  expect(chunks.at(-1)).toEqual({ type: 'finish' })
  expect(ending.messages.at(-1)!.parts).toContainEqual(
    expect.objectContaining({ type: 'text', text: 'Answered by a process.' }),
  )
  expect(JSON.parse(await readFile(join(stage, 'run.json'), 'utf8'))).toEqual({
    args: ['app-server'],
    token: true,
  })
  expect(lines.some((line) => line.message.includes('codex: starting with Bearer ***'))).toBe(true)
  expect(await readdir(stage)).toContain('exited')
})

const contextWindowExceeded = {
  fail: {
    message: 'Codex ran out of room in the model context window.',
    codexErrorInfo: 'contextWindowExceeded',
    additionalDetails: null,
  },
}

test('a resumed Codex thread that outgrew the context window is started again from a shortened transcript, in the same turn', async () => {
  const { spawn, runs } = scriptedCodex([
    [{ text: 'First answer.' }],
    [contextWindowExceeded],
    [{ text: 'Fits now.' }],
    [{ text: 'Still fits.' }],
  ])
  const { engine } = await codexEngine(spawn)
  const first = await runTurn(engine, { messages: [user(`Old question ${'x'.repeat(120_000)}`)] })

  const second = await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('And now?')],
  })

  expect(runs[1]!.requests.map((request) => request.method)).toEqual([
    'initialize',
    'thread/resume',
    'turn/start',
  ])
  expect(runs[2]!.requests.map((request) => request.method)).toEqual([
    'initialize',
    'thread/start',
    'turn/start',
  ])
  expect(promptOf(runs[2])).not.toContain('Old question')
  expect(promptOf(runs[2])).toContain('(Earlier messages were left out, as the conversation grew too long.)')
  expect(promptOf(runs[2])).toContain('Assistant: First answer.')
  expect(promptOf(runs[2])).toEndWith('And now?')
  expect(second.chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }))
  expect(JSON.stringify(second.ending.messages.at(-1))).toContain('Fits now.')

  await runTurn(engine, { threadId: first.threadId, messages: [...second.ending.messages, user('More?')] })
  expect(sent(runs[3], 'thread/resume').threadId).toBe(sent(runs[2], 'turn/start').threadId)
})

test('a conversation too long for Codex even shortened ends the turn asking for a new thread, and is never resumed', async () => {
  const { spawn, runs } = scriptedCodex([
    [{ text: 'First answer.' }],
    [contextWindowExceeded],
    [contextWindowExceeded],
  ])
  const { engine } = await codexEngine(spawn)
  const first = await runTurn(engine, { messages: [user('Hello')] })

  const second = await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('And now?')],
  })

  expect(runs).toHaveLength(3)
  expect(errorOf(second.chunks)).toEqual({
    type: 'error',
    errorText:
      'This conversation has grown too long for the model to take in. Start a new thread to keep going.',
  })
  await runTurn(engine, { threadId: first.threadId, messages: [...second.ending.messages, user('Again?')] })
  expect(runs[3]!.requests.map((request) => request.method)).toEqual([
    'initialize',
    'thread/start',
    'turn/start',
  ])
})

test.each(['initialize', 'thread/start', 'turn/start'])(
  "Codex that never answers %s ends the turn saying it didn't start, and is closed",
  async (unanswered) => {
    const { spawn: scripted, runs } = scriptedCodex([[{ text: 'Never sent.' }]])
    const spawn: CodexSpawn = (launch) => {
      const peer = scripted(launch)
      return {
        ...peer,
        send: (message) => {
          if (message.method !== unanswered) peer.send(message)
        },
      }
    }
    const { engine } = await codexEngine(spawn, {}, undefined, { startTimeoutMs: 50 })

    const { chunks } = await runTurn(engine, { messages: [user('hi')] })

    expect(errorOf(chunks)).toEqual({ type: 'error', errorText: "Codex didn't start; try again." })
    expect(runs[0]!.closed).toBe(true)
  },
)

test('a tool result larger than Codex would keep by default reaches the thread whole', async () => {
  const { spawn, runs } = scriptedCodex([
    [{ call: 'get_model', input: { name: 'large' } }, { text: 'Read it.' }],
  ])
  const { engine } = await codexEngine(spawn)
  const sql = `select 1 as x -- ${'long comment '.repeat(12_000)}`
  await engine.saveModel(owner, 'large', sql)

  await runTurn(engine, { messages: [user('Show me the large model')] })

  const text = resultText(runs[0]!.results[0])
  expect(text.length).toBeGreaterThan(150_000)
  expect(text).toContain(JSON.stringify(sql).slice(1, -1))
})
