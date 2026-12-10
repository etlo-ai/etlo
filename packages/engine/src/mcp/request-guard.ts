import { ACCESS_TOKEN_PREFIX } from '@etlo/connector-sdk'
import type { Accounts } from '../auth/accounts.ts'
import { clientAddress, isLoopback, isTailnet, isTrustedProxy, type TrustedProxy } from '../auth/proxy.ts'

export interface McpServerRequest {
  accounts: Accounts | undefined
  peer: string | undefined
  trustedProxies: TrustedProxy[]
  allowedHostnames: string[]
  // Bun: lifts the 10 s idle timeout for this request; called only once its access token is accepted.
  onAuthenticated: () => void
}

const NO_STORE = { 'cache-control': 'no-store' }

export const UNAUTHORIZED_HEADERS = { ...NO_STORE, 'www-authenticate': 'Bearer' }

const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]']

const UNSPECIFIED_HOSTS = new Set(['', '0.0.0.0', '::'])

const QUERY_TOKEN_NAMES = new Set(['token', 'access_token', 'accesstoken', 'authorization'])

export function refusal(error: string, status: number, headers: Record<string, string> = NO_STORE) {
  return Response.json({ error }, { status, headers })
}

export function mcpServerHostnames(host: string, accounts: Accounts | undefined) {
  const names = new Set(LOOPBACK_HOSTNAMES)
  if (!UNSPECIFIED_HOSTS.has(host)) {
    names.add(new URL(`http://${host.includes(':') ? `[${host}]` : host}`).hostname)
  }
  for (const hostname of accounts?.originHostnames() ?? []) names.add(hostname)
  return [...names]
}

function hostnameOf(url: string) {
  return URL.canParse(url) ? new URL(url).hostname : undefined
}

function knownHost(request: Request, allowed: string[]) {
  const host = request.headers.get('host')
  const hostname = host === null ? undefined : hostnameOf(`http://${host}`)
  return hostname !== undefined && allowed.includes(hostname)
}

function knownOrigin(request: Request, allowed: string[]) {
  const origin = request.headers.get('origin')
  if (origin === null) return true
  const hostname = hostnameOf(origin)
  return hostname !== undefined && allowed.includes(hostname)
}

function tokenInQuery(url: URL) {
  for (const [name, value] of url.searchParams) {
    if (QUERY_TOKEN_NAMES.has(name.toLowerCase()) || value.includes(ACCESS_TOKEN_PREFIX)) return true
  }
  return false
}

function forwardedProto(request: Request) {
  return request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
}

function arrivedSecurely(request: Request, { peer, trustedProxies }: McpServerRequest) {
  if (new URL(request.url).protocol === 'https:') return true
  if (peer !== undefined && isTrustedProxy(peer, trustedProxies)) {
    if (forwardedProto(request) === 'https') return true
    const client = clientAddress(peer, request.headers.get('x-forwarded-for'), trustedProxies)
    return client !== undefined && (isLoopback(client) || isTailnet(client))
  }
  return peer !== undefined && (isLoopback(peer) || isTailnet(peer))
}

function mustArriveSecurely({ accounts }: McpServerRequest) {
  return accounts?.secureCookies ?? false
}

export function guardRequest(request: Request, context: McpServerRequest): Response | undefined {
  if (!knownHost(request, context.allowedHostnames)) {
    return refusal('This MCP server does not answer on that Host.', 403)
  }
  if (!knownOrigin(request, context.allowedHostnames)) {
    return refusal('This MCP server does not answer requests from that Origin.', 403)
  }
  if (tokenInQuery(new URL(request.url))) {
    return refusal(
      'Send the access token in an Authorization: Bearer header, never in the URL; revoke the token you put in the URL and create a new one.',
      400,
    )
  }
  if (mustArriveSecurely(context) && !arrivedSecurely(request, context)) {
    return refusal(
      'Access tokens are refused over plain HTTP here: connect over HTTPS, Tailscale or loopback, or start the engine with --auth-insecure-cookies for a trusted LAN.',
      403,
    )
  }
  return undefined
}
