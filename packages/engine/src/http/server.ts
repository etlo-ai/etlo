import { basename } from 'node:path'
import { z } from 'zod'
import { matchRoute } from './api.ts'
import { dashboardStreamId, describeIssues, handleDashboardStream } from './dashboard-stream-http.ts'
import { createEventsResponse, EventsBroadcastHub } from './events-http.ts'
import { jsonResponse } from './json-response.ts'
import type { MatchedRoute, RouteContext } from './route-table.ts'
import {
  type Authenticator,
  can,
  NotAMember,
  type Permission,
  PermissionDenied,
  type Principal,
  type SessionUse,
} from '../auth/principal.ts'
import { type Accounts, NoAccounts, SetupClosed, SetupRefused, SignInNeeded } from '../auth/accounts.ts'
import { InvitationRefused } from '../auth/members.ts'
import { clientAddress, type TrustedProxy } from '../auth/proxy.ts'
import { NoSignIns } from '../agent/sign-ins/manifest.ts'
import { ThreadNotFound } from '../agent/turns.ts'
import { filterValuesSchema } from '../dashboards/filters.ts'
import { type Engine, HeldByAgentTurn, StaleHead, UnconfirmedHosts } from '../engine.ts'
import { AccessTokenNotFound } from '../mcp/mcp-server.ts'
import { mcpServerHostnames } from '../mcp/request-guard.ts'
import type { StaticSite } from './static.ts'
import { hostSocketHandlers, upgradeHost } from '../browser/host-socket.ts'
import { HOST_PATH } from '../browser/protocol.ts'
import { SyncRefused } from '../sync/sync-service.ts'
import { UnconfirmedReaders } from '../shared/readers.ts'
import { validateId } from '../workspace/workspace.ts'
import { EXPLORE_VIEW_EXPECTED, exploreViewSchema } from '../dashboards/explore-view.ts'

const editorRequestSchema = z.object({
  selected: z.string().optional(),
  filterValues: filterValuesSchema.optional(),
})

function sentWithChat<T>(sent: unknown, schema: z.ZodType<T>, expected: string): T | undefined {
  if (sent === undefined) return undefined
  const parsed = schema.safeParse(sent)
  if (parsed.success) return parsed.data
  throw new Error(`The chat's ${expected}: ${z.prettifyError(parsed.error)}`)
}

function allowedOrigin(origin: string) {
  if (!URL.canParse(origin)) return false
  const url = new URL(origin)
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
    url.origin === origin
  )
}

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('origin')
  if (!origin || !allowedOrigin(origin)) return {}
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-headers': `authorization, content-type, if-match, ${API_CALL_HEADER}`,
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    // better-auth: its bearer plugin sends a sign-in's session token in set-auth-token.
    'access-control-expose-headers': 'set-auth-token',
    vary: 'origin',
  }
}

function withHeaders(response: Response, headers: Record<string, string>) {
  if (Object.keys(headers).length === 0) return response
  const merged = new Headers(response.headers)
  for (const [name, value] of Object.entries(headers)) merged.set(name, value)
  return new Response(response.body, { status: response.status, headers: merged })
}

class UnsupportedMediaType extends Error {
  constructor() {
    super('Send the request body as JSON with content-type: application/json')
    this.name = 'UnsupportedMediaType'
  }
}

type ErrorConstructor = abstract new (...args: never[]) => Error

const ERROR_STATUS_RULES: readonly [ErrorConstructor, number][] = [
  [PermissionDenied, 403],
  [NotAMember, 403],
  [InvitationRefused, 403],
  [SetupRefused, 401],
  [SignInNeeded, 401],
  [NoAccounts, 404],
  [NoSignIns, 404],
  [ThreadNotFound, 404],
  [AccessTokenNotFound, 404],
  [StaleHead, 409],
  [SetupClosed, 409],
  [UnconfirmedReaders, 409],
  [UnconfirmedHosts, 409],
  [SyncRefused, 409],
  [HeldByAgentTurn, 423],
  [UnsupportedMediaType, 415],
]

function statusOf(error: unknown, accounts: Accounts | undefined) {
  const matched = ERROR_STATUS_RULES.find(([ErrorType]) => error instanceof ErrorType)
  if (matched) return matched[1]
  return accounts?.errorStatus(error) ?? 400
}

function refuse(principal: Principal, permission: Permission) {
  if (!can(principal.role, permission)) throw new PermissionDenied(permission, principal.role)
}

export interface ServedWorkspaces {
  engines: ReadonlyMap<string, Engine>
  defaultId: string
}

interface ServeOptions {
  port: number
  host?: string
  authenticator: Authenticator
  launchToken?: Authenticator
  ui?: StaticSite
  dev?: boolean
  accounts?: Accounts
  trustedProxies?: TrustedProxy[]
  pingEveryMs?: number
  mcpServer?: boolean
}

export const API_CALL_HEADER = 'x-requested-with'

const NOT_STORED = { 'cache-control': 'no-store' }

function sameSite(request: Request, accounts: Accounts) {
  const site = request.headers.get('sec-fetch-site')
  if (site !== null) return site === 'same-origin' || site === 'none'
  const origin = request.headers.get('origin')
  if (origin !== null) return accounts.trusts(origin, request)
  return request.headers.has(API_CALL_HEADER)
}

function credentialOf(request: Request, accounts: Accounts | undefined) {
  if (!accounts || !request.headers.has('cookie') || sameSite(request, accounts)) return request
  const headers = new Headers(request.headers)
  headers.delete('cookie')
  return new Request(request.url, { method: request.method, headers })
}

async function principalIfAny(authenticator: Authenticator, request: Request, use: SessionUse) {
  try {
    return await authenticator.authenticate(request, use)
  } catch (error: unknown) {
    if (error instanceof NotAMember) return null
    throw error
  }
}

function workspaceName(id: string, root: string) {
  const name = basename(root)
  return id === 'local' && name === 'workspace' ? 'Workspace' : name
}

interface Target {
  id: string
  path: string
  prefix: string
}

function targetOf(pathname: string, defaultId: string) {
  if (!pathname.startsWith('/w/')) return { id: defaultId, path: pathname, prefix: '' } satisfies Target
  const [id, ...rest] = pathname.slice('/w/'.length).split('/')
  if (!id) return undefined
  try {
    validateId(id)
  } catch {
    return undefined
  }
  const path = rest.length === 0 ? '' : `/${rest.join('/')}`
  return { id, path, prefix: `/w/${id}` } satisfies Target
}

const TURN_MCP_PATH = '/_mcp/turn'
const MCP_SERVER_PATH = '/mcp'

const MCP_SERVER_ELSEWHERE =
  "This engine's MCP server does not answer here: turn it on in Etlo under Settings › Workspace › MCP server and connect to the address shown there."

type BunServer = Pick<Bun.Server<unknown>, 'requestIP' | 'timeout'>

interface McpServerListener {
  accounts: Accounts | undefined
  trustedProxies: TrustedProxy[]
  allowedHostnames: string[]
}

function answerMcpServer(engine: Engine, request: Request, server: BunServer, listener: McpServerListener) {
  return engine.answerMcpServer(request, {
    ...listener,
    peer: server.requestIP(request)?.address,
    onAuthenticated: () => server.timeout(request, 0),
  })
}

const apiPath = (path: string) => path === '/api' || path.startsWith('/api/')
const authPath = (path: string) => path === '/auth' || path.startsWith('/auth/')

function requireJson(request: Request) {
  const type = request.headers.get('content-type')
  if (type === null) throw new UnsupportedMediaType()
  const parameters = type.indexOf(';')
  const mediaType = (parameters < 0 ? type : type.slice(0, parameters)).trim().toLowerCase()
  if (mediaType !== 'application/json') throw new UnsupportedMediaType()
}

async function readJsonBody(request: Request) {
  requireJson(request)
  try {
    return (await request.json()) as unknown
  } catch {
    throw new Error('Request body must be JSON')
  }
}

async function readInput(route: MatchedRoute, request: Request, url: URL) {
  if (!route.input) return undefined
  const fromQuery = request.method === 'GET'
  const raw = fromQuery ? Object.fromEntries(url.searchParams) : await readJsonBody(request)
  const parsed = route.input.safeParse(raw)
  if (parsed.success) return parsed.data
  const kind = fromQuery ? 'query parameters' : 'request body'
  throw new Error(`Invalid ${kind}: ${describeIssues(parsed.error)}`)
}

async function handleAuthRequest(
  request: Request,
  url: URL,
  server: BunServer,
  accounts: Accounts | undefined,
  trustedProxies: TrustedProxy[],
  answerHeaders: Record<string, string>,
) {
  const json = (body: unknown, status = 200) => jsonResponse(request, body, status, answerHeaders)
  if (!accounts) return json({ error: new NoAccounts().message }, 404)
  if (url.pathname.startsWith('/auth/organization/')) {
    return json(
      { error: 'Members and invitations are managed through /api/members and /api/invitations' },
      404,
    )
  }
  const forwardedFor = request.headers.get('x-forwarded-for')
  const client = clientAddress(server.requestIP(request)?.address, forwardedFor, trustedProxies)
  return withHeaders(await accounts.handle(request, client), answerHeaders)
}

async function handleChatRequest(
  engine: Engine,
  principal: Principal,
  request: Request,
  server: BunServer,
  cors: Record<string, string>,
) {
  refuse(principal, 'edit')
  const body = await readJsonBody(request)
  const { messages, dashboardId, threadId, editor, explore, themes } = body as {
    messages?: unknown
    dashboardId?: string
    threadId?: string
    editor?: unknown
    explore?: unknown
    themes?: unknown
  }
  if (!Array.isArray(messages)) throw new Error('Request body must have a messages array')
  const themesInUse =
    themes === undefined ? undefined : (await import('../agent/theme-tools.ts')).readThemesInUse(themes)
  const turn = await engine.streamAgentTurn(principal, {
    messages,
    dashboardId,
    editor: sentWithChat(editor, editorRequestSchema, 'editor is not { selected?, filterValues? }'),
    explore: sentWithChat(explore, exploreViewSchema, EXPLORE_VIEW_EXPECTED),
    threadId,
    themes: themesInUse,
    signal: request.signal,
  })
  server.timeout(request, 0)
  const { createUIMessageStreamResponse } = await import('ai')
  return createUIMessageStreamResponse({ stream: turn.stream, headers: cors })
}

async function handleNonApiTarget(
  target: Target,
  engine: Engine,
  request: Request,
  server: Bun.Server<unknown>,
  options: {
    mcpServer: boolean
    mcpListener: McpServerListener
    ui: StaticSite | undefined
    json: (body: unknown, status?: number) => Response
  },
): Promise<Response | undefined> {
  // HTML: from a bare /w/<id>, the page's relative asset URLs resolve one level too high.
  if (target.path === '') {
    return new Response(null, { status: 301, headers: { location: `${target.prefix}/` } })
  }
  if (target.path === TURN_MCP_PATH) {
    return await engine.answerMcp(request, () => server.timeout(request, 0))
  }
  if (target.path === MCP_SERVER_PATH) {
    if (!options.mcpServer) return options.json({ error: MCP_SERVER_ELSEWHERE }, 404)
    return await answerMcpServer(engine, request, server, options.mcpListener)
  }
  if (!apiPath(target.path)) {
    if (options.ui) return options.ui.respond(target.path)
    return options.json({ error: 'Not found' }, 404)
  }
  return undefined
}

interface ApiDispatchInput {
  target: Target
  engine: Engine
  request: Request
  url: URL
  server: BunServer
  authenticator: Authenticator
  launchToken: Authenticator | undefined
  accounts: Accounts | undefined
  cors: Record<string, string>
  answerHeaders: Record<string, string>
  pingEveryMs: number
  eventsHub?: EventsBroadcastHub
}

async function handleApiRequest(input: ApiDispatchInput): Promise<Response> {
  const {
    target,
    engine,
    request,
    url,
    server,
    authenticator,
    launchToken,
    accounts,
    cors,
    answerHeaders,
    pingEveryMs,
    eventsHub,
  } = input
  const json = (body: unknown, status = 200) => jsonResponse(request, body, status, answerHeaders)
  let routeLabel = `${request.method} /api/*`
  try {
    const matched = matchRoute(request.method, target.path)
    if (matched) routeLabel = matched.pattern
    const credential = credentialOf(request, accounts)
    const context: RouteContext = {
      workspace: { id: target.id, name: workspaceName(target.id, engine.root) },
      accounts,
      headers: new Headers(answerHeaders),
      credential,
      launchToken,
    }
    const answer = async ({ route, params }: NonNullable<typeof matched>, principal: Principal | null) => {
      if (route.noTimeout) server.timeout(request, 0)
      const parsed = await readInput(route, request, url)
      const result = await route.handle(engine, params, parsed, request, principal, context)
      return jsonResponse(request, result, route.status ?? 200, context.headers)
    }
    if (matched?.route.permission === 'none') {
      return await answer(matched, await principalIfAny(authenticator, credential, 'activity'))
    }
    const principal = await authenticator.authenticate(credential, 'activity')
    if (!principal) return json({ error: 'Unauthorized' }, 401)
    if (matched) {
      refuse(principal, matched.route.permission)
      return await answer(matched, principal)
    }
    const streamDashboardId = dashboardStreamId(request.method, target.path)
    if (streamDashboardId !== null) {
      routeLabel = 'GET /api/dashboards/:id/stream'
      refuse(principal, 'read')
      return await handleDashboardStream({
        engine,
        principal,
        dashboardId: streamDashboardId,
        url,
        request,
        server,
        headers: answerHeaders,
      })
    }
    switch (`${request.method} ${target.path}`) {
      case 'POST /api/chat':
        routeLabel = 'POST /api/chat'
        return await handleChatRequest(engine, principal, request, server, cors)
      case 'GET /api/events':
        routeLabel = 'GET /api/events'
        refuse(principal, 'read')
        return createEventsResponse({
          engine,
          principal,
          request,
          server,
          authenticator,
          credential,
          accounts,
          cors,
          pingEveryMs,
          hub: eventsHub,
          principalIfAny,
        })
      default:
        return json({ error: 'Not found' }, 404)
    }
  } catch (error: unknown) {
    const status = statusOf(error, accounts)
    const message = await engine.reportHttpError(routeLabel, status, error)
    return json({ error: message }, status)
  }
}

export function serve(
  { engines, defaultId }: ServedWorkspaces,
  {
    port,
    host = '127.0.0.1',
    authenticator,
    launchToken,
    ui,
    dev = false,
    accounts,
    trustedProxies = [],
    pingEveryMs = 15_000,
    mcpServer = true,
  }: ServeOptions,
) {
  if (!engines.has(defaultId)) {
    throw new Error(`The default workspace "${defaultId}" is not among the served ones`)
  }
  const eventHubs = new Map<Engine, EventsBroadcastHub>()
  for (const engine of engines.values()) {
    eventHubs.set(engine, new EventsBroadcastHub(engine, accounts, pingEveryMs))
  }
  const mcpListener = { accounts, trustedProxies, allowedHostnames: mcpServerHostnames(host, accounts) }
  return Bun.serve({
    hostname: host,
    port,
    websocket: hostSocketHandlers,
    async fetch(request, server) {
      const cors = dev ? corsHeaders(request) : {}
      const answerHeaders = { ...cors, ...NOT_STORED }
      const json = (body: unknown, status = 200) => jsonResponse(request, body, status, answerHeaders)
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })

      const url = new URL(request.url)
      if (authPath(url.pathname)) {
        return await handleAuthRequest(request, url, server, accounts, trustedProxies, answerHeaders)
      }
      const target = targetOf(url.pathname, defaultId)
      const engine = target ? engines.get(target.id) : undefined
      if (!target || !engine) return json({ error: 'Unknown workspace' }, 404)
      if (target.path === HOST_PATH) {
        return await upgradeHost(request, server, engine.browserHosts, launchToken)
      }
      const nonApi = await handleNonApiTarget(target, engine, request, server, {
        mcpServer,
        mcpListener,
        ui,
        json,
      })
      if (nonApi) return nonApi
      return await handleApiRequest({
        target,
        engine,
        request,
        url,
        server,
        authenticator,
        launchToken,
        accounts,
        cors,
        answerHeaders,
        pingEveryMs,
        eventsHub: eventHubs.get(engine),
      })
    },
  })
}

interface McpServerListenerOptions {
  port: number
  accounts?: Accounts
}

const LOOPBACK = '127.0.0.1'

export function serveMcpServer(
  { engines, defaultId }: ServedWorkspaces,
  { port, accounts }: McpServerListenerOptions,
) {
  const listener = { accounts, trustedProxies: [], allowedHostnames: mcpServerHostnames(LOOPBACK, undefined) }
  return Bun.serve({
    hostname: LOOPBACK,
    port,
    async fetch(request, server) {
      const target = targetOf(new URL(request.url).pathname, defaultId)
      const engine = target?.path === MCP_SERVER_PATH ? engines.get(target.id) : undefined
      if (!engine) {
        return Response.json(
          { error: 'This port answers only the MCP server, at /mcp (or /w/<workspace>/mcp).' },
          { status: 404, headers: NOT_STORED },
        )
      }
      return await answerMcpServer(engine, request, server, listener)
    },
  })
}
