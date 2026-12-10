import { UTC } from '@etlo/calendar'
import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type LanguageModel, simulateReadableStream, type UIMessageChunk } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { Engine } from '../../../engine.ts'
import {
  cleanup,
  demoEngine,
  onCleanup,
  owner,
  serveTestEngine,
  silentLogger,
  type TestEngineOptions,
  workspaceOf,
} from '../../../testing/harness.ts'
import { AGENT_EFFORT, agentInstructions } from '../../agent.ts'
import type { AgentTurnRequest } from '../../agent-turn.ts'
import { ModelRuntime } from '../../model-runtime.ts'
import { cliTurnFor, downloadedClis, fakeBinary, resultText, testProcesses } from '../fakes.ts'
import { ClaudeCli, type ClaudeQuery } from './cli.ts'
import { assistantError, scriptedClaude } from './fake.ts'

afterEach(cleanup)

const user = (text: string) => ({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] })

const signInEnvironment = { HOME: '/Users/ada', PATH: '/usr/bin:/bin', DISABLE_UPDATES: '1' }

interface RunsOn {
  runtime: 'claude' | LanguageModel
}

async function claudeEngine(
  query: ClaudeQuery,
  options: TestEngineOptions = {},
  turn: { startTimeoutMs?: number } = {},
) {
  const folder = await mkdtemp(join(tmpdir(), 'etlo-claude-'))
  onCleanup(() => rm(folder, { recursive: true, force: true }))
  const workingFolder = join(folder, 'claude-cwd')
  const log = options.log ?? silentLogger
  const processes = await testProcesses()
  const claude = new ClaudeCli({ processes, log, scripted: { claudeQuery: query } })
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const executable = (await downloads.executable('claude'))!
  const runsOn: RunsOn = { runtime: 'claude' }
  let url: URL | undefined
  const engine: Engine = await demoEngine({
    ...options,
    agentRuntime: async () => {
      if (runsOn.runtime !== 'claude') {
        return new ModelRuntime({ engine, model: runsOn.runtime, apiKeys: {}, log })
      }
      return cliTurnFor(engine, {
        id: 'claude',
        cli: claude,
        hold: () => downloads.hold('claude'),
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

function apiKeyModel(tool: string, input: unknown, text: string) {
  const usage = {
    inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 2, text: 2, reasoning: undefined },
  }
  const toolCall = {
    type: 'tool-call' as const,
    toolCallId: 'call_1',
    toolName: tool,
    input: JSON.stringify(input),
  }
  const textParts = [
    { type: 'text-start' as const, id: 't' },
    { type: 'text-delta' as const, id: 't', delta: text },
    { type: 'text-end' as const, id: 't' },
  ]
  const steps = [
    { parts: [toolCall], unified: 'tool-calls' as const },
    { parts: textParts, unified: 'stop' as const },
  ]
  let calls = 0
  return new MockLanguageModelV4({
    doStream: async () => {
      const { parts, unified } = steps[calls++] ?? steps[1]!
      const finish = { type: 'finish' as const, finishReason: { unified, raw: undefined }, usage }
      const chunks = [{ type: 'stream-start' as const, warnings: [] }, ...parts, finish]
      return { stream: simulateReadableStream({ chunks }) }
    },
  })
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

test('a Claude turn that saves a model and a dashboard is one history entry, and undoes as one', async () => {
  const { query } = scriptedClaude([
    [
      { call: 'save_model', input: wonDeals },
      { call: 'save_dashboard', input: { id: 'won', title: 'Won', blocks: [wonWidget] } },
      { text: 'Saved a model and a dashboard.' },
    ],
  ])
  const { engine } = await claudeEngine(query)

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

test("the stream carries Claude's thinking, its text and the engine's tool parts with a connector test's progress", async () => {
  const api = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json([{ id: 'falcon' }]) })
  onCleanup(() => api.stop(true))
  const { query, calls } = scriptedClaude([
    [
      { thinking: 'Testing the connector first.' },
      { call: 'test_connector', input: { id: 'spacex' } },
      { text: 'The SpaceX connector works.' },
    ],
  ])
  const { engine } = await claudeEngine(query, { allowPrivateNetwork: true })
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
  expect(JSON.parse(resultText(calls[0]!.results[0]))).toMatchObject({ status: 'tested', ok: true })
  const answer = ending.messages.at(-1)!
  expect(answer.parts.map((part) => part.type)).toEqual(['reasoning', 'tool-test_connector', 'text'])
  expect(answer.parts.at(-1)).toMatchObject({ type: 'text', text: 'The SpaceX connector works.' })
  expect(ending.usage).toEqual({
    model: 'claude-test',
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 6,
    cacheWriteTokens: 2,
  })
})

test("Claude Code gets none of its own tools or the user's settings, only Etlo's tools and prompt", async () => {
  const { query, calls } = scriptedClaude([[{ text: 'Hi.' }]])
  const { engine, workingFolder, executable } = await claudeEngine(query)

  await runTurn(engine, { messages: [user('hi')], dashboardId: 'sales' })

  const { options, servers } = calls[0]!
  expect(options.tools).toEqual([])
  expect(options.settingSources).toEqual([])
  expect(options.strictMcpConfig).toBe(true)
  expect(options.permissionMode).toBe('dontAsk')
  expect(options.allowedTools).toContain('mcp__etlo__save_model')
  expect(options.allowedTools!.every((name) => name.startsWith('mcp__etlo__'))).toBe(true)
  expect(options.systemPrompt).toBe(
    agentInstructions({
      principal: owner,
      timezone: UTC,
      dashboardId: 'sales',
      projectContext: await engine.projectContext(owner),
    }),
  )
  expect(options.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
  expect(options.effort).toBe(AGENT_EFFORT)
  expect(options.pathToClaudeCodeExecutable).toBe(executable)
  expect(options.cwd).toBe(workingFolder)
  expect(options.mcpServers).toBeUndefined()
  const server = servers?.etlo
  expect(server).toMatchObject({ type: 'http', url: expect.stringMatching(/\/_mcp\/turn$/) })
  const authorization = server?.type === 'http' ? server.headers?.Authorization : undefined
  expect(authorization).toMatch(/^Bearer \S{20,}$/)
  expect(JSON.stringify(options)).not.toContain(authorization!.slice('Bearer '.length))
  expect(options.env).toEqual({ ...signInEnvironment, CLAUDE_AGENT_SDK_CLIENT_APP: 'etlo' })
})

test('a thread switched from an API key starts a Claude session from its transcript; the next turn resumes it', async () => {
  const { query, calls } = scriptedClaude([
    [{ text: 'Charted.' }],
    [{ text: 'By owner.' }],
    [{ text: 'Back.' }],
  ])
  const { engine, runsOn } = await claudeEngine(query)
  runsOn.runtime = apiKeyModel('save_model', wonDeals, 'Saved won deals.')
  const first = await runTurn(engine, { messages: [user('Save won deals as a model')] })
  const { threadId } = first

  runsOn.runtime = 'claude'
  const second = await runTurn(engine, {
    threadId,
    messages: [...first.ending.messages, user('Now chart them')],
  })
  const opened = calls[0]!
  expect(opened.options.resume).toBeUndefined()
  expect(opened.options.sessionId).toEqual(expect.any(String))
  const [transcript] = opened.prompts
  expect(transcript).toContain('User: Save won deals as a model')
  expect(transcript).toContain(
    `Tool call save_model, input ${JSON.stringify(wonDeals)}: returned {"table":"models.won_deals"`,
  )
  expect(transcript).toContain('Assistant: Saved won deals.')
  expect(transcript).toEndWith('Now chart them')

  const third = await runTurn(engine, {
    threadId,
    messages: [...second.ending.messages, user('And by owner?')],
  })
  expect(calls[1]!.options.resume).toBe(opened.options.sessionId)
  expect(calls[1]!.options.sessionId).toBeUndefined()
  expect(calls[1]!.prompts).toEqual(['And by owner?'])

  runsOn.runtime = apiKeyModel('list_tables', {}, 'Listed.')
  const fourth = await runTurn(engine, {
    threadId,
    messages: [...third.ending.messages, user('List the tables')],
  })
  runsOn.runtime = 'claude'
  await runTurn(engine, { threadId, messages: [...fourth.ending.messages, user('Back to Claude')] })
  expect(calls[2]!.options.resume).toBeUndefined()
  expect(calls[2]!.prompts[0]).toContain('Assistant: By owner.')
  expect(calls[2]!.prompts[0]).toContain('Assistant: Listed.')
})

test.each(['result', 'thrown'] as const)(
  'a session Claude Code no longer has (said in its %s) is started again from the transcript, in the same turn',
  async (forgetting) => {
    const { query, calls, forget } = scriptedClaude(
      [[{ text: 'First answer.' }], [], [{ text: 'Second answer.' }]],
      { forgetting },
    )
    const { engine } = await claudeEngine(query)
    const first = await runTurn(engine, { messages: [user('Hello')] })
    const recorded = calls[0]!.options.sessionId

    forget()
    const second = await runTurn(engine, {
      threadId: first.threadId,
      messages: [...first.ending.messages, user('Still there?')],
    })

    expect(calls[1]!.options.resume).toBe(recorded)
    expect(calls[2]!.options.resume).toBeUndefined()
    expect(calls[2]!.prompts[0]).toContain('Assistant: First answer.')
    expect(calls[2]!.prompts[0]).toEndWith('Still there?')
    expect(JSON.stringify(second.ending.messages.at(-1))).toContain('Second answer.')
    expect(second.chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }))

    await runTurn(engine, {
      threadId: first.threadId,
      messages: [...second.ending.messages, user('And now?')],
    })
    expect(calls[3]!.options.resume).toBe(calls[2]!.options.sessionId)
  },
)

test('a new session whose result reads forgotten ends the turn with an error, since only a continued one can be', async () => {
  const { query, calls } = scriptedClaude([
    [
      {
        result: {
          subtype: 'error_during_execution',
          is_error: true,
          errors: ['No conversation found with session ID: 0000'],
        },
      },
    ],
    [{ text: 'Never run.' }],
  ])
  const { engine } = await claudeEngine(query)

  const { chunks } = await runTurn(engine, { messages: [user('Hello')] })

  expect(calls).toHaveLength(1)
  expect(calls[0]!.options.resume).toBeUndefined()
  expect(chunks).toContainEqual({
    type: 'error',
    errorText: 'Claude Code lost a session it had only just started',
  })
})

test('stop interrupts the session; the late save joins the turn and the unfinished call is closed on the next', async () => {
  const { query, calls } = scriptedClaude([
    [{ call: 'save_model', input: wonDeals }, { text: 'Never sent.' }],
    [{ text: 'Here.' }],
  ])
  const { engine } = await claudeEngine(query)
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

  expect(calls[0]!.interrupted).toBe(true)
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
  expect(calls[1]!.options.resume).toBe(calls[0]!.options.sessionId)
  expect(calls[1]!.prompts).toEqual(['Are you there?'])
})

test("a plan's usage limit ends the turn saying when it resets and pointing to Use an API key", async () => {
  const resetsAt = 1793383200
  const { query } = scriptedClaude([
    [
      {
        message: {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' },
        },
      },
      { message: assistantError('rate_limit', "You've hit your session limit") },
      { result: { subtype: 'success', is_error: true, result: "You've hit your session limit" } },
    ],
  ])
  const { engine } = await claudeEngine(query)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  const error = chunks.find((chunk) => chunk.type === 'error')
  expect(error).toEqual({
    type: 'error',
    errorText:
      "You've reached your Claude plan's usage limit; it resets at 2026-10-30 18:00 UTC. To keep going now, switch to Use an API key in Settings → Agent.",
  })
  expect(chunks).toContainEqual({ type: 'message-metadata', messageMetadata: { failure: 'usage_limit' } })
})

test('an expired sign-in ends the turn asking the user to sign in to Claude again', async () => {
  const { query } = scriptedClaude([
    [
      { message: assistantError('authentication_failed', 'Not logged in · Please run /login') },
      { result: { subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' } },
    ],
  ])
  const { engine } = await claudeEngine(query)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  const error = chunks.find((chunk) => chunk.type === 'error')
  expect(error).toEqual({
    type: 'error',
    errorText:
      'Your Claude sign-in has expired or was signed out. Sign in again: Settings → Agent → Use Claude.',
  })
  expect(chunks).toContainEqual({ type: 'message-metadata', messageMetadata: { failure: 'signed_out' } })
})

const assistantText = (text: string) => ({
  type: 'assistant',
  parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
})

const promptTooLong = {
  result: {
    subtype: 'success',
    is_error: true,
    result: 'Prompt is too long',
    terminal_reason: 'prompt_too_long',
  },
}

test('a resumed session that outgrew the context window is started again from a shortened transcript, in the same turn', async () => {
  const { query, calls } = scriptedClaude([
    [{ text: 'First answer.' }],
    [promptTooLong],
    [{ text: 'Fits now.' }],
    [{ text: 'Still fits.' }],
  ])
  const { engine } = await claudeEngine(query)
  const first = await runTurn(engine, { messages: [user(`Old question ${'x'.repeat(120_000)}`)] })

  const second = await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('And now?')],
  })

  expect(calls[1]!.options.resume).toBe(calls[0]!.options.sessionId)
  const retried = calls[2]!
  expect(retried.options.resume).toBeUndefined()
  const [transcript] = retried.prompts
  expect(transcript).not.toContain('Old question')
  expect(transcript).toContain('(Earlier messages were left out, as the conversation grew too long.)')
  expect(transcript).toContain('Assistant: First answer.')
  expect(transcript).toEndWith('And now?')
  expect(second.chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }))
  expect(JSON.stringify(second.ending.messages.at(-1))).toContain('Fits now.')

  await runTurn(engine, { threadId: first.threadId, messages: [...second.ending.messages, user('More?')] })
  expect(calls[3]!.options.resume).toBe(retried.options.sessionId)
})

test('a conversation too long even shortened ends the turn asking for a new thread, and is never resumed', async () => {
  const { query, calls } = scriptedClaude([[{ text: 'First answer.' }], [promptTooLong], [promptTooLong]])
  const { engine } = await claudeEngine(query)
  const first = await runTurn(engine, { messages: [user('Hello')] })

  const second = await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('And now?')],
  })

  expect(calls).toHaveLength(3)
  expect(second.chunks).toContainEqual({
    type: 'error',
    errorText:
      'This conversation has grown too long for the model to take in. Start a new thread to keep going.',
  })
  await runTurn(engine, { threadId: first.threadId, messages: [...second.ending.messages, user('Again?')] })
  expect(calls[3]!.options.resume).toBeUndefined()
})

test("a model's own limit ends the turn naming the models and pointing to another model", async () => {
  const resetsAt = 1793610000
  const { query } = scriptedClaude([
    [
      {
        message: {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'seven_day_opus' },
        },
      },
      { message: assistantError('rate_limit', "You've hit your Opus limit") },
      { result: { subtype: 'success', is_error: true, result: "You've hit your Opus limit" } },
    ],
  ])
  const { engine } = await claudeEngine(query)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  expect(chunks).toContainEqual({
    type: 'error',
    errorText:
      "You've reached your Claude plan's limit for Opus models; it resets at 2026-11-02 09:00 UTC. To keep going now, pick another model in the chat's model picker.",
  })
  expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'message-metadata' }))
})

test.each([
  [
    'a model limit the turn went on past',
    { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_opus' } },
  ],
  ['a rate limit the SDK retried past', assistantError('rate_limit', 'Rate limited')],
])('%s does not relabel a later, unrelated failure', async (_case, limit) => {
  const { query } = scriptedClaude([
    [
      { message: limit },
      { message: assistantText('Carrying on.') },
      {
        result: {
          subtype: 'error_during_execution',
          is_error: true,
          errors: ['API Error: 500 Internal server error'],
          terminal_reason: 'api_error',
        },
      },
    ],
  ])
  const { engine } = await claudeEngine(query)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  expect(chunks).toContainEqual({
    type: 'error',
    errorText: 'Claude Code ended the turn with an error: API Error: 500 Internal server error',
  })
  expect(chunks).not.toContainEqual(expect.objectContaining({ type: 'message-metadata' }))
})

test("a plan's limit rejected before a server error is not taken for the error", async () => {
  const { query } = scriptedClaude([
    [
      {
        message: {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
        },
      },
      {
        result: {
          subtype: 'success',
          is_error: true,
          result: 'API Error: 529 Overloaded',
          api_error_status: 529,
          terminal_reason: 'api_error',
        },
      },
    ],
  ])
  const { engine } = await claudeEngine(query)

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  expect(chunks).toContainEqual({
    type: 'error',
    errorText: 'Claude Code ended the turn with an error: API Error: 529 Overloaded',
  })
})

test("Claude Code that never takes its MCP server ends the turn saying it didn't start, and is closed", async () => {
  const { query: scripted, calls } = scriptedClaude([[{ text: 'Never sent.' }]])
  const query: ClaudeQuery = (params) => {
    const session = scripted(params)
    return Object.assign(session, { setMcpServers: () => new Promise<never>(() => {}) })
  }
  const { engine } = await claudeEngine(query, {}, { startTimeoutMs: 50 })

  const { chunks } = await runTurn(engine, { messages: [user('hi')] })

  expect(chunks).toContainEqual({ type: 'error', errorText: "Claude Code didn't start; try again." })
  expect(calls[0]!.closed).toBe(true)
  expect(calls[0]!.prompts).toEqual([])
})

test('a tool result larger than Claude Code would keep by default reaches the session whole', async () => {
  const { query, calls } = scriptedClaude([
    [{ call: 'get_model', input: { name: 'large' } }, { text: 'Read it.' }],
  ])
  const { engine } = await claudeEngine(query)
  const sql = `select 1 as x -- ${'long comment '.repeat(12_000)}`
  await engine.saveModel(owner, 'large', sql)

  await runTurn(engine, { messages: [user('Show me the large model')] })

  const text = resultText(calls[0]!.results[0])
  expect(text.length).toBeGreaterThan(150_000)
  expect(text).toContain(JSON.stringify(sql).slice(1, -1))
})

test("Claude Code's prompt names the project timezone of the project it runs in", async () => {
  const { query, calls } = scriptedClaude([[{ text: 'Hi.' }]])
  const { engine } = await claudeEngine(query, { projectTimezone: 'Europe/Berlin' })

  await runTurn(engine, { messages: [user('hi')] })

  expect(calls[0]!.options.systemPrompt).toContain('the project timezone is Europe/Berlin')
})
