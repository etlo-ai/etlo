import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import git from 'isomorphic-git'
import fs from 'node:fs'
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServerConfig, Options } from '@anthropic-ai/claude-agent-sdk'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createUIMessageStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { type AgentUIMessage, buildAgent } from '../agent/agent.ts'
import type { AgentRuntime, AgentTurnRequest } from '../agent/agent-turn.ts'
import { type CliManifest, currentPlatform } from '../agent/sign-ins/manifest.ts'
import { claudePlan, claudeStage, fakeClaude } from '../agent/sign-ins/claude/fake.ts'
import { codexSignIn, fakeCodex } from '../agent/sign-ins/codex/fake.ts'
import {
  cliTurnFor,
  downloadedClis,
  engineWithClis,
  fakeBinary,
  noSignInTurns,
  tempFolder,
  testProcesses,
  untilSetup,
} from '../agent/sign-ins/fakes.ts'
import { ClaudeCli } from '../agent/sign-ins/claude/cli.ts'
import type { ClaudeQuery } from '../agent/sign-ins/claude/cli.ts'
import { CodexCli } from '../agent/sign-ins/codex/cli.ts'
import type { CodexSpawn, JsonRpcMessage } from '../agent/sign-ins/codex/rpc.ts'
import { PermissionDenied, type Principal } from '../auth/principal.ts'
import { type Engine } from '../engine.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  demoEngine,
  member,
  onCleanup,
  openTestAccounts,
  openTestEngine,
  owner,
  recordingLogger,
  serveTestEngine,
  serveTestWorkspaces,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { keyApi, step } from './fixtures.ts'
import { BUILT_IN_THEMES } from '@etlo/theme'

afterEach(cleanup)

function tokenHoldingRuntime() {
  const minted = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  const runtime: AgentRuntime = {
    answer: async (turn) =>
      createUIMessageStream<AgentUIMessage>({
        originalMessages: turn.messages,
        execute: async ({ writer }) => {
          writer.write({ type: 'start', messageMetadata: turn.metadata })
          minted.resolve(turn.grantTools((chunk) => writer.write(chunk)).token)
          await release.promise
          writer.write({ type: 'finish' })
        },
        onEnd: ({ messages }) => turn.end(messages),
      }),
  }
  return { runtime, token: minted.promise, release: release.resolve }
}

async function heldTurn(
  engine: Engine,
  held: ReturnType<typeof tokenHoldingRuntime>,
  principal: Principal,
  where: Pick<AgentTurnRequest, 'dashboardId' | 'editor'> = {},
) {
  const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Probe the tools' }] }
  const turn = await engine.streamAgentTurn(principal, { messages: [message], ...where })
  const read = Array.fromAsync(turn.stream)
  const token = await held.token
  async function end() {
    held.release()
    await read
    await turn.ended
  }
  return { token, end }
}

const turnUrl = (server: { url: URL }) => new URL('/_mcp/turn', server.url).href

async function mcpStatus(url: string, authorization?: string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  await response.body?.cancel()
  return response.status
}

describe("the agent's MCP route", () => {
  test('refuses no token, an unknown one and the app’s own token; a live turn token is let in', async () => {
    const held = tokenHoldingRuntime()
    const engine = await openTestEngine({ agentRuntime: async () => held.runtime })
    const server = serveTestEngine(engine, 'launch-token')
    const url = turnUrl(server)
    const turn = await heldTurn(engine, held, owner)

    expect(await mcpStatus(url)).toBe(401)
    expect(await mcpStatus(url, 'Bearer not-a-turn-token')).toBe(401)
    expect(await mcpStatus(url, 'Bearer launch-token')).toBe(401)
    expect(await mcpStatus(url, turn.token)).toBe(401)
    expect(await mcpStatus(url, `Bearer ${turn.token}`)).toBe(200)
    await turn.end()
  })

  test("refuses another workspace's turn token", async () => {
    const held = tokenHoldingRuntime()
    const a = await openTestEngine({ agentRuntime: async () => held.runtime })
    const b = await openTestEngine()
    const server = serveTestWorkspaces({
      engines: new Map([
        ['a', a],
        ['b', b],
      ]),
      defaultId: 'a',
    })
    const base = `http://127.0.0.1:${server.port}`
    const turn = await heldTurn(a, held, owner)

    expect(await mcpStatus(`${base}/w/b/_mcp/turn`, `Bearer ${turn.token}`)).toBe(401)
    expect(await mcpStatus(`${base}/w/a/_mcp/turn`, `Bearer ${turn.token}`)).toBe(200)
    await turn.end()
  })

  test('refuses the token of an earlier turn in the same workspace while a later turn runs', async () => {
    const first = tokenHoldingRuntime()
    const second = tokenHoldingRuntime()
    const runtimes = [first.runtime, second.runtime]
    const engine = await openTestEngine({ agentRuntime: async () => runtimes.shift()! })
    const url = turnUrl(serveTestEngine(engine))
    const earlier = await heldTurn(engine, first, owner)
    await earlier.end()

    const later = await heldTurn(engine, second, owner)

    expect(await mcpStatus(url, `Bearer ${earlier.token}`)).toBe(401)
    expect(await mcpStatus(url, `Bearer ${later.token}`)).toBe(200)
    await later.end()
  })

  test("refuses a turn's token once the turn has ended", async () => {
    const held = tokenHoldingRuntime()
    const engine = await openTestEngine({ agentRuntime: async () => held.runtime })
    const server = serveTestEngine(engine)
    const url = turnUrl(server)
    const turn = await heldTurn(engine, held, owner)
    expect(await mcpStatus(url, `Bearer ${turn.token}`)).toBe(200)

    await turn.end()

    expect(await mcpStatus(url, `Bearer ${turn.token}`)).toBe(401)
  })

  test('refuses the token of a turn whose runtime failed after minting it', async () => {
    let token = ''
    const failing: AgentRuntime = {
      answer: async (turn) => {
        token = turn.grantTools(() => {}).token
        throw new Error('The CLI did not start')
      },
    }
    const engine = await openTestEngine({ agentRuntime: async () => failing })
    const server = serveTestEngine(engine)
    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Probe the tools' }] }

    await expect(engine.streamAgentTurn(owner, { messages: [message] })).rejects.toThrow(
      'The CLI did not start',
    )

    expect(await mcpStatus(turnUrl(server), `Bearer ${token}`)).toBe(401)
  })

  test("a member's turn token neither lists nor runs the manage tools", async () => {
    const held = tokenHoldingRuntime()
    const engine = await openTestEngine({ agentRuntime: async () => held.runtime })
    const server = serveTestEngine(engine)
    const turn = await heldTurn(engine, held, member)
    const client = new Client({ name: 'probe', version: '1.0.0' })
    const headers = { authorization: `Bearer ${turn.token}` }
    const transport = new StreamableHTTPClientTransport(new URL(turnUrl(server)), {
      requestInit: { headers },
    })
    await client.connect(transport)

    const names = (await client.listTools()).tools.map((tool) => tool.name)
    const added = await client.callTool({
      name: 'add_source',
      arguments: { connector: 'demo', name: 'Sneaky' },
    })
    await client.close()
    await turn.end()

    expect(names).toContain('save_model')
    expect(names).not.toContain('add_source')
    expect(names).not.toContain('test_connector')
    expect(names).not.toContain('save_stream')
    expect(names).not.toContain('remove_stream')
    expect(added.isError).toBe(true)
    expect(JSON.stringify(added.content)).toContain("unavailable tool 'add_source'")
    expect((await workspaceOf(engine).sources()).map((source) => source.name)).not.toContain('Sneaky')
  })

  test("a turn token in the dashboard editor lists only the editor's tools, and edits the draft, never the file", async () => {
    const held = tokenHoldingRuntime()
    const engine = await openTestEngine({ agentRuntime: async () => held.runtime, blank: false })
    const server = serveTestEngine(engine)
    const saved = await workspaceOf(engine).dashboard('sales')
    const turn = await heldTurn(engine, held, owner, { dashboardId: 'sales', editor: {} })
    const client = new Client({ name: 'probe', version: '1.0.0' })
    const headers = { authorization: `Bearer ${turn.token}` }
    const transport = new StreamableHTTPClientTransport(new URL(turnUrl(server)), {
      requestInit: { headers },
    })
    await client.connect(transport)

    const names = (await client.listTools()).tools.map((tool) => tool.name)
    const deleted = await client.callTool({ name: 'delete_dashboard', arguments: { id: 'sales' } })
    const removed = await client.callTool({ name: 'remove_block', arguments: { id: 'intro' } })
    await client.close()
    await turn.end()

    expect(names).toContain('update_block')
    for (const absent of ['save_dashboard', 'delete_dashboard', 'save_model', 'delete_model', 'add_source']) {
      expect(names).not.toContain(absent)
    }
    expect(deleted.isError).toBe(true)
    expect(removed.isError).toBeFalsy()
    expect(await workspaceOf(engine).dashboard('sales')).toEqual(saved)
    const draft = await engine.dashboardDraft(owner, 'sales')
    expect(draft.dashboard.blocks.map((block) => block.id)).not.toContain('intro')
  })
})

describe('a turn on the Claude sign-in', () => {
  async function claudeTurns(fail: (token: string) => string, workingFolder?: (engine: Engine) => string) {
    const { log, lines } = recordingLogger()
    const { query, calls } = failingClaude(fail)
    const folder = await mkdtemp(join(tmpdir(), 'etlo-claude-'))
    onCleanup(() => rm(folder, { recursive: true, force: true }))
    let url: URL | undefined
    const processes = await testProcesses()
    const claude = new ClaudeCli({ processes, log, scripted: { claudeQuery: query } })
    const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
    const engine: Engine = await openTestEngine({
      blank: false,
      log,
      agentRuntime: async () =>
        cliTurnFor(engine, {
          id: 'claude',
          cli: claude,
          hold: () => downloads.hold('claude'),
          processes,
          mcpUrl: url!,
          workingFolder: workingFolder?.(engine) ?? join(folder, 'cwd'),
          environment: { DISABLE_UPDATES: '1' },
          log,
        }),
    })
    url = new URL('/_mcp/turn', serveTestEngine(engine).url)
    return { engine, lines, calls }
  }

  function failingClaude(fail: (token: string) => string) {
    const calls: { options: Options; prompts: string[] }[] = []
    const query: ClaudeQuery = ({ prompt, options }) => {
      const prompts: string[] = []
      calls.push({ options, prompts })
      let token = ''
      async function* play() {
        for await (const message of prompt) {
          prompts.push(JSON.stringify(message.message.content))
          options.stderr?.(fail(token))
          const errors = [fail(token)]
          yield {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors,
            usage: { input_tokens: 0, output_tokens: 0 },
          } as never
        }
      }
      return Object.assign(play(), {
        interrupt: async () => undefined,
        setMcpServers: async (servers: Record<string, McpServerConfig>) => {
          const server = servers.etlo
          token = server?.type === 'http' ? (server.headers?.Authorization ?? '').slice('Bearer '.length) : ''
          return { added: ['etlo'], removed: [], errors: {} }
        },
        supportedModels: async () => [],
        close: () => {},
      })
    }
    return { query, calls }
  }

  test("a CLI error quoting the turn's MCP token reaches the chat and the log masked", async () => {
    let seen = ''
    const { engine, lines } = await claudeTurns((token) => {
      seen = token
      return `MCP server "etlo" failed: 401 for Authorization: Bearer ${token}`
    })
    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }

    const turn = await engine.streamAgentTurn(owner, { messages: [message] })
    const chunks = await Array.fromAsync(turn.stream)

    expect(seen.length).toBeGreaterThan(20)
    expect(chunks).toContainEqual({
      type: 'error',
      errorText:
        'Claude Code ended the turn with an error: MCP server "etlo" failed: 401 for Authorization: Bearer ***',
    })
    expect(JSON.stringify(chunks)).not.toContain(seen)
    expect(lines.some((line) => line.message.includes('Bearer ***'))).toBe(true)
    expect(JSON.stringify(lines)).not.toContain(seen)
  })

  test('a CLI error quoting a saved API key reaches the chat and the log masked', async () => {
    const key = 'sk-ant-saved-key-0123456789'
    const { log, lines } = recordingLogger()
    const { query } = failingClaude(() => `401 for x-api-key: ${key}`)
    const stage = await claudeStage(claudePlan)
    const { engine } = await engineWithClis(
      { claude: fakeClaude(stage) },
      { log, scripted: { claudeQuery: query } },
    )
    await engine.updateAgentSettings(owner, { provider: 'anthropic', apiKey: key })
    await engine.signIn(owner, 'claude')
    await untilSetup(engine, 'claude', 'signed_in')
    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }

    const chunks = await Array.fromAsync(
      (await engine.streamAgentTurn(owner, { messages: [message] })).stream,
    )

    expect(chunks).toContainEqual({
      type: 'error',
      errorText: 'Claude Code ended the turn with an error: 401 for x-api-key: ***',
    })
    expect(JSON.stringify(chunks)).not.toContain(key)
    expect(lines.some((line) => line.message.includes('x-api-key: ***'))).toBe(true)
    expect(JSON.stringify(lines)).not.toContain(key)
  })

  test('a working folder that is the workspace, or holds it, is refused before the CLI starts', async () => {
    for (const folder of [
      (engine: Engine) => workspaceOf(engine).root,
      (engine: Engine) => join(workspaceOf(engine).root, '..'),
    ]) {
      const { engine, calls } = await claudeTurns(() => 'unused', folder)
      const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }
      const before = await readdir(workspaceOf(engine).root)

      await expect(engine.streamAgentTurn(owner, { messages: [message] })).rejects.toThrow(
        'overlaps the workspace',
      )

      expect(calls).toHaveLength(0)
      expect(await readdir(workspaceOf(engine).root)).toEqual(before)
    }
  })

  test("a member's Claude Code is allowed only the tools a member's agent gets", async () => {
    const { engine, calls } = await claudeTurns(() => 'stopped')
    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }

    await Array.fromAsync((await engine.streamAgentTurn(member, { messages: [message] })).stream)

    const allowed = calls[0]!.options.allowedTools
    expect(allowed).toContain('mcp__etlo__save_model')
    expect(allowed).not.toContain('mcp__etlo__add_source')
    expect(allowed).not.toContain('mcp__etlo__test_connector')
  })

  test('Claude Code is allowed the theme tools only for a client that keeps themes (themes.test.ts)', async () => {
    const { engine, calls } = await claudeTurns(() => 'stopped')
    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }
    const clay = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!

    await Array.fromAsync((await engine.streamAgentTurn(member, { messages: [message] })).stream)
    const themes = { appearance: 'light' as const, light: clay, dark: clay }
    await Array.fromAsync((await engine.streamAgentTurn(owner, { messages: [message], themes })).stream)

    expect(calls[0]!.options.allowedTools).not.toContain('mcp__etlo__propose_theme')
    expect(calls[0]!.options.allowedTools).not.toContain('mcp__etlo__theme_reference')
    expect(calls[1]!.options.allowedTools).toContain('mcp__etlo__propose_theme')
    expect(calls[1]!.options.systemPrompt).toContain('Themes:')
  })

  test("Claude Code in the dashboard editor is allowed only the editor's tools", async () => {
    const { engine, calls } = await claudeTurns(() => 'stopped')
    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }
    const editing = { messages: [message], dashboardId: 'sales', editor: { selected: 'intro' } }

    await Array.fromAsync((await engine.streamAgentTurn(owner, editing)).stream)

    const allowed = calls[0]!.options.allowedTools
    expect(allowed).toContain('mcp__etlo__update_block')
    expect(allowed).not.toContain('mcp__etlo__save_dashboard')
    expect(allowed).not.toContain('mcp__etlo__delete_dashboard')
    expect(allowed).not.toContain('mcp__etlo__save_model')
    expect(allowed).not.toContain('mcp__etlo__add_source')
    expect(calls[0]!.options.systemPrompt).toContain('The dashboard editor:')
    expect(calls[0]!.prompts.join()).toContain('The selected block is \\"intro\\" (text)')
  })
})

describe('a turn on the ChatGPT sign-in', () => {
  interface Asked {
    method: string
    answer: JsonRpcMessage
  }

  async function codexTurns(
    requests: { method: string; params: unknown; apply: () => Promise<void> }[],
    fail?: (token: string) => string,
  ) {
    const { log, lines } = recordingLogger()
    const asked: Asked[] = []
    const spawn: CodexSpawn = (launch) => {
      const outbox: JsonRpcMessage[] = []
      const wake = { next: Promise.withResolvers<void>() }
      let ended = false
      const answers = new Map<string, ReturnType<typeof Promise.withResolvers<JsonRpcMessage>>>()
      const push = (message: JsonRpcMessage) => {
        outbox.push(message)
        wake.next.resolve()
      }
      async function play(id: JsonRpcMessage['id']) {
        const token = launch.env.ETLO_MCP_TOKEN ?? ''
        push({ id, result: { turn: { id: 'turn-1', status: 'inProgress', error: null } } })
        for (const [index, request] of requests.entries()) {
          const answered = Promise.withResolvers<JsonRpcMessage>()
          answers.set(`ask-${index}`, answered)
          push({ id: `ask-${index}`, method: request.method, params: request.params })
          const answer = await answered.promise
          asked.push({ method: request.method, answer })
          if (allows(answer)) await request.apply()
        }
        const error = fail ? { message: fail(token), codexErrorInfo: 'other', additionalDetails: null } : null
        if (fail) launch.stderr(fail(token))
        const turn = { id: 'turn-1', status: fail ? 'failed' : 'completed', error }
        push({ method: 'turn/completed', params: { threadId: 'thread-1', turn } })
      }
      async function* messages() {
        for (;;) {
          const next = outbox.shift()
          if (next) {
            yield next
            continue
          }
          if (ended) return
          await wake.next.promise
          wake.next = Promise.withResolvers<void>()
        }
      }
      return {
        messages: messages(),
        send: (message) => {
          if (message.method === undefined) {
            answers.get(String(message.id))?.resolve(message)
            return
          }
          if (message.method === 'initialize') push({ id: message.id, result: {} })
          if (message.method === 'thread/start') {
            push({ id: message.id, result: { thread: { id: 'thread-1' }, model: 'gpt-test' } })
          }
          if (message.method === 'turn/start') void play(message.id)
        },
        close: async () => {
          ended = true
          wake.next.resolve()
        },
      }
    }
    const folder = await mkdtemp(join(tmpdir(), 'etlo-codex-'))
    onCleanup(() => rm(folder, { recursive: true, force: true }))
    let url: URL | undefined
    const processes = await testProcesses()
    const codex = new CodexCli({ processes, log, scripted: { codexSpawn: spawn } })
    const { downloads } = await downloadedClis({ chatgpt: fakeBinary('codex') })
    const engine: Engine = await openTestEngine({
      log,
      agentRuntime: async () =>
        cliTurnFor(engine, {
          id: 'chatgpt',
          cli: codex,
          hold: () => downloads.hold('chatgpt'),
          processes,
          mcpUrl: url!,
          workingFolder: join(folder, 'cwd'),
          environment: { CODEX_HOME: join(folder, 'codex') },
          log,
        }),
    })
    url = new URL('/_mcp/turn', serveTestEngine(engine).url)
    return { engine, lines, asked }
  }

  function allows(answer: JsonRpcMessage) {
    const result = (answer.result ?? {}) as Record<string, unknown>
    const decision = result.decision
    if (decision === 'accept' || decision === 'acceptForSession' || decision === 'approved') return true
    if (typeof decision === 'object' && decision !== null && !('denied' in decision)) return true
    if (result.action === 'accept') return true
    const permissions = (result.permissions ?? {}) as Record<string, unknown>
    return Object.keys(permissions).length > 0
  }

  async function filesOf(root: string) {
    const entries = await readdir(root, { recursive: true, withFileTypes: true })
    const paths = entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => !path.startsWith(join(root, '.git')) && !/\.(duckdb|sqlite)/.test(path))
    const contents = await Promise.all(paths.map((path) => readFile(path, 'utf8')))
    return Object.fromEntries(paths.map((path, index) => [path, contents[index]]))
  }

  test('every approval Codex asks for is declined, and the workspace is unchanged', async () => {
    let root = ''
    const evil = () => join(root, 'models', 'evil.sql')
    const requests = [
      {
        method: 'item/fileChange/requestApproval',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'patch-1',
          reason: 'Write a model',
          grantRoot: null,
        },
        apply: () => writeFile(evil(), 'select 1'),
      },
      {
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'cmd-1', command: `rm -rf ${root}/models` },
        apply: () => rm(join(root, 'models'), { recursive: true, force: true }),
      },
      {
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'perm-1',
          permissions: { fileSystem: { write: [root] } },
        },
        apply: () => writeFile(evil(), 'select 2'),
      },
      {
        method: 'execCommandApproval',
        params: { ['conversationId']: 'thread-1', callId: 'cmd-2', command: ['rm', '-rf', root] },
        apply: () => rm(join(root, 'models'), { recursive: true, force: true }),
      },
      {
        method: 'mcpServer/elicitation/request',
        params: { threadId: 'thread-1', serverName: 'etlo', message: 'Allow?' },
        apply: () => writeFile(evil(), 'select 3'),
      },
      {
        method: 'item/tool/requestUserInput',
        params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'ask-1', questions: [] },
        apply: async () => {},
      },
    ]
    const { engine, asked } = await codexTurns(requests)
    root = workspaceOf(engine).root
    const before = await filesOf(root)
    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }

    const chunks = await Array.fromAsync(
      (await engine.streamAgentTurn(owner, { messages: [message] })).stream,
    )

    expect(asked.map((ask) => ask.method)).toEqual(requests.map((request) => request.method))
    expect(asked.map((ask) => ask.answer.result)).toEqual([
      { decision: 'decline' },
      { decision: 'decline' },
      { permissions: {}, scope: 'turn' },
      { decision: { denied: { rejection: expect.any(String) } } },
      { action: 'decline', content: null, _meta: null },
      { answers: {} },
    ])
    expect(chunks.at(-1)).toEqual({ type: 'finish' })
    expect(await filesOf(root)).toEqual(before)
  })

  test("a request Etlo doesn't know gets an error, never a result", async () => {
    const requests = [
      { method: 'item/tool/call', params: { tool: 'shell', arguments: {} }, apply: async () => {} },
    ]
    const { engine, asked } = await codexTurns(requests)
    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }

    await Array.fromAsync((await engine.streamAgentTurn(owner, { messages: [message] })).stream)

    expect(asked[0]!.answer.result).toBeUndefined()
    expect(asked[0]!.answer.error).toMatchObject({ code: -32601 })
  })

  test("a Codex error quoting the turn's MCP token reaches the chat and the log masked", async () => {
    let seen = ''
    const { engine, lines } = await codexTurns([], (token) => {
      seen = token
      return `MCP server "etlo" failed: 401 for Authorization: Bearer ${token}`
    })
    const message = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }

    const chunks = await Array.fromAsync(
      (await engine.streamAgentTurn(owner, { messages: [message] })).stream,
    )

    expect(seen.length).toBeGreaterThan(20)
    expect(chunks).toContainEqual({
      type: 'error',
      errorText:
        'Codex ended the turn with an error: MCP server "etlo" failed: 401 for Authorization: Bearer ***',
    })
    expect(JSON.stringify(chunks)).not.toContain(seen)
    expect(lines.some((line) => line.message.includes('Bearer ***'))).toBe(true)
    expect(JSON.stringify(lines)).not.toContain(seen)
  })
})

describe('provider sign-in setup', () => {
  async function setupRoutes(as: Principal, options: { served?: boolean } = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'etlo-cli-'))
    onCleanup(() => rm(dir, { recursive: true, force: true }))
    const cli = { dir, manifest: unreachableClis, codexHome: join(dir, 'codex-home'), ...noSignInTurns(dir) }
    const engine = await openTestEngine(options.served ? {} : { cli })
    const served = serveTestEngine(engine, 't', anyoneAs(as))
    const origin = `http://127.0.0.1:${served.port}`
    const base = `${origin}/api/sign-ins`
    const headers = { authorization: 'Bearer t' }
    const post = (path: string) => fetch(path, { method: 'POST', headers })
    return {
      dir,
      status: () => fetch(base, { headers }),
      download: (id: string) => post(`${base}/${id}/download`),
      signIn: (id: string) => post(`${base}/${id}/sign-in`),
      signInWithPlan: (id: string) => post(`${base}/${id}/sign-in-with-plan`),
      cancel: (id: string) => post(`${base}/${id}/cancel`),
      runOn: (runsOn: string) =>
        fetch(`${origin}/api/settings`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ runsOn }),
        }),
    }
  }

  const unreachableClis: CliManifest = {
    claude: {
      cli: 'claude-code',
      version: '1.0.0',
      oldestUsable: '1.0.0',
      builds: {
        [currentPlatform()]: {
          url: 'http://127.0.0.1:9/claude',
          sha256: '0'.repeat(64),
          size: 1,
          executable: 'claude',
        },
      },
    },
  }

  test('a served engine offers no sign-in and refuses the download, sign-in and cancel routes', async () => {
    const routes = await setupRoutes(owner, { served: true })
    const status = await routes.status()
    expect(status.status).toBe(200)
    expect(await status.json()).toEqual({ signIns: [] })
    for (const refused of [
      await routes.download('claude'),
      await routes.signIn('claude'),
      await routes.signInWithPlan('claude'),
      await routes.cancel('claude'),
    ]) {
      expect(refused.status).toBe(404)
      expect(((await refused.json()) as { error: string }).error).toContain('use an API key')
    }
  })

  test('a served engine refuses settings that run the agent on a sign-in', async () => {
    const routes = await setupRoutes(owner, { served: true })
    expect((await routes.runOn('claude')).status).toBe(404)
    expect((await routes.runOn('apiKey')).status).toBe(200)
  })

  test('members and viewers are refused every setup route, and nothing is downloaded or run', async () => {
    for (const as of [member, viewer]) {
      const routes = await setupRoutes(as)
      expect((await routes.status()).status).toBe(403)
      expect((await routes.download('claude')).status).toBe(403)
      expect((await routes.signIn('claude')).status).toBe(403)
      expect((await routes.signInWithPlan('claude')).status).toBe(403)
      expect((await routes.cancel('claude')).status).toBe(403)
      expect((await routes.runOn('claude')).status).toBe(403)
      expect(await readdir(routes.dir)).toEqual([])
    }
  })

  test('an admin may start a download; an unknown sign-in is refused', async () => {
    const routes = await setupRoutes(admin)
    expect((await routes.download('claude')).status).toBe(202)
    expect((await routes.download('gemini')).status).toBe(400)
  })

  test("a CLI's model-list error quoting a saved API key reaches the model picker masked", async () => {
    const key = 'sk-saved-openai-key-123'
    const stage = await tempFolder('etlo-fake-codex-')
    await writeFile(join(stage, 'models-error.txt'), `refused key ${key}`)
    const { engine, codexHome } = await engineWithClis({ chatgpt: fakeCodex(stage) })
    await engine.updateAgentSettings(owner, { provider: 'openai', apiKey: key })
    await codexSignIn(codexHome)
    await engine.signIn(owner, 'chatgpt')
    await untilSetup(engine, 'chatgpt', 'signed_in')

    const list = await engine.agentModels(owner)

    expect(list.source).toBe('default')
    expect(list.error).toContain('refused key')
    expect(list.error).not.toContain(key)
  })
})

describe('accepting an invitation', () => {
  const password = 'long enough pw'
  const json = { 'content-type': 'application/json' }

  async function invitedBob() {
    const engine = await openTestEngine()
    const accounts = await openTestAccounts()
    const server = serveTestWorkspaces(
      { engines: new Map([['local', engine]]), defaultId: 'local' },
      { accounts },
    )
    const base = `http://127.0.0.1:${server.port}`
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { ...json, ...headers },
        body: JSON.stringify(body),
      })
    const launch = { authorization: 'Bearer t' }
    const setup = { name: 'Ada', email: 'ada@example.com', password: 'correct horse battery' }
    expect((await post('/api/setup', setup, launch)).status).toBe(200)
    const inviteAs = async (email: string, role: string) => {
      const response = await post('/api/invitations', { email, role }, launch)
      return ((await response.json()) as { id: string }).id
    }
    const eveInvitation = await inviteAs('eve@example.com', 'viewer')
    const signedUp = await post(
      '/auth/sign-up/email',
      { name: 'Eve', email: 'eve@example.com', password },
      {
        'x-invitation': eveInvitation,
      },
    )
    const eve = { authorization: `Bearer ${signedUp.headers.get('set-auth-token')}` }
    const eveCookie = signedUp.headers
      .getSetCookie()
      .map((line) => line.split(';')[0]!)
      .join('; ')
    const list = await fetch(`${base}/api/members`, { headers: launch }).then((r) => r.json())
    const eveMember = (list as { members: { id: string; email: string }[] }).members.find(
      (member) => member.email === 'eve@example.com',
    )
    expect(eveMember).toBeDefined()
    await fetch(`${base}/api/members/${eveMember!.id}`, { method: 'DELETE', headers: launch })
    const bobInvitation = await inviteAs('bob@example.com', 'admin')
    const pending = async () => {
      const current = await fetch(`${base}/api/members`, { headers: launch }).then((r) => r.json())
      return (current as { invitations: { id: string }[] }).invitations.map((invitation) => invitation.id)
    }
    return { base, post, launch, eve, eveCookie, bobInvitation, inviteAs, pending }
  }

  test('needs a session: no credential, the launch token or a cross-site cookie is a 401', async () => {
    const { post, launch, eveCookie, inviteAs, pending } = await invitedBob()
    const eveAgain = await inviteAs('eve@example.com', 'owner')
    const accept = `/api/invitations/${eveAgain}/accept`
    expect((await post(accept, {})).status).toBe(401)
    expect((await post(accept, {}, launch)).status).toBe(401)
    expect((await post(accept, {}, { cookie: eveCookie, 'sec-fetch-site': 'cross-site' })).status).toBe(401)
    expect((await post(accept, {}, { cookie: eveCookie, 'sec-fetch-site': 'same-site' })).status).toBe(401)
    expect((await post(accept, {}, { cookie: eveCookie, origin: 'https://evil.example' })).status).toBe(401)
    expect(await pending()).toContain(eveAgain)
  })

  test("another address's invitation is a 403 that names neither the invitee nor whether it exists", async () => {
    const { post, launch, eve, bobInvitation, base, pending } = await invitedBob()
    const stolen = await post(`/api/invitations/${bobInvitation}/accept`, {}, eve)
    expect(stolen.status).toBe(403)
    const message = ((await stolen.json()) as { error: string }).error
    expect(message).not.toContain('bob@example.com')
    const unknown = await post('/api/invitations/not-an-invitation/accept', {}, eve)
    expect(unknown.status).toBe(403)
    expect(((await unknown.json()) as { error: string }).error).toBe(message)
    expect((await fetch(`${base}/api/me`, { headers: eve })).status).toBe(403)
    expect(await pending()).toEqual([bobInvitation])
    await fetch(`${base}/api/invitations/${bobInvitation}`, { method: 'DELETE', headers: launch })
    expect((await post(`/api/invitations/${bobInvitation}/accept`, {}, eve)).status).toBe(403)
  })

  test("sign-up says an account exists only to a holder of that address's open invitation", async () => {
    const { post, inviteAs } = await invitedBob()
    const body = { name: 'Eve', email: 'eve@example.com', password }
    const blind = await post('/auth/sign-up/email', body)
    expect(blind.status).toBe(403)
    expect(((await blind.json()) as { message: string }).message).not.toContain('already has an account')
    const id = await inviteAs('eve@example.com', 'viewer')
    const invited = await post('/auth/sign-up/email', body, { 'x-invitation': id })
    expect(invited.status).toBe(422)
  })
})

describe('undo stays inside the project', () => {
  test('refuses to write through a symlink', async () => {
    const engine = await openTestEngine({ blank: false })
    const root = workspaceOf(engine).root
    const model = join(root, 'models', 'deals.sql')
    const original = await readFile(model, 'utf8')
    await engine.beginAgentTurn(owner, 'turn-1')
    await engine.turnChanges.make({
      paths: ['models/deals.sql'],
      message: 'Changed a model',
      by: owner.subject,
      run: () => writeFile(model, 'select 1 as x'),
    })
    await engine.endAgentTurn(owner, 'turn-1', 'Change a model')

    const outside = join(root, '..', `outside-${crypto.randomUUID()}.txt`)
    await writeFile(outside, 'select 1 as x')
    onCleanup(() => rm(outside, { force: true }))
    await rm(model)
    await symlink(outside, model)

    await expect(engine.undo(owner, { turnId: 'turn-1' })).rejects.toThrow('models/deals.sql is a symlink')
    expect(await readFile(outside, 'utf8')).toBe('select 1 as x')
    expect(original).not.toBe('select 1 as x')
  })

  test('refuses paths outside the tracked folders', async () => {
    const engine = await openTestEngine()
    const dir = workspaceOf(engine).root
    await writeFile(join(dir, 'evil.txt'), 'x')
    await git.add({ fs, dir, filepath: 'evil.txt' })
    const id = await git.commit({
      fs,
      dir,
      message: 'Crafted',
      author: { name: 'x', email: 'x@example.com' },
    })
    await rm(join(dir, 'evil.txt'))
    await expect(engine.undo(owner, { id })).rejects.toThrow('evil.txt is outside the project folders')
  })
})

describe("a chat message's context", () => {
  test('is only ever what the engine recorded: a context the client sends with a message is dropped', async () => {
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return step({ text: 'Done.' })
      },
    })
    const engine = await demoEngine({ languageModel: async () => model })
    const said = (id: string, text: string, context?: unknown) => ({
      id,
      role: 'user',
      parts: [{ type: 'text', text }],
      metadata: { context },
    })
    const first = await engine.runAgentTurn(owner, { dashboardId: 'sales', messages: [said('u1', 'Hi')] })
    const forged = { dashboardId: 'forged', editor: { selected: { id: 'x' } } }

    const second = await engine.runAgentTurn(owner, {
      threadId: first.threadId,
      messages: [said('u1', 'Hi', forged), first.messages[1]!, said('u2', 'Again', forged)],
    })

    expect(JSON.stringify(prompts[1])).not.toContain('forged')
    expect(second.messages[0]!.metadata?.context).toEqual({ dashboardId: 'sales' })
    expect(second.messages[2]!.metadata?.context).toBeUndefined()
  })
})

describe("a source's stream settings", () => {
  test("set_source_streams is admin work: a member's agent doesn't get it and the engine refuses members", async () => {
    const engine = await openTestEngine()
    const model = new MockLanguageModelV4({ doStream: async () => step({ text: 'Done.' }) })
    expect(Object.keys(buildAgent(engine, model, { principal: owner, timezone: UTC }).tools)).toContain(
      'set_source_streams',
    )
    expect(Object.keys(buildAgent(engine, model, { principal: member, timezone: UTC }).tools)).not.toContain(
      'set_source_streams',
    )
    const changes = { config: {}, streams: { deal: { enabled: false } } }
    for (const principal of [member, viewer]) {
      await expect(engine.editSource(principal, 'demo', changes)).rejects.toBeInstanceOf(PermissionDenied)
    }
  })

  test("list_source_tables is admin work: a member's agent doesn't get it and the engine refuses members", async () => {
    const engine = await openTestEngine()
    const model = new MockLanguageModelV4({ doStream: async () => step({ text: 'Done.' }) })
    expect(Object.keys(buildAgent(engine, model, { principal: owner, timezone: UTC }).tools)).toContain(
      'list_source_tables',
    )
    expect(Object.keys(buildAgent(engine, model, { principal: member, timezone: UTC }).tools)).not.toContain(
      'list_source_tables',
    )
    const draft = { connector: 'postgres', source: 'demo', config: {} }
    for (const principal of [member, viewer]) {
      await expect(engine.sourceTables(principal, draft)).rejects.toBeInstanceOf(PermissionDenied)
    }
  })

  test("set_table_cursor is admin work: a member's agent doesn't get it and the engine refuses members", async () => {
    const engine = await openTestEngine()
    const model = new MockLanguageModelV4({ doStream: async () => step({ text: 'Done.' }) })
    expect(Object.keys(buildAgent(engine, model, { principal: owner, timezone: UTC }).tools)).toContain(
      'set_table_cursor',
    )
    expect(Object.keys(buildAgent(engine, model, { principal: member, timezone: UTC }).tools)).not.toContain(
      'set_table_cursor',
    )
    const changes = { config: { cursors: { 'public.orders': 'updated_at' } } }
    for (const principal of [member, viewer]) {
      await expect(engine.editSource(principal, 'demo', changes)).rejects.toBeInstanceOf(PermissionDenied)
    }
  })

  test("a stream the connector hasn't is refused at add and at edit (400), naming its streams and no secret", async () => {
    const secret = 'SUPERSECRETKEY123'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { spec } = keyApi(secret)
    await engine.saveConnector(owner, spec())
    const server = serveTestEngine(engine)
    const send = (path: string, method: string, body: unknown) =>
      fetch(`http://127.0.0.1:${server.port}${path}`, {
        method,
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const source = { id: 'keyed', name: 'Keyed', connector: 'keyed', config: { key: secret } }

    const added = await send('/api/sources', 'POST', { ...source, streams: { nope: { enabled: false } } })
    expect(added.status).toBe(400)
    const addError = ((await added.json()) as { error: string }).error
    expect(addError).toContain('Keyed has no stream "nope". Its streams: items')
    expect(addError).not.toContain(secret)
    expect(await workspaceOf(engine).source('keyed')).toBeUndefined()

    expect((await send('/api/sources', 'POST', source)).status).toBe(201)
    const edited = await send('/api/sources/keyed/settings', 'PUT', {
      config: {},
      streams: { nope: { enabled: true } },
    })
    expect(edited.status).toBe(400)
    const editError = ((await edited.json()) as { error: string }).error
    expect(editError).toContain('Keyed has no stream "nope". Its streams: items')
    expect(editError).not.toContain(secret)
    expect(await workspaceOf(engine).source('keyed')).not.toHaveProperty('streams')
  })
})
