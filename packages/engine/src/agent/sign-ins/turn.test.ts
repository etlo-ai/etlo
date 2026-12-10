import { afterEach, expect, test } from 'bun:test'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Engine } from '../../engine.ts'
import { cleanup, openTestEngine, owner, silentLogger, until } from '../../testing/harness.ts'
import type { AgentUIMessage } from '../agent.ts'
import type { AgentTurnRequest } from '../agent-turn.ts'
import type { CliAnswer, CliTurnOutcome } from './answer.ts'
import { CliDownloads, type HeldCli } from './downloads.ts'
import {
  CLI_NAMES,
  cliTurnFor,
  downloadedClis,
  fakeBinary,
  olderClaude,
  pinnedFakes,
  tempFolder,
  testProcesses,
} from './fakes.ts'
import { instructionsHash, type SessionOpening, sessionOpening } from './session.ts'
import type { CliRun, CliSessionOptions, ProviderCli } from './sign-ins.ts'

afterEach(cleanup)

const user = (text: string) => ({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] })

type Beat =
  | { text: string }
  | { until: Promise<unknown> }
  | { waitForStop: true }
  | { outcome: CliTurnOutcome | 'forgotten' }

interface SessionSeen {
  opening: SessionOpening
  sessionId: string
  run: CliRun
  tools: string[]
  instructions: string
  model: string | undefined
  stopped: boolean
}

function scriptedCli(scripts: Beat[][]) {
  const sessions: SessionSeen[] = []
  const cli: ProviderCli = {
    ...CLI_NAMES.claude,
    plans: 'Claude Pro and above',
    provider: 'anthropic',
    loginArgs: [],
    signInPage: () => false,
    environment: () => ({}),
    readSignIn: () => Promise.reject(new Error('not read in this test')),
    listModels: () => Promise.reject(new Error('not listed in this test')),
    runSession: async (run, opening, answer, session) => {
      const script = scripts[sessions.length] ?? []
      const sessionId = opening.kind === 'resume' ? opening.sessionId : crypto.randomUUID()
      const seen: SessionSeen = {
        opening,
        sessionId,
        run,
        tools: session.tools,
        instructions: session.instructions,
        model: session.model,
        stopped: false,
      }
      sessions.push(seen)
      session.opened(sessionId)
      return play(script, answer, session, seen)
    },
  }
  return { cli, sessions }
}

async function play(
  script: Beat[],
  answer: CliAnswer,
  session: CliSessionOptions,
  seen: SessionSeen,
): Promise<CliTurnOutcome | 'forgotten'> {
  for (const beat of script) {
    if ('text' in beat) {
      const id = answer.openBlock('text')
      answer.append(id, beat.text)
      answer.closeBlock(id)
    }
    if ('until' in beat) await beat.until
    if ('waitForStop' in beat) {
      await aborted(session.signal)
      seen.stopped = true
    }
    if ('outcome' in beat) return beat.outcome
  }
  answer.countUsage({ model: 'scripted', inputTokens: 10, outputTokens: 4 })
  return { kind: 'answered' }
}

const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

interface Setup {
  downloads: CliDownloads
  cli: ProviderCli
  workingFolder?: (engine: Engine) => string
}

async function engineOn(setup: Setup) {
  const data = await tempFolder('etlo-data-')
  const counts = { held: 0, released: 0 }
  const hold = async () => {
    counts.held++
    const held = await setup.downloads.hold('claude')
    if (!held) return null
    const release = async () => {
      counts.released++
      await held.release()
    }
    return { ...held, release } satisfies HeldCli
  }
  const processes = await testProcesses()
  const engine: Engine = await openTestEngine({
    blank: false,
    agentRuntime: async () =>
      cliTurnFor(engine, {
        id: 'claude',
        cli: setup.cli,
        hold,
        processes,
        mcpUrl: new URL('http://127.0.0.1:9/mcp'),
        workingFolder: setup.workingFolder?.(engine) ?? join(data, 'cli-turns', 'claude'),
        environment: { HOME: '/Users/ada' },
        log: silentLogger,
      }),
  })
  return { engine, counts }
}

async function runTurn(engine: Engine, request: AgentTurnRequest) {
  const turn = await engine.streamAgentTurn(owner, request)
  const chunks = await Array.fromAsync(turn.stream)
  return { turnId: turn.turnId, threadId: turn.threadId, chunks, ending: await turn.ended }
}

test('the CLI is held when the answer starts and let go once it has ended, seen as its version folder let go', async () => {
  const dir = await tempFolder('etlo-cli-')
  const older = await olderClaude(dir, '0.9.0')
  const manifest = pinnedFakes({ claude: fakeBinary('claude') }, { version: '1.0.0', oldestUsable: '0.9.0' })
  const downloads = new CliDownloads({ dir, manifest, clis: CLI_NAMES })
  const looking = Promise.withResolvers<void>()
  const { cli, sessions } = scriptedCli([[{ text: 'Hi.' }, { until: looking.promise }]])
  const { engine, counts } = await engineOn({ downloads, cli })
  expect(counts.held).toBe(0)

  const turn = await engine.streamAgentTurn(owner, { messages: [user('hi')] })
  expect(counts).toEqual({ held: 1, released: 0 })
  await downloads.settled('claude')
  expect(await downloads.executable('claude')).toBe(join(dir, 'claude-code', '1.0.0', 'claude'))
  expect(await exists(older)).toBe(true)
  looking.resolve()
  const chunks = await Array.fromAsync(turn.stream)
  await turn.ended

  expect(sessions[0]!.run.executable).toBe(join(older, 'claude'))
  expect(chunks).toContainEqual({ type: 'text-delta', id: expect.any(String), delta: 'Hi.' })
  await until(
    () => exists(older),
    (there) => !there,
  )
  expect(counts).toEqual({ held: 1, released: 1 })
})

test('an answer that fails before it starts lets the CLI go too', async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([[{ text: 'Never run.' }]])
  const { engine, counts } = await engineOn({
    downloads,
    cli,
    workingFolder: (opened) => join(opened.root, '..'),
  })

  await expect(engine.streamAgentTurn(owner, { messages: [user('hi')] })).rejects.toThrow(
    'overlaps the workspace',
  )

  expect(sessions).toHaveLength(0)
  expect(counts).toEqual({ held: 1, released: 1 })
  expect(await engine.threads(owner)).toEqual([])
})

test('the thread keeps the session the CLI opened, and its next turn continues it with only the new message', async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([[{ text: 'First.' }], [{ text: 'Second.' }]])
  const { engine } = await engineOn({ downloads, cli })

  const first = await runTurn(engine, { messages: [user('Hello')], dashboardId: 'sales' })
  const second = await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('Again?')],
  })

  expect(sessions[0]!.opening).toEqual({
    kind: 'new',
    prompt:
      '<context>\nThe user was looking at the dashboard "sales"; get_dashboard reads it.\n</context>\nHello',
  })
  expect(sessions[1]!.opening).toEqual({
    kind: 'resume',
    sessionId: sessions[0]!.sessionId,
    prompt: 'Again?',
  })
  expect(second.chunks).toContainEqual({ type: 'text-delta', id: expect.any(String), delta: 'Second.' })
  expect(second.ending.usage).toMatchObject({ model: 'scripted', inputTokens: 10, outputTokens: 4 })
  expect(sessions[0]!.tools).toContain('add_source')
  expect(sessions[0]!.instructions).toContain('Context notes:')
  expect(sessions[0]!.run).toMatchObject({
    executable: expect.stringMatching(/claude-code\/1\.0\.0\/claude$/),
    env: { HOME: '/Users/ada' },
    cwd: expect.stringMatching(/cli-turns\/claude$/),
  })
})

test("a resumed session's message carries the block selected now, which the session's system prompt never does", async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([[{ text: 'First.' }], [{ text: 'Second.' }], [{ text: 'Third.' }]])
  const { engine } = await engineOn({ downloads, cli })
  const editing = (selected: string) => ({ dashboardId: 'sales', editor: { selected } })

  const first = await runTurn(engine, { ...editing('won_revenue'), messages: [user('Colour this')] })
  const second = await runTurn(engine, {
    ...editing('stalled_deals'),
    threadId: first.threadId,
    messages: [...first.ending.messages, user('I meant this table')],
  })
  await engine.editDashboardDraft(owner, 'sales', { kind: 'settings', title: 'Pipeline' })
  await runTurn(engine, {
    ...editing('stalled_deals'),
    threadId: first.threadId,
    messages: [...second.ending.messages, user('And after my edit')],
  })

  expect(sessions[0]!.opening.prompt).toContain('The draft as this message was sent:')
  const resumed = sessions[1]!.opening
  expect(resumed).toMatchObject({ kind: 'resume', sessionId: sessions[0]!.sessionId })
  expect(resumed.prompt).toContain('The selected block is "stalled_deals" (table, "Stalled deals").')
  expect(resumed.prompt).not.toContain('The draft as this message was sent:')
  expect(resumed.prompt).toEndWith('</context>\nI meant this table')
  expect(sessions[2]!.opening).toMatchObject({ kind: 'resume', sessionId: sessions[0]!.sessionId })
  expect(sessions[2]!.opening.prompt).toContain('The draft as this message was sent:')
  expect(sessions[2]!.opening.prompt).toContain('"title":"Pipeline"')
  expect(sessions[1]!.instructions).toBe(sessions[0]!.instructions)
  expect(sessions[0]!.instructions).not.toContain('won_revenue')
})

test("a thread that moves into the dashboard editor starts a new session, since the CLI would keep the old one's instructions", async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([[{ text: 'First.' }], [{ text: 'Second.' }], [{ text: 'Third.' }]])
  const { engine } = await engineOn({ downloads, cli })

  const first = await runTurn(engine, { dashboardId: 'sales', messages: [user('What is this?')] })
  const second = await runTurn(engine, {
    dashboardId: 'sales',
    editor: { selected: 'won_revenue' },
    threadId: first.threadId,
    messages: [...first.ending.messages, user('Make it weekly')],
  })
  await runTurn(engine, {
    dashboardId: 'sales',
    editor: {},
    threadId: first.threadId,
    messages: [...second.ending.messages, user('And the title')],
  })

  const editorSession = sessions[1]!
  expect(editorSession.opening.kind).toBe('new')
  expect(editorSession.instructions).toContain('The dashboard editor:')
  expect(editorSession.opening.prompt).toContain(
    'User: <context>\nThe user was looking at the dashboard "sales"; get_dashboard reads it.\n</context>\nWhat is this?',
  )
  expect(sessions[2]!.opening).toMatchObject({ kind: 'resume', sessionId: editorSession.sessionId })
})

test('a thread that moves into the explore view and out keeps its session, the widget told in the message', async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([[{ text: 'First.' }], [{ text: 'Second.' }], [{ text: 'Third.' }]])
  const { engine } = await engineOn({ downloads, cli })

  const first = await runTurn(engine, { dashboardId: 'sales', messages: [user('What is this?')] })
  const second = await runTurn(engine, {
    dashboardId: 'sales',
    explore: { widgetId: 'won_revenue', point: { value: 120000 } },
    threadId: first.threadId,
    messages: [...first.ending.messages, user('Why is it 120,000?')],
  })
  await runTurn(engine, {
    dashboardId: 'sales',
    threadId: first.threadId,
    messages: [...second.ending.messages, user('And the rest?')],
  })

  expect(sessions[1]!.opening).toMatchObject({ kind: 'resume', sessionId: sessions[0]!.sessionId })
  expect(sessions[1]!.opening.prompt).toContain(
    'The user was looking at the widget "won_revenue" ("Won revenue") of the dashboard "sales" in the explore view; get_dashboard reads its sql and rows.',
  )
  expect(sessions[1]!.opening.prompt).toEndWith(
    'The clicked point is the value: 120000.\n</context>\nWhy is it 120,000?',
  )
  expect(sessions[2]!.opening).toMatchObject({ kind: 'resume', sessionId: sessions[0]!.sessionId })
  expect(sessions[1]!.instructions).toBe(sessions[0]!.instructions)
})

test('a session recorded before its instructions were kept is not resumed, nor one on other instructions', () => {
  const record = (instructionsHash: string | null) => ({
    thread: {
      id: 'th1',
      userId: owner.subject.id,
      title: null,
      createdAt: '',
      updatedAt: '',
      cliSession: { signIn: 'claude' as const, id: 's1', instructionsHash },
    },
    messages: [user('Hello')] as AgentUIMessage[],
  })

  expect(sessionOpening('claude', record(instructionsHash('Etlo')), 'Etlo').kind).toBe('resume')
  expect(sessionOpening('claude', record(null), 'Etlo').kind).toBe('new')
  expect(sessionOpening('claude', record(instructionsHash('Etlo')), 'Etlo, in the editor').kind).toBe('new')
})

test('a continued session the CLI reports forgotten runs again as a new session from the transcript, in the same turn', async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([
    [{ text: 'First answer.' }],
    [{ outcome: 'forgotten' }],
    [{ text: 'Second answer.' }],
    [{ text: 'Third answer.' }],
  ])
  const { engine, counts } = await engineOn({ downloads, cli })
  const first = await runTurn(engine, { messages: [user('Hello')] })

  const second = await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('Still there?')],
  })

  expect(sessions[1]!.opening).toMatchObject({ kind: 'resume', sessionId: sessions[0]!.sessionId })
  const retried = sessions[2]!.opening
  expect(retried.kind).toBe('new')
  expect(retried.prompt).toContain('User: Hello')
  expect(retried.prompt).toContain('Assistant: First answer.')
  expect(retried.prompt).toEndWith('Still there?')
  expect(second.chunks).toContainEqual({
    type: 'text-delta',
    id: expect.any(String),
    delta: 'Second answer.',
  })
  expect(second.chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }))
  expect(second.chunks.at(-1)).toEqual({ type: 'finish' })
  expect(counts).toEqual({ held: 2, released: 2 })

  await runTurn(engine, { threadId: first.threadId, messages: [...second.ending.messages, user('And now?')] })
  expect(sessions[3]!.opening).toMatchObject({ kind: 'resume', sessionId: sessions[2]!.sessionId })
})

test('a new session the CLI reports forgotten is an error, since only a continued one can be', async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([[{ outcome: 'forgotten' }], [{ text: 'Never run.' }]])
  const { engine, counts } = await engineOn({ downloads, cli })

  const { chunks } = await runTurn(engine, { messages: [user('Hello')] })

  expect(sessions).toHaveLength(1)
  expect(chunks).toContainEqual({
    type: 'error',
    errorText: 'Claude Code lost a session it had only just started',
  })
  expect(counts).toEqual({ held: 1, released: 1 })
})

const contextFull = { outcome: { kind: 'context_full' } as const }

test('a continued session that outgrew the context window runs once more as a new session from a shortened transcript', async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([
    [{ text: 'First answer.' }],
    [contextFull],
    [{ text: 'Fits now.' }],
    [{ text: 'Still fits.' }],
  ])
  const { engine } = await engineOn({ downloads, cli })
  const first = await runTurn(engine, { messages: [user(`Old question ${'x'.repeat(120_000)}`)] })

  const second = await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('And now?')],
  })

  expect(sessions[1]!.opening).toMatchObject({ kind: 'resume', sessionId: sessions[0]!.sessionId })
  const retried = sessions[2]!.opening
  expect(retried.kind).toBe('new')
  expect(retried.prompt).not.toContain('Old question')
  expect(retried.prompt).toContain('(Earlier messages were left out, as the conversation grew too long.)')
  expect(retried.prompt).toContain('Assistant: First answer.')
  expect(retried.prompt).toEndWith('And now?')
  expect(second.chunks).toContainEqual({ type: 'text-delta', id: expect.any(String), delta: 'Fits now.' })
  expect(second.chunks).not.toContainEqual(expect.objectContaining({ type: 'error' }))

  await runTurn(engine, { threadId: first.threadId, messages: [...second.ending.messages, user('More?')] })
  expect(sessions[3]!.opening).toMatchObject({ kind: 'resume', sessionId: sessions[2]!.sessionId })
})

test("a conversation too long even shortened ends the turn asking for a new thread, and the thread's session is forgotten", async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([
    [{ text: 'First answer.' }],
    [contextFull],
    [contextFull],
    [{ text: 'Started over.' }],
  ])
  const { engine } = await engineOn({ downloads, cli })
  const first = await runTurn(engine, { messages: [user('Hello')] })

  const second = await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('And now?')],
  })

  expect(sessions).toHaveLength(3)
  expect(second.chunks).toContainEqual({
    type: 'error',
    errorText:
      'This conversation has grown too long for the model to take in. Start a new thread to keep going.',
  })
  await runTurn(engine, { threadId: first.threadId, messages: [...second.ending.messages, user('Again?')] })
  expect(sessions[3]!.opening.kind).toBe('new')
})

test('a stop interrupts the session and nothing more reaches the chat', async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([
    [{ text: 'Working.' }, { waitForStop: true }, { text: 'Never sent.' }],
  ])
  const { engine, counts } = await engineOn({ downloads, cli })
  const stop = new AbortController()

  const turn = await engine.streamAgentTurn(owner, { messages: [user('hi')], signal: stop.signal })
  const reading = Array.fromAsync(turn.stream)
  await until(
    async () => sessions.length,
    (started) => started === 1,
  )
  stop.abort()
  const chunks = await reading
  const ending = await turn.ended

  expect(sessions[0]!.stopped).toBe(true)
  expect(chunks).toContainEqual({ type: 'text-delta', id: expect.any(String), delta: 'Working.' })
  expect(chunks.at(-1)).toEqual({ type: 'abort' })
  expect(JSON.stringify(chunks)).not.toContain('Never sent.')
  expect(JSON.stringify(ending.messages)).not.toContain('Never sent.')
  expect(counts).toEqual({ held: 1, released: 1 })
})

test('updating context.md refreshes CLI instructions and starts a new session with the updated context', async () => {
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  const { cli, sessions } = scriptedCli([[{ text: 'First.' }], [{ text: 'Second.' }]])
  const { engine } = await engineOn({ downloads, cli })
  await engine.saveProjectContext(owner, '')

  const first = await runTurn(engine, { messages: [user('Hello')] })
  expect(sessions[0]!.instructions).not.toContain('<project_context>')

  await engine.saveProjectContext(owner, 'Fiscal year starts April 1.')
  await runTurn(engine, {
    threadId: first.threadId,
    messages: [...first.ending.messages, user('What is our fiscal year?')],
  })

  expect(sessions[1]!.opening.kind).toBe('new')
  expect(sessions[1]!.instructions).toContain('<project_context>')
  expect(sessions[1]!.instructions).toContain('Fiscal year starts April 1.')
})
