import { afterEach, describe, expect, test } from 'bun:test'
import { redact } from '@etlo/connector-sdk'
import type { Accounts } from '../auth/accounts.ts'
import { bearer, invitedUser, members, servedEngine, setUp } from '../auth/accounts-fixtures.ts'
import { parseTrustedProxy } from '../auth/proxy.ts'
import type { Engine } from '../engine.ts'
import { tokenAuthenticator } from '../auth/principal.ts'
import { routes } from '../http/api.ts'
import { serve } from '../http/server.ts'
import {
  initializeRequest,
  initializeStatus,
  localAccessToken,
  mcpClient,
  outputOf,
  serveTestMcpListener,
} from '../mcp/mcp-fixtures.ts'
import { mcpServerHostnames } from '../mcp/request-guard.ts'
import {
  cleanup,
  openTestAccounts,
  openTestEngine,
  owner,
  recordingLogger,
  serveTestEngine,
  onCleanup,
} from '../testing/harness.ts'

afterEach(cleanup)

const LAN_PEER = '192.168.1.20'

const IN_APP_ONLY_TOOLS = [
  'save_model',
  'delete_model',
  'save_metric',
  'delete_metric',
  'save_dashboard',
  'delete_dashboard',
  'save_dashboard_folder',
  'move_dashboard_to_folder',
  'delete_dashboard_folder',
  'save_project_context',
  'add_source',
  'delete_source',
  'set_source_streams',
  'sync_source',
  'stop_sync',
  'save_connector',
  'test_connector',
  'delete_connector',
  'open_site',
  'read_page',
  'read_url',
  'propose_theme',
  'get_draft',
]

function pathOf(key: string) {
  const [method, pattern] = key.split(' ') as [string, string]
  return { method, path: pattern.replaceAll(':id', 'nope') }
}

async function statusWith(base: URL, key: string, headers: Record<string, string>) {
  const { method, path } = pathOf(key)
  const body = method === 'GET' || method === 'DELETE' ? undefined : '{}'
  const response = await fetch(new URL(path, base), {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body,
    signal: AbortSignal.timeout(5000),
  })
  await response.body?.cancel()
  return response.status
}

async function apiRoutesOpenedBy(base: URL, token: string) {
  const opened: string[] = []
  for (const key of [...Object.keys(routes), 'POST /api/chat', 'GET /api/events']) {
    const withToken = await statusWith(base, key, { authorization: `Bearer ${token}` })
    const anonymous = await statusWith(base, key, {})
    if (withToken !== anonymous) opened.push(`${key} (${withToken}, anonymously ${anonymous})`)
  }
  return opened
}

interface Probe {
  accounts?: Accounts
  peer?: string
  trustedProxies?: string[]
  headers?: Record<string, string>
  path?: string
}

async function probeDirectly(engine: Engine, probe: Probe) {
  const lifted: string[] = []
  const url = `http://127.0.0.1:4324${probe.path ?? '/mcp'}`
  const request = initializeRequest(url, { host: '127.0.0.1:4324', ...probe.headers })
  const response = await engine.answerMcpServer(request, {
    accounts: probe.accounts,
    peer: probe.peer ?? '127.0.0.1',
    trustedProxies: (probe.trustedProxies ?? []).map((value) => parseTrustedProxy(value)),
    allowedHostnames: mcpServerHostnames('0.0.0.0', probe.accounts),
    onAuthenticated: () => lifted.push(url),
  })
  await response.body?.cancel()
  return { status: response.status, timeoutLifted: lifted.length > 0 }
}

describe('an access token on the HTTP API', () => {
  test('opens no /api route, chat and events included, without accounts', async () => {
    const engine = await openTestEngine()
    const { token } = await localAccessToken(engine)
    expect(await apiRoutesOpenedBy(serveTestEngine(engine).url, token)).toEqual([])
  })

  test('opens no /api route where accounts are on', async () => {
    const served = await servedEngine()
    const ownerSession = await setUp(served)
    const viewer = await invitedUser(served, ownerSession, 'vic@example.com', 'viewer')
    const response = await served.post('/api/access-tokens', { name: 'Probe' }, bearer(viewer.token))
    const { token } = (await response.json()) as { token: string }
    expect(await apiRoutesOpenedBy(served.server.url, token)).toEqual([])
  })
})

describe('the MCP server and the agent turn route', () => {
  test("refuse each other's tokens", async () => {
    const engine = await openTestEngine()
    const base = serveTestEngine(engine).url
    const { token } = await localAccessToken(engine)
    const turn = engine['parts'].mcp.grant(
      { principal: owner, turnId: 'probe', keepsThemes: false },
      () => {},
    )
    const at = (path: string, bearer: string) =>
      initializeStatus(new URL(path, base).href, { authorization: `Bearer ${bearer}` })

    expect(await at('/_mcp/turn', token)).toBe(401)
    expect(await at('/mcp', turn.token)).toBe(401)
    expect(await at('/_mcp/turn', turn.token)).toBe(200)
    expect(await at('/mcp', token)).toBe(200)
    turn.revoke()
  })
})

describe('the MCP server takes an access token', () => {
  test('whatever the case of its Bearer scheme', async () => {
    const engine = await openTestEngine()
    const { token } = await localAccessToken(engine)
    const url = new URL('/mcp', serveTestEngine(engine).url).href

    for (const scheme of ['Bearer', 'bearer', 'BEARER']) {
      expect({
        scheme,
        status: await initializeStatus(url, { authorization: `${scheme} ${token}` }),
      }).toEqual({
        scheme,
        status: 200,
      })
    }
  })
})

describe('the MCP server refuses a token that is', () => {
  test('missing, malformed, made up, or revoked', async () => {
    const engine = await openTestEngine()
    const revoked = await localAccessToken(engine)
    await engine.revokeAccessToken(owner, revoked.id)
    const url = new URL('/mcp', serveTestEngine(engine).url).href
    const madeUp = `etlo_mcp_${Buffer.alloc(32, 7).toString('base64url')}`

    for (const authorization of [
      undefined,
      'Bearer',
      `Basic ${madeUp}`,
      `Bearer ${madeUp}`,
      `Bearer ${revoked.token}`,
    ]) {
      expect(await initializeStatus(url, authorization === undefined ? {} : { authorization })).toBe(401)
    }
  })

  test('the token of a member who has been removed', async () => {
    const served = await servedEngine()
    const ownerSession = await setUp(served)
    const viewer = await invitedUser(served, ownerSession, 'vic@example.com', 'viewer')
    const response = await served.post('/api/access-tokens', { name: 'Probe' }, bearer(viewer.token))
    const { token } = (await response.json()) as { token: string }
    const url = new URL('/mcp', served.server.url).href
    expect(await initializeStatus(url, { authorization: `Bearer ${token}` })).toBe(200)

    const id = (await members(served, bearer(ownerSession))).idOf('vic@example.com')
    await served.del(`/api/members/${id}`, bearer(ownerSession))

    expect(await initializeStatus(url, { authorization: `Bearer ${token}` })).toBe(401)
  })
})

describe("the MCP server's tools", () => {
  test('list none of the in-app agent’s write, sync, connector, site or draft tools, and call none of them', async () => {
    const engine = await openTestEngine()
    const { token } = await localAccessToken(engine)
    const client = await mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)

    const listed = (await client.listTools()).tools.map((tool) => tool.name)
    expect(listed.filter((name) => IN_APP_ONLY_TOOLS.includes(name))).toEqual([])
    for (const name of IN_APP_ONLY_TOOLS) {
      const called = await client.callTool({
        name,
        arguments: { sourceId: 'demo', name: 'x', sql: 'select 1' },
      })
      expect({ name, isError: called.isError }).toEqual({ name, isError: true })
      expect(outputOf(called)).toContain('no tool named')
    }
  })
})

describe('an access token in an error or a log', () => {
  test('is masked by redact wherever it appears', () => {
    const token = `etlo_mcp_${Buffer.alloc(32, 9).toString('base64url')}`
    expect(redact(`Authorization: Bearer ${token}, again ${token}`, {})).toBe(
      'Authorization: Bearer ***, again ***',
    )
    expect(redact(`{"token":"${token}"}`, {})).toBe('{"token":"***"}')
  })

  test("is masked when a tool's error quotes its input, in the answer and in the engine's log", async () => {
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({ log })
    const { token } = await localAccessToken(engine)
    const client = await mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)

    const called = await client.callTool({ name: 'sync_status', arguments: { sourceId: token } })

    expect(called.isError).toBe(true)
    expect(outputOf(called)).toContain('***')
    expect(JSON.stringify(called)).not.toContain(token.slice('etlo_mcp_'.length))
    expect(JSON.stringify(lines)).not.toContain(token.slice('etlo_mcp_'.length))
  })
})

describe('the MCP server, against browsers and rebound DNS names', () => {
  test('refuses a Host or an Origin it does not serve', async () => {
    const engine = await openTestEngine()
    const { token } = await localAccessToken(engine)
    const authorization = `Bearer ${token}`

    expect(
      (await probeDirectly(engine, { headers: { authorization, host: 'attacker.example:4324' } })).status,
    ).toBe(403)
    expect(
      (await probeDirectly(engine, { headers: { authorization, origin: 'https://attacker.example' } }))
        .status,
    ).toBe(403)
    expect((await probeDirectly(engine, { headers: { authorization, origin: 'null' } })).status).toBe(403)
    expect(
      (await probeDirectly(engine, { headers: { authorization, origin: 'http://localhost:5173' } })).status,
    ).toBe(200)
    expect((await probeDirectly(engine, { headers: { authorization } })).status).toBe(200)
  })

  test('answers on a host named by an --origin of the accounts', async () => {
    const engine = await openTestEngine()
    const accounts = await openTestAccounts({ origins: ['https://etlo.example.com'] })
    const { token } = await localAccessToken(engine)
    const headers = { authorization: `Bearer ${token}`, host: 'etlo.example.com' }
    expect((await probeDirectly(engine, { accounts, headers })).status).toBe(200)
  })

  test('refuses a token in the URL, even beside a good header', async () => {
    const engine = await openTestEngine()
    const { token } = await localAccessToken(engine)
    const url = new URL('/mcp', serveTestEngine(engine).url)

    expect(await initializeStatus(`${url.href}?access_token=${token}`, {})).toBe(400)
    expect(await initializeStatus(`${url.href}?token=${token}`, { authorization: `Bearer ${token}` })).toBe(
      400,
    )
    expect(await initializeStatus(`${url.href}?q=${token}`, {})).toBe(400)
  })
})

describe('an access token over plain HTTP where accounts want secure cookies', () => {
  test('is refused from a LAN peer, and taken from loopback, a tailnet or a LAN peer under --auth-insecure-cookies', async () => {
    const engine = await openTestEngine()
    const secure = await openTestAccounts({ secureCookies: true })
    const insecure = await openTestAccounts({ secureCookies: false })
    const { token } = await localAccessToken(engine)
    const headers = { authorization: `Bearer ${token}` }

    expect(await probeDirectly(engine, { accounts: secure, peer: LAN_PEER, headers })).toEqual({
      status: 403,
      timeoutLifted: false,
    })
    expect((await probeDirectly(engine, { accounts: secure, peer: '127.0.0.1', headers })).status).toBe(200)
    expect(
      (await probeDirectly(engine, { accounts: secure, peer: '::ffff:127.0.0.1', headers })).status,
    ).toBe(200)
    expect((await probeDirectly(engine, { accounts: secure, peer: '100.101.102.103', headers })).status).toBe(
      200,
    )
    expect((await probeDirectly(engine, { accounts: insecure, peer: LAN_PEER, headers })).status).toBe(200)
  })

  test('believes X-Forwarded-Proto only from a trusted proxy', async () => {
    const engine = await openTestEngine()
    const accounts = await openTestAccounts({ secureCookies: true })
    const { token } = await localAccessToken(engine)
    const behindProxy = { accounts, peer: '172.28.0.2', trustedProxies: ['172.28.0.0/24'] }
    const forwarded = (proto: string) => ({
      authorization: `Bearer ${token}`,
      'x-forwarded-for': LAN_PEER,
      'x-forwarded-proto': proto,
    })

    expect((await probeDirectly(engine, { ...behindProxy, headers: forwarded('https') })).status).toBe(200)
    expect((await probeDirectly(engine, { ...behindProxy, headers: forwarded('http') })).status).toBe(403)
    expect(
      (await probeDirectly(engine, { accounts, peer: LAN_PEER, headers: forwarded('https') })).status,
    ).toBe(403)
  })
})

describe("the request timeout of the MCP server's route", () => {
  test('stays on for a request whose token was refused, and is lifted only for an accepted one', async () => {
    const engine = await openTestEngine()
    const revoked = await localAccessToken(engine)
    await engine.revokeAccessToken(owner, revoked.id)
    const { token } = await localAccessToken(engine)
    const refused: Probe[] = [
      {},
      { headers: { authorization: 'Bearer etlo_mcp_made-up-token-for-the-probe' } },
      { headers: { authorization: `Bearer ${revoked.token}` } },
      { headers: { authorization: `Bearer ${token}`, host: 'attacker.example' } },
      { path: `/mcp?access_token=${token}` },
    ]

    for (const probe of refused) {
      expect(await probeDirectly(engine, probe)).toMatchObject({ timeoutLifted: false })
    }
    expect(await probeDirectly(engine, { headers: { authorization: `Bearer ${token}` } })).toEqual({
      status: 200,
      timeoutLifted: true,
    })
  })
})

describe("the desktop's dedicated loopback MCP server listener", () => {
  test('answers the MCP server route and nothing else: no API, no sign-in, no UI, no agent turn route', async () => {
    const engine = await openTestEngine()
    const { token } = await localAccessToken(engine)
    const base = serveTestMcpListener(engine).url
    const turn = engine['parts'].mcp.grant(
      { principal: owner, turnId: 'probe', keepsThemes: false },
      () => {},
    )
    const status = (path: string, headers: Record<string, string>) => statusWith(base, `GET ${path}`, headers)

    for (const key of [...Object.keys(routes), 'POST /api/chat', 'GET /api/events']) {
      const { method, path } = pathOf(key)
      expect({
        key,
        status: await statusWith(base, `${method} ${path}`, { authorization: 'Bearer t' }),
      }).toEqual({
        key,
        status: 404,
      })
    }
    for (const path of ['/', '/index.html', '/w/local/', '/auth/get-session', '/auth/sign-in/email']) {
      expect({ path, status: await status(path, {}) }).toEqual({ path, status: 404 })
    }
    for (const path of ['/_mcp/turn', '/w/local/_mcp/turn']) {
      const url = new URL(path, base).href
      expect(await initializeStatus(url, { authorization: `Bearer ${turn.token}` })).toBe(404)
    }
    turn.revoke()
    expect(await initializeStatus(new URL('/mcp', base).href, { authorization: `Bearer ${token}` })).toBe(200)
    expect(
      await initializeStatus(new URL('/w/local/mcp', base).href, { authorization: `Bearer ${token}` }),
    ).toBe(200)
    expect(
      await initializeStatus(new URL('/w/other/mcp', base).href, { authorization: `Bearer ${token}` }),
    ).toBe(404)
  })

  test("answers only on loopback names, never on a host or origin the shared engine's accounts name", async () => {
    const engine = await openTestEngine()
    const accounts = await openTestAccounts({ origins: ['https://etlo.example.com'] })
    const { token } = await localAccessToken(engine)
    const listener = serveTestMcpListener(engine, 0, accounts)
    const url = new URL('/mcp', listener.url).href
    const authorization = `Bearer ${token}`

    expect(listener.hostname).toBe('127.0.0.1')
    expect(await initializeStatus(url, { authorization, host: 'etlo.example.com' })).toBe(403)
    expect(await initializeStatus(url, { authorization, origin: 'https://etlo.example.com' })).toBe(403)
    expect(await initializeStatus(url, { authorization, host: 'attacker.example' })).toBe(403)
    expect(await initializeStatus(url, { authorization, host: `localhost:${listener.port}` })).toBe(200)
    expect(await initializeStatus(url, { authorization })).toBe(200)
  })

  test('refuses a missing or revoked token and a token in the URL, as the main listener does', async () => {
    const engine = await openTestEngine()
    const revoked = await localAccessToken(engine)
    await engine.revokeAccessToken(owner, revoked.id)
    const { token } = await localAccessToken(engine)
    const url = new URL('/mcp', serveTestMcpListener(engine).url).href

    expect(await initializeStatus(url, {})).toBe(401)
    expect(await initializeStatus(url, { authorization: `Bearer ${revoked.token}` })).toBe(401)
    expect(await initializeStatus(`${url}?access_token=${token}`, {})).toBe(400)
  })
})

function serveUnshared(engine: Engine) {
  const workspaces = { engines: new Map([['local', engine]]), defaultId: 'local' }
  const authenticator = tokenAuthenticator('t', owner.subject)
  const server = serve(workspaces, { port: 0, authenticator, mcpServer: false })
  onCleanup(() => server.stop(true))
  return server
}

describe('a desktop engine that is not shared', () => {
  test('does not answer an access token on its main listener, so the MCP server is off until the user turns it on', async () => {
    const engine = await openTestEngine()
    const { token } = await localAccessToken(engine)
    const base = serveUnshared(engine).url

    for (const path of ['/mcp', '/w/local/mcp']) {
      expect(await initializeStatus(new URL(path, base).href, { authorization: `Bearer ${token}` })).toBe(404)
    }
    expect(await statusWith(base, 'GET /api/overview', { authorization: 'Bearer t' })).toBe(200)
  })
})
