import { createHash, randomBytes } from 'node:crypto'
import type { CallToolResult, Tool as McpTool } from '@modelcontextprotocol/server'
import { errorMessage } from '@etlo/connector-sdk'
import type { InferUIMessageChunk, Tool, ToolSet } from 'ai'
import type { Principal } from '../auth/principal.ts'
import type { AgentUIMessage, toolsFor } from './agent.ts'
import type { DraftScope } from './editor-tools.ts'

export interface ToolTurn {
  principal: Principal
  turnId: string
  threadId?: string
  draft?: DraftScope
  keepsThemes: boolean
  signal?: AbortSignal
}

export type ToolChunkSink = (chunk: InferUIMessageChunk<AgentUIMessage>) => void

export interface ToolGrant {
  token: string
  settled(): Promise<void>
  revoke(): void
}

export interface McpRouteOptions {
  tools: (turn: ToolTurn) => ReturnType<typeof toolsFor> | Promise<ReturnType<typeof toolsFor>>
}

interface LiveGrant {
  hash: string
  turn: ToolTurn
  onChunk: ToolChunkSink
  running: Set<Promise<unknown>>
  revoked: boolean
  tools: ToolSet | undefined
  listed: Promise<McpTool[]> | undefined
}

interface McpCall {
  tools: ToolSet
  name: string
  input: unknown
  signal: AbortSignal
}

type McpSdk = typeof import('@modelcontextprotocol/server')

type McpHandler = ReturnType<McpSdk['createMcpHandler']>

const UNAUTHORIZED =
  "Unauthorized: this MCP route takes the bearer token of a running agent turn, and the request carries none that is live. A turn's token stops working when the turn ends."

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')

const textResult = (text: string, isError = false): CallToolResult => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {}),
})

export class McpRoute {
  private readonly tools: McpRouteOptions['tools']
  private readonly live = new Map<string, LiveGrant>()
  private readonly byTurn = new Map<string, LiveGrant[]>()
  private handler: Promise<McpHandler> | undefined

  constructor(options: McpRouteOptions) {
    this.tools = options.tools
  }

  grant(turn: ToolTurn, onChunk: ToolChunkSink): ToolGrant {
    const token = randomBytes(32).toString('base64url')
    const live: LiveGrant = {
      hash: hashOf(token),
      turn,
      onChunk,
      running: new Set(),
      revoked: false,
      tools: undefined,
      listed: undefined,
    }
    this.live.set(live.hash, live)
    const minted = this.byTurn.get(turn.turnId) ?? []
    minted.push(live)
    this.byTurn.set(turn.turnId, minted)
    return {
      token,
      settled: () => settledCalls(live),
      revoke: () => this.revoke(live),
    }
  }

  async close(turnId: string) {
    const minted = this.byTurn.get(turnId) ?? []
    this.byTurn.delete(turnId)
    for (const live of minted) this.revoke(live)
    await Promise.all(minted.map(settledCalls))
  }

  async handle(request: Request, onAuthenticated: () => void) {
    const live = this.grantOf(request)
    if (!live) {
      const headers = { 'www-authenticate': 'Bearer' }
      return Response.json({ error: UNAUTHORIZED }, { status: 401, headers })
    }
    onAuthenticated()
    const authInfo = { token: live.hash, clientId: live.turn.turnId, scopes: [] }
    this.handler ??= this.startHandler()
    const handler = await this.handler
    return handler.fetch(request, { authInfo })
  }

  private async startHandler() {
    try {
      const sdk = await import('@modelcontextprotocol/server')
      return sdk.createMcpHandler(({ authInfo }) => this.serverFor(sdk, authInfo?.token))
    } catch (error) {
      this.handler = undefined
      throw error
    }
  }

  private grantOf(request: Request) {
    const header = request.headers.get('authorization') ?? ''
    const token = /^Bearer (\S+)$/.exec(header)?.[1]
    if (token === undefined) return undefined
    return this.live.get(hashOf(token))
  }

  private revoke(live: LiveGrant) {
    live.revoked = true
    this.live.delete(live.hash)
  }

  private async toolsForGrant(live: LiveGrant | undefined): Promise<ToolSet> {
    if (!live) return {}
    live.tools ??= await this.tools(live.turn)
    return live.tools
  }

  private serverFor(sdk: McpSdk, hash: string | undefined) {
    const live = hash === undefined ? undefined : this.live.get(hash)
    const server = new sdk.Server({ name: 'etlo', version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler('tools/list', async () => {
      const tools = await this.toolsForGrant(live)
      const listed = live ? (live.listed ??= listing(tools)) : listing(tools)
      return { tools: await listed }
    })
    server.setRequestHandler('tools/call', async (request, ctx) => {
      const tools = await this.toolsForGrant(live)
      const { name, arguments: input } = request.params
      const call = { tools, name, input: input ?? {}, signal: ctx.mcpReq.signal }
      const result = await this.answer(live, call)
      return server.projectCallToolResult(result, undefined)
    })
    return server
  }

  private async answer(live: LiveGrant | undefined, call: McpCall) {
    if (!live || live.revoked) return textResult(UNAUTHORIZED, true)
    const signals = [call.signal, live.turn.signal].filter((signal) => signal !== undefined)
    const running = runTool({ ...call, signal: AbortSignal.any(signals) }, sinkOf(live.onChunk))
    live.running.add(running)
    try {
      return await running
    } finally {
      live.running.delete(running)
    }
  }
}

async function settledCalls(live: LiveGrant) {
  await Promise.allSettled(live.running)
}

async function listing(tools: ToolSet) {
  const { asSchema } = await import('ai')
  const entries = Object.entries(tools).map(async ([name, tool]): Promise<McpTool> => {
    const inputSchema = await asSchema(tool.inputSchema).jsonSchema
    const description = typeof tool.description === 'string' ? tool.description : undefined
    // MCP: a tool's inputSchema is a JSON Schema of `type: 'object'`, as a zod object's is.
    return { name, description, inputSchema: inputSchema as McpTool['inputSchema'] }
  })
  return Promise.all(entries)
}

async function runTool(call: McpCall, emit: ToolChunkSink) {
  const { asSchema, InvalidToolInputError, NoSuchToolError } = await import('ai')
  const tool = Object.hasOwn(call.tools, call.name) ? call.tools[call.name] : undefined
  const run = tool?.execute
  if (!tool || !run) {
    const error = new NoSuchToolError({ toolName: call.name, availableTools: Object.keys(call.tools) })
    return textResult(error.message, true)
  }
  const toolCallId = crypto.randomUUID()
  const validation = await asSchema(tool.inputSchema).validate?.(call.input)
  if (validation?.success === false) {
    const toolInput = JSON.stringify(call.input)
    const error = new InvalidToolInputError({ toolName: call.name, toolInput, cause: validation.error })
    const errorText = error.message
    emit({ type: 'tool-input-error', toolCallId, toolName: call.name, input: call.input, errorText })
    return textResult(errorText, true)
  }
  const input = validation ? validation.value : call.input
  emit({ type: 'tool-input-available', toolCallId, toolName: call.name, input })
  return executeCall(run, input, { toolCallId, signal: call.signal, emit })
}

type ToolExecute = NonNullable<Tool['execute']>

interface Execution {
  toolCallId: string
  signal: AbortSignal
  emit: ToolChunkSink
}

async function executeCall(run: ToolExecute, input: unknown, { toolCallId, signal, emit }: Execution) {
  try {
    const result = run(input, { toolCallId, messages: [], abortSignal: signal, context: {} })
    const output = await finalOutput(result, (value) => {
      emit({ type: 'tool-output-available', toolCallId, output: value, preliminary: true })
    })
    emit({ type: 'tool-output-available', toolCallId, output })
    const text = typeof output === 'string' ? output : JSON.stringify(output ?? null)
    return textResult(text)
  } catch (error: unknown) {
    const message = errorMessage(error)
    emit({ type: 'tool-output-error', toolCallId, errorText: message })
    return textResult(message, true)
  }
}

async function finalOutput(result: unknown, progress: (value: unknown) => void) {
  if (!isAsyncIterable(result)) return await result
  let last: unknown
  for await (const value of result) {
    last = value
    progress(value)
  }
  return last
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value
}

function sinkOf(onChunk: ToolChunkSink): ToolChunkSink {
  return (chunk) => {
    try {
      onChunk(chunk)
    } catch {}
  }
}
