import { afterEach, expect, test } from 'bun:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { errorMessage } from '@etlo/connector-sdk'
import { createUIMessageStream, type UIMessageChunk } from 'ai'
import type { Engine, EngineOptions } from '../engine.ts'
import {
  admin,
  cleanup,
  demoEngine,
  member,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { type AgentUIMessage, toolsFor } from './agent.ts'
import type { AgentRuntime, RuntimeTurn } from './agent-turn.ts'

afterEach(cleanup)

const user = (text: string) => ({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] })

async function connect(url: URL, token: string) {
  const client = new Client({ name: 'scripted-cli', version: '1.0.0' })
  const headers = { authorization: `Bearer ${token}` }
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
  return client
}

type Play = (client: Client, turn: RuntimeTurn) => Promise<void>

function cliRuntime(url: () => URL, play: Play): AgentRuntime {
  return {
    answer: async (turn) =>
      createUIMessageStream<AgentUIMessage>({
        originalMessages: turn.messages,
        execute: async ({ writer }) => {
          writer.write({ type: 'start', messageMetadata: turn.metadata })
          const grant = turn.grantTools((chunk) => writer.write(chunk))
          const client = await connect(url(), grant.token)
          try {
            await play(client, turn)
          } finally {
            await client.close()
          }
          await grant.settled()
          writer.write({ type: 'text-start', id: 't' })
          writer.write({ type: 'text-delta', id: 't', delta: 'Done.' })
          writer.write({ type: 'text-end', id: 't' })
          writer.write({ type: 'finish' })
        },
        onEnd: ({ messages }) => turn.end(messages),
      }),
  }
}

function closedChatRuntime(url: () => URL, play: Play): AgentRuntime {
  return {
    answer: async (turn) => {
      let chat!: ReadableStreamDefaultController<UIMessageChunk>
      const stream = new ReadableStream<UIMessageChunk>({ start: (controller) => (chat = controller) })
      chat.close()
      const grant = turn.grantTools((chunk) => chat.enqueue(chunk))
      const client = await connect(url(), grant.token)
      try {
        await play(client, turn)
      } finally {
        await client.close()
      }
      await grant.settled()
      await turn.end(turn.messages)
      return stream
    },
  }
}

async function servedEngine(play: Play, options: Partial<EngineOptions> = {}, runtime = cliRuntime) {
  let url: URL | undefined
  const engine: Engine = await demoEngine({
    ...options,
    agentRuntime: async () => runtime(() => url!, play),
  })
  const server = serveTestEngine(engine)
  url = new URL('/_mcp/turn', server.url)
  return { engine, url }
}

async function runTurn(engine: Engine, text: string) {
  const turn = await engine.streamAgentTurn(owner, { messages: [user(text)] })
  const chunks: UIMessageChunk[] = await Array.fromAsync(turn.stream)
  const ending = await turn.ended
  return { turnId: turn.turnId, chunks, ending }
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>) {
  const [content] = result.content as { type: string; text: string }[]
  return content?.text
}

test("a CLI's MCP client lists the principal's tools and calls them; a saved model lands in the turn's entry", async () => {
  const seen: { tools: string[]; result?: Awaited<ReturnType<Client['callTool']>> } = { tools: [] }
  const sql = 'select * from models.deals where is_won'
  const { engine } = await servedEngine(async (client) => {
    const listed = await client.listTools()
    seen.tools = listed.tools.map((tool) => tool.name)
    seen.result = await client.callTool({ name: 'save_model', arguments: { name: 'won_deals', sql } })
  })

  const { turnId, chunks, ending } = await runTurn(engine, 'Save won deals as a model')

  expect(seen.tools).toContain('save_model')
  expect(seen.tools).toContain('test_connector')
  expect(seen.result?.isError).toBeFalsy()
  expect(JSON.parse(textOf(seen.result!)!)).toMatchObject({ table: 'models.won_deals' })
  expect(chunks).toContainEqual(
    expect.objectContaining({
      type: 'tool-input-available',
      toolName: 'save_model',
      input: { name: 'won_deals', sql },
    }),
  )
  const answer = ending.messages.at(-1)!
  expect(answer.parts).toContainEqual(
    expect.objectContaining({
      type: 'tool-save_model',
      state: 'output-available',
      input: { name: 'won_deals', sql },
    }),
  )
  const [latest] = await engine.historyEntries(owner)
  expect(latest).toMatchObject({ turnId, title: 'Agent: Save won deals as a model' })
  expect(await workspaceOf(engine).models()).toContainEqual(expect.objectContaining({ name: 'won_deals' }))
})

test("a call made after the chat's stream closed still answers the CLI, and its change joins the turn's entry", async () => {
  let result: Awaited<ReturnType<Client['callTool']>> | undefined
  const sql = 'select * from models.deals where is_won'
  const { engine } = await servedEngine(
    async (client) => {
      result = await client.callTool({ name: 'save_model', arguments: { name: 'won_deals', sql } })
    },
    {},
    closedChatRuntime,
  )

  const { turnId, chunks } = await runTurn(engine, 'Save won deals as a model')

  expect(chunks).toEqual([])
  expect(result?.isError).toBeFalsy()
  expect(JSON.parse(textOf(result!)!)).toMatchObject({ table: 'models.won_deals' })
  const [latest] = await engine.historyEntries(owner)
  expect(latest).toMatchObject({ turnId, title: 'Agent: Save won deals as a model' })
})

test('every tool the agent is offered, in each role and in the editor, has a fixed description to list', async () => {
  const engine = await openTestEngine()
  const draft = { dashboardId: 'sales', turnId: crypto.randomUUID() }
  const computed = [owner, admin, member, viewer].flatMap((principal) =>
    [{ keepsThemes: true }, { draft, keepsThemes: true }].flatMap((scope) =>
      Object.entries(toolsFor(engine, principal, scope))
        .filter(([, tool]) => typeof tool.description !== 'string')
        .map(([name]) => `${principal.role}${scope.draft ? ' in the editor' : ''}: ${name}`),
    ),
  )
  expect(computed).toEqual([])
})

test('a failed call is a tool error carrying the message the AI SDK gives the model', async () => {
  const results: Awaited<ReturnType<Client['callTool']>>[] = []
  const { engine } = await servedEngine(async (client) => {
    results.push(await client.callTool({ name: 'save_model', arguments: { name: 'no_sql' } }))
    results.push(await client.callTool({ name: 'delete_model', arguments: { name: 'missing' } }))
    results.push(await client.callTool({ name: 'no_such_tool', arguments: {} }))
  })
  const refusal = await engine.deleteModel(owner, 'missing').then(
    () => 'deleted',
    (error: unknown) => errorMessage(error),
  )
  expect(refusal).not.toBe('deleted')

  const { chunks } = await runTurn(engine, 'Break things')

  const [invalid, failed, unknown] = results
  expect(invalid).toMatchObject({ isError: true })
  expect(textOf(invalid!)).toStartWith('Invalid input for tool save_model: ')
  expect(textOf(invalid!)).toContain('sql')
  expect(failed).toMatchObject({ isError: true })
  expect(textOf(failed!)).toBe(refusal)
  expect(unknown).toMatchObject({ isError: true })
  expect(textOf(unknown!)).toStartWith("Model tried to call unavailable tool 'no_such_tool'.")
  expect(chunks).toContainEqual(expect.objectContaining({ type: 'tool-input-error', toolName: 'save_model' }))
  expect(chunks).toContainEqual(expect.objectContaining({ type: 'tool-output-error', errorText: refusal }))
})

test("a connector test's progress streams into the turn's answer and the CLI gets its last value", async () => {
  const api = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json([{ id: 'falcon' }]) })
  onCleanup(() => api.stop(true))
  let result: Awaited<ReturnType<Client['callTool']>> | undefined
  const { engine } = await servedEngine(
    async (client) => {
      result = await client.callTool({ name: 'test_connector', arguments: { id: 'spacex' } })
    },
    { allowPrivateNetwork: true },
  )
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

  const { chunks } = await runTurn(engine, 'Test the SpaceX connector')

  expect(chunks).toContainEqual(
    expect.objectContaining({
      type: 'tool-output-available',
      preliminary: true,
      output: { status: 'running', progress: ['Reading launches'] },
    }),
  )
  expect(result?.isError).toBeFalsy()
  expect(JSON.parse(textOf(result!)!)).toMatchObject({ status: 'tested', ok: true })
})
