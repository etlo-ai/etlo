import { randomUUID } from 'node:crypto'
import { errorMessage, redact } from '@etlo/connector-sdk'
import type { CallToolResult, RequestId } from '@modelcontextprotocol/server'
import { z } from 'zod'
import manifest from '../../package.json' with { type: 'json' }
import type { Accounts } from '../auth/accounts.ts'
import { assertPermission, can, lowerRole, PermissionDenied, type Principal } from '../auth/principal.ts'
import type { AccessTokenCreatorKind, AccessTokens, AccessTokenSummary } from '../db/meta/index.ts'
import type { Engine } from '../engine.ts'
import type { Clock } from '../shared/clock.ts'
import type { Logger } from '../shared/log.ts'
import { mcpServerInstructions } from './instructions.ts'
import { QUERIES_PER_ACCESS_TOKEN, QuerySlots } from './query-slots.ts'
import { guardRequest, type McpServerRequest, refusal, UNAUTHORIZED_HEADERS } from './request-guard.ts'
import { type McpCaller, MCP_SERVER_TOOLS, mcpServerToolListing } from './tools.ts'

export interface McpServerOptions {
  engine: Engine
  accessTokens: AccessTokens
  clock: Clock
  log: Logger
}

type McpSdk = typeof import('@modelcontextprotocol/server')

type McpHandler = ReturnType<McpSdk['createMcpHandler']>

interface AuthenticatedCall {
  caller: McpCaller
  instructions: string
}

export class AccessTokenNotFound extends Error {
  constructor() {
    super('No live access token has that id; reload the list of access tokens.')
  }
}

const NO_TOKEN = 'Unauthorized: send a workspace access token as Authorization: Bearer <token>.'

const DEAD_TOKEN =
  'Unauthorized: this access token is unknown, revoked, or its creator is no longer a member; create a new one in Etlo.'

const textResult = (text: string, isError = false): CallToolResult => ({
  content: [{ type: 'text', text: redact(text, {}) }],
  ...(isError ? { isError: true } : {}),
})

function bearerOf(request: Request) {
  const match = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')
  return match?.[1]
}

function withNoStore(response: Response) {
  const headers = new Headers(response.headers)
  headers.set('cache-control', 'no-store')
  return new Response(response.body, { status: response.status, headers })
}

const runningCallKey = (caller: McpCaller, requestId: RequestId) =>
  `${caller.accessToken.id} ${String(requestId)}`

export class McpServer {
  private readonly tools = new Map(MCP_SERVER_TOOLS.map((tool) => [tool.name, tool]))
  private readonly listed = mcpServerToolListing()
  private readonly calls = new Map<string, AuthenticatedCall>()
  private readonly querySlots = new QuerySlots(QUERIES_PER_ACCESS_TOKEN)
  private readonly runningCalls = new Map<string, AbortController[]>()
  private handler: Promise<McpHandler> | undefined

  constructor(private readonly options: McpServerOptions) {}

  createAccessToken(principal: Principal, name: string, kind: AccessTokenCreatorKind) {
    assertPermission(principal, 'read')
    const creator = { kind, ...principal.subject }
    return this.options.accessTokens.create({ name, role: 'viewer', creator, at: this.options.clock() })
  }

  accessTokenList(principal: Principal) {
    assertPermission(principal, 'read')
    const scope = can(principal.role, 'manage')
      ? { kind: 'all' as const }
      : { kind: 'createdBy' as const, creatorId: principal.subject.id }
    return { accessTokens: this.options.accessTokens.list(scope) }
  }

  revokeAccessToken(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    const token = this.options.accessTokens.find(id)
    if (!token) throw new AccessTokenNotFound()
    if (token.creator.id !== principal.subject.id) assertPermission(principal, 'manage')
    this.options.accessTokens.revoke(id, this.options.clock())
    return { revoked: id }
  }

  async handle(request: Request, context: McpServerRequest) {
    const refused = guardRequest(request, context)
    if (refused) return refused
    const raw = bearerOf(request)
    if (raw === undefined) return refusal(NO_TOKEN, 401, UNAUTHORIZED_HEADERS)
    const caller = await this.callerOf(raw, context.accounts)
    if (!caller) return refusal(DEAD_TOKEN, 401, UNAUTHORIZED_HEADERS)
    context.onAuthenticated()
    this.options.accessTokens.markUsed(caller.accessToken.id, this.options.clock())
    const { timezone } = await this.options.engine.projectTimezone(caller.principal)
    const key = randomUUID()
    this.calls.set(key, { caller, instructions: mcpServerInstructions(timezone) })
    try {
      const handler = await this.startedHandler()
      const authInfo = { token: key, clientId: caller.accessToken.id, scopes: [caller.principal.role] }
      return withNoStore(await handler.fetch(request, { authInfo }))
    } finally {
      this.calls.delete(key)
    }
  }

  private async callerOf(raw: string, accounts: Accounts | undefined): Promise<McpCaller | undefined> {
    const accessToken = this.options.accessTokens.verify(raw)
    if (!accessToken) return undefined
    const principal = await this.principalOf(accessToken, accounts)
    return principal ? { principal, accessToken } : undefined
  }

  private async principalOf(token: AccessTokenSummary, accounts: Accounts | undefined) {
    const subject = { id: token.creator.id, name: token.creator.name }
    if (token.creator.kind === 'local') return { subject, role: token.role } satisfies Principal
    const member = accounts ? await accounts.memberPrincipal(token.creator.id) : null
    if (!member) return undefined
    return { subject: member.subject, role: lowerRole(token.role, member.role) } satisfies Principal
  }

  private startedHandler() {
    this.handler ??= import('@modelcontextprotocol/server').then(
      (sdk) => sdk.createMcpHandler(({ authInfo }) => this.serverFor(sdk, authInfo?.token)),
      (error: unknown) => {
        this.handler = undefined
        throw error
      },
    )
    return this.handler
  }

  private serverFor(sdk: McpSdk, key: string | undefined) {
    const call = key === undefined ? undefined : this.calls.get(key)
    const server = new sdk.Server(
      { name: 'etlo', version: manifest.version },
      { capabilities: { tools: {} }, instructions: call?.instructions },
    )
    server.setRequestHandler('tools/list', async () => ({ tools: call ? this.listed : [] }))
    server.setRequestHandler('tools/call', async (request, ctx) => {
      const { name, arguments: input } = request.params
      const result = call
        ? await this.cancellable(call.caller, ctx.mcpReq, (signal) =>
            this.answer(call.caller, name, input ?? {}, signal),
          )
        : textResult(DEAD_TOKEN, true)
      return server.projectCallToolResult(result, undefined)
    })
    server.setNotificationHandler('notifications/cancelled', ({ params }) => {
      if (call && params.requestId !== undefined) {
        const [only, ...others] = this.runningCalls.get(runningCallKey(call.caller, params.requestId)) ?? []
        if (others.length === 0) only?.abort()
      }
    })
    return server
  }

  // MCP: a 2025-era client cancels with notifications/cancelled in a POST of its own, which a stateless server
  // answers with a fresh instance, so the call it names is found here by the access token and the request id.
  // Nothing tells two sessions of one token apart, so a request id both have running is not cancelled at all.
  private async cancellable<T>(
    caller: McpCaller,
    request: { id: RequestId; signal: AbortSignal },
    run: (signal: AbortSignal) => Promise<T>,
  ) {
    const key = runningCallKey(caller, request.id)
    const abort = new AbortController()
    const stop = () => abort.abort()
    request.signal.addEventListener('abort', stop)
    this.runningCalls.set(key, [...(this.runningCalls.get(key) ?? []), abort])
    try {
      return await run(abort.signal)
    } finally {
      request.signal.removeEventListener('abort', stop)
      const left = this.runningCalls.get(key)?.filter((running) => running !== abort) ?? []
      if (left.length > 0) this.runningCalls.set(key, left)
      else this.runningCalls.delete(key)
    }
  }

  private async answer(caller: McpCaller, name: string, input: unknown, signal: AbortSignal) {
    const tool = this.tools.get(name)
    if (!tool) {
      const names = [...this.tools.keys()].join(', ')
      return textResult(`This MCP server has no tool named ${name}; its read-only tools are ${names}.`, true)
    }
    const parsed = tool.inputSchema.safeParse(input)
    if (!parsed.success) {
      return textResult(`${name} got input it can't use: ${z.prettifyError(parsed.error)}`, true)
    }
    const { engine, clock, log } = this.options
    const querySlot = <T>(work: () => Promise<T>) => this.querySlots.run(caller.accessToken.id, work)
    try {
      const output = await tool.execute(parsed.data, { engine, caller, signal, now: clock(), querySlot })
      return textResult(typeof output === 'string' ? output : JSON.stringify(output ?? null))
    } catch (error: unknown) {
      const message = redact(errorMessage(error), {})
      if (!(error instanceof PermissionDenied)) log.warn(`MCP server tool ${name} failed: ${message}`)
      return textResult(message, true)
    }
  }
}
