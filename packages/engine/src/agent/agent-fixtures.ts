import { createAnthropic } from '@ai-sdk/anthropic'
import { type LanguageModel, simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { Engine } from '../engine.ts'
import type { AgentTurnRequest } from './agent-turn.ts'
import { communityFixture, onCleanup, openTestEngine, owner } from '../testing/harness.ts'

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
}

export function step(part: { tool: string; input: unknown; id?: string } | { text: string }) {
  const chunks =
    'tool' in part
      ? [
          {
            type: 'tool-call' as const,
            toolCallId: part.id ?? crypto.randomUUID(),
            toolName: part.tool,
            input: JSON.stringify(part.input),
          },
        ]
      : [
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: part.text },
          { type: 'text-end' as const, id: 't' },
        ]
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        ...chunks,
        {
          type: 'finish' as const,
          finishReason: {
            unified: 'tool' in part ? ('tool-calls' as const) : ('stop' as const),
            raw: undefined,
          },
          usage,
        },
      ],
    }),
  }
}

export function user(text: string) {
  return { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] }
}

export async function converse(engine: Engine, request: AgentTurnRequest) {
  const turn = await engine.streamAgentTurn(owner, request)
  const chunks = await Array.fromAsync(turn.stream)
  const ending = await turn.ended
  return { turnId: turn.turnId, answer: JSON.stringify(chunks), ...ending }
}

export async function spacexEngine(api: URL, model: LanguageModel) {
  const engine = await openTestEngine({ allowPrivateNetwork: true, languageModel: async () => model })
  const stream = (name: string) => ({
    name,
    path: `/${name}`,
    primaryKey: ['id'],
    schema: { type: 'object', properties: { id: { type: 'string' } } },
  })
  const saved = await engine.saveConnector(owner, {
    id: 'spacex',
    name: 'SpaceX',
    hosts: ['127.0.0.1'],
    baseUrl: new URL('/v4', api).href,
    auth: { type: 'none' },
    streams: [stream('launches'), stream('rockets')],
  })
  if (!saved.result.saved) {
    throw new Error(`The spacex connector didn't save: ${JSON.stringify(saved.result)}`)
  }
  return engine
}

function trackerApi() {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (request.headers.get('authorization') !== 'Bearer k3y') return new Response('no', { status: 401 })
      return Response.json({ issues: [{ id: 'a1' }, { id: 'a2' }] })
    },
  })
  onCleanup(() => server.stop(true))
  return server
}

function communitySpec(api: ReturnType<typeof trackerApi>, fields: Record<string, string>) {
  return {
    id: 'tracker',
    name: 'Tracker',
    version: '1.0.0',
    description: 'Issues from Tracker.',
    category: 'developer_tools',
    setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'], fields: ['api_key'] }] },
    ...fields,
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${api.port}`,
    config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
    streams: [
      {
        name: 'issue',
        path: '/issues',
        records: 'issues',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ],
  }
}

export function publishedSpecs() {
  const api = trackerApi()
  const tracker = communitySpec(api, {})
  const invoicer = communitySpec(api, {
    id: 'invoicer',
    name: 'Invoicer',
    description: 'Invoices and payments from Invoicer.',
    category: 'billing',
  })
  return { tracker, invoicer }
}

export async function communityEngine(model: LanguageModel) {
  const { tracker, invoicer } = publishedSpecs()
  const community = await communityFixture([tracker, invoicer])
  return openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url },
    languageModel: async () => model,
  })
}

export function scriptedModel(script: ReturnType<typeof step>[]) {
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  return { model, prompts }
}

export function systemPrompt(prompt: unknown) {
  const messages = prompt as { role: string; content: unknown }[]
  const system = messages.find((message) => message.role === 'system')
  if (typeof system?.content !== 'string') throw new Error('No system prompt in the prompt')
  return system.content
}

export function userTexts(prompt: unknown) {
  const messages = prompt as { role: string; content: string | { type: string; text?: string }[] }[]
  return messages
    .filter((message) => message.role === 'user')
    .map(({ content }) =>
      typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('\n'),
    )
}

export function toolOutput(prompt: unknown, toolName: string) {
  const messages = prompt as {
    role: string
    content: { type: string; toolName?: string; output?: unknown }[]
  }[]
  const results = messages
    .filter((message) => message.role === 'tool')
    .flatMap((message) => message.content)
    .filter((part) => part.type === 'tool-result' && part.toolName === toolName)
  const latest = results.at(-1)
  if (!latest) throw new Error(`No ${toolName} result in the prompt`)
  return latest.output as { type: string; value: unknown }
}

export interface CommunitySpec extends Record<string, unknown> {
  id: string
  baseUrl: string
  config?: { key: string; label?: string; type: string; required?: boolean }[]
  streams: FakedStream[]
}

export function githubFixtureConnector(): CommunitySpec {
  const repoPartition = {
    type: 'parent',
    stream: 'repository',
    values: { repository: 'full_name', repository_id: 'id' },
  }
  const extraStreams: FakedStream[] = Array.from({ length: 18 }, (_, index) => {
    const n = String(index + 1).padStart(2, '0')
    return {
      name: `repo_metric_${n}`,
      path: `/repos/{{ partition.repository }}/metrics_${n}`,
      primaryKey: ['id'],
      partition: repoPartition,
      schemaDrift: 'drop',
      fullRefreshReason: 'No update cursor on this endpoint.',
      schema: {
        type: 'object',
        properties: {
          id: { type: ['null', 'integer'] },
          name: { type: ['null', 'string'] },
          updated_at: { type: ['null', 'string'], format: 'date-time' },
        },
      },
    } as FakedStream
  })
  return {
    id: 'github',
    name: 'GitHub',
    version: '1.0.1',
    description: 'Repositories, issues, pull requests and workflows from GitHub.',
    category: 'developer_tools',
    setup: {
      steps: [{ title: 'Create a token', path: ['Settings', 'Tokens'], fields: ['token'] }],
    },
    config: [{ key: 'token', label: 'Personal access token', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    account: { stream: 'viewer', id: '{{ record.id }}', label: '{{ record.login }}' },
    hosts: ['api.github.com'],
    baseUrl: 'https://api.github.com',
    streams: [
      {
        name: 'viewer',
        hidden: true,
        path: '/user',
        single: true,
        schema: {
          type: 'object',
          properties: {
            id: { type: ['null', 'integer'] },
            login: { type: ['null', 'string'] },
          },
        },
      },
      {
        name: 'repository',
        path: '/user/repos',
        primaryKey: ['id'],
        schemaDrift: 'drop',
        fullRefreshReason: 'Repositories are listed in full.',
        schema: {
          type: 'object',
          properties: {
            id: { type: ['null', 'integer'] },
            full_name: { type: ['null', 'string'] },
            name: { type: ['null', 'string'] },
          },
        },
      },
      {
        name: 'issue',
        path: '/repos/{{ partition.repository }}/issues',
        primaryKey: ['id'],
        partition: repoPartition,
        incremental: { cursorField: 'updated_at', param: 'since', format: 'iso', order: 'asc' },
        schemaDrift: 'drop',
        schema: {
          type: 'object',
          properties: {
            id: { type: ['null', 'integer'] },
            number: { type: ['null', 'integer'] },
            updated_at: { type: ['null', 'string'], format: 'date-time' },
          },
        },
      },
      {
        name: 'pull_request',
        path: '/repos/{{ partition.repository }}/pulls',
        primaryKey: ['id'],
        partition: repoPartition,
        incremental: { cursorField: 'updated_at', order: 'desc' },
        schemaDrift: 'drop',
        schema: {
          type: 'object',
          properties: {
            id: { type: ['null', 'integer'] },
            number: { type: ['null', 'integer'] },
            updated_at: { type: ['null', 'string'], format: 'date-time' },
          },
        },
      },
      {
        name: 'label',
        path: '/repos/{{ partition.repository }}/labels',
        primaryKey: ['id'],
        partition: repoPartition,
        schemaDrift: 'drop',
        fullRefreshReason: 'Labels have no update cursor.',
        schema: {
          type: 'object',
          properties: {
            id: { type: ['null', 'integer'] },
            name: { type: ['null', 'string'] },
          },
        },
      },
      {
        name: 'workflow_run',
        path: '/repos/{{ partition.repository }}/actions/runs',
        records: 'workflow_runs',
        primaryKey: ['id'],
        partition: repoPartition,
        incremental: { cursorField: 'created_at', order: 'desc' },
        schemaDrift: 'drop',
        schema: {
          type: 'object',
          properties: {
            id: { type: ['null', 'integer'] },
            name: { type: ['null', 'string'] },
            created_at: { type: ['null', 'string'], format: 'date-time' },
          },
        },
      },
      {
        name: 'workflow_job',
        path: '/repos/{{ partition.repository }}/actions/runs/{{ partition.run_id }}/jobs',
        records: 'jobs',
        primaryKey: ['id'],
        partition: { type: 'parent', stream: 'workflow_run', values: { run_id: 'id' }, changedOnly: true },
        incremental: { cursorField: 'completed_at', missingCursor: 'keep' },
        schemaDrift: 'drop',
        schema: {
          type: 'object',
          properties: {
            id: { type: ['null', 'integer'] },
            run_id: { type: ['null', 'integer'] },
            completed_at: { type: ['null', 'string'], format: 'date-time' },
          },
        },
      },
      ...extraStreams,
    ] as FakedStream[],
  }
}

export interface FakedStream {
  name: string
  path: string
  method?: string
  body?: { query?: unknown }
  records?: string
  single?: boolean
  params?: Record<string, string>
  partition?: Record<string, unknown>
  schema?: { properties?: Record<string, { type?: string | string[]; format?: string }> }
}

export function toolResults(prompt: unknown) {
  const messages = prompt as {
    role: string
    content: { toolName: string; output: { type: string; value: unknown } }[]
  }[]
  return messages.filter((message) => message.role === 'tool').flatMap((message) => message.content)
}

interface AnthropicUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export interface AnthropicReply {
  part: { tool: string; input: unknown } | { text: string }
  usage?: AnthropicUsage
}

export interface AnthropicRequestBody {
  system?: { type: string; text: string; cache_control?: unknown }[]
  tools?: { name: string; cache_control?: unknown }[]
  messages: { role: string; content: string | { type: string; cache_control?: unknown }[] }[]
}

function anthropicEvents(reply: AnthropicReply, index: number) {
  const event = (type: string, data: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
  const usage = reply.usage ?? { input_tokens: 10, output_tokens: 1 }
  const message = {
    id: `msg_${index}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage,
  }
  const block =
    'tool' in reply.part
      ? [
          { type: 'tool_use', id: `toolu_${index}`, name: reply.part.tool, input: {} },
          { type: 'input_json_delta', partial_json: JSON.stringify(reply.part.input) },
        ]
      : [
          { type: 'text', text: '' },
          { type: 'text_delta', text: reply.part.text },
        ]
  return [
    event('message_start', { message }),
    event('content_block_start', { index: 0, content_block: block[0] }),
    event('content_block_delta', { index: 0, delta: block[1] }),
    event('content_block_stop', { index: 0 }),
    event('message_delta', {
      delta: { stop_reason: 'tool' in reply.part ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: usage.output_tokens },
    }),
    event('message_stop', {}),
  ].join('')
}

export function anthropicWire(script: AnthropicReply[]) {
  const bodies: AnthropicRequestBody[] = []
  const answer = async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as AnthropicRequestBody)
    const reply = script[bodies.length - 1]
    if (!reply) throw new Error(`The script has no reply for request ${bodies.length}`)
    return new Response(anthropicEvents(reply, bodies.length), {
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  // Bun: `typeof fetch` includes `fetch.preconnect`, which the AI SDK's providers never call.
  const model = createAnthropic({ apiKey: 'not-a-key', fetch: answer as typeof fetch })('claude-opus-5-5')
  return { model, bodies }
}

export function cacheMarks(body: AnthropicRequestBody) {
  const marks: string[] = []
  body.tools?.forEach((tool, index) => tool.cache_control && marks.push(`tool ${index}`))
  body.system?.forEach((block, index) => block.cache_control && marks.push(`system ${index}`))
  body.messages.forEach((message, index) => {
    if (typeof message.content === 'string') return
    message.content.forEach((part, at) => part.cache_control && marks.push(`message ${index}.${at}`))
  })
  return marks
}
