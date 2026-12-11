import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type Authenticator, can } from '../auth/principal.ts'
import { COMMUNITY_TOKEN_SECRET_KEY } from '../community/community-publisher.ts'
import { routes } from '../http/api.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  communityFixture,
  demoEngine,
  member,
  onceForAllTests,
  onCleanup,
  openTestAccounts,
  openTestEngine,
  owner,
  recordingLogger,
  saveSourceSecrets,
  serveTestEngine,
  serveTestWorkspaces,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { APP_SECRET_SCOPE } from '../workspace/secrets.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import { keyApi } from './fixtures.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine())

const PUBLIC_ROUTES = new Set(['GET /api/version', 'POST /api/setup', 'POST /api/invitations/:id/accept'])

const READ_NON_GET_ROUTES = new Set([
  'POST /api/dashboards/:id/explore',
  'POST /api/dashboards/:id/explore/rows',
  'POST /api/metrics/:id/query',
  'POST /api/metrics/query-batch',
  'POST /api/metrics/:id/explore',
  'POST /api/metrics/:id/explore/rows',
  'POST /api/tables/:id/rows',
  'POST /api/query',
  'POST /api/query/lint',
  'POST /api/query/profile',
  'POST /api/access-tokens',
  'DELETE /api/access-tokens/:id',
  'PUT /api/account/profile',
  'POST /api/account/password',
  'POST /api/account/revoke-sessions',
])

const IDEMPOTENT_LOOKUP_ID_ROUTES = new Set([
  'POST /api/sources/:id/stop',
  'GET /api/turns/:id/value-changes',
])

function probeRoute(port: number, key: string, headers: Record<string, string>) {
  const [method, pattern] = key.split(' ') as [string, string]
  const path = pattern.replaceAll(':id', 'nope')
  const body = method === 'GET' || method === 'DELETE' ? undefined : '{}'
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json', ...headers } : headers,
    body,
    signal: AbortSignal.timeout(5000),
  })
}

describe('HTTP error boundary redaction', () => {
  const SECRET = 'SAVED_HTTP_SECRET_99'
  const URI_PASS = 'URI_PASS_99'
  const AGENT_KEY = 'AGENT_API_SECRET_99'
  const COMMUNITY_TOKEN = 'COMMUNITY_TOKEN_99'
  const PROJECT_TEST_SECRET = 'PROJECT_TEST_SECRET_99'
  const BUILTIN_TEST_SECRET = 'BUILTIN_PG_TEST_SECRET_99'
  const COMMUNITY_TEST_SECRET = 'COMMUNITY_ONLY_TEST_SECRET_99'

  async function keyedEngine() {
    const { log, lines } = recordingLogger()
    const secrets = memorySecrets()
    await secrets.set(APP_SECRET_SCOPE, 'anthropicApiKey', AGENT_KEY)
    await secrets.set(APP_SECRET_SCOPE, COMMUNITY_TOKEN_SECRET_KEY, COMMUNITY_TOKEN)
    const community = await communityFixture([
      {
        id: 'community_only',
        name: 'Community Only',
        version: '1.0.0',
        hosts: ['api.example.com'],
        baseUrl: 'https://api.example.com',
        config: [{ key: 'apiKey', label: 'API key', type: 'secret', required: true }],
        auth: { type: 'bearer', token: '{{ secrets.apiKey }}' },
        streams: [
          {
            name: 'items',
            path: '/items',
            primaryKey: ['id'],
            schema: { type: 'object', properties: { id: { type: 'string' } } },
          },
        ],
      },
    ])
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      log,
      secrets,
      community: { baseUrl: community.url },
    })
    const { spec } = keyApi('right')
    await engine.saveConnector(owner, spec())
    await workspaceOf(engine).saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', { key: SECRET })
    await engine.saveConnectorTestSettings(owner, 'keyed', { secrets: { key: PROJECT_TEST_SECRET } })
    await engine.saveConnectorTestSettings(owner, 'postgres', {
      secrets: { password: BUILTIN_TEST_SECRET },
    })
    await engine.saveConnectorTestSettings(owner, '@etlo/community_only', {
      secrets: { apiKey: COMMUNITY_TEST_SECRET },
    })
    return { engine, lines }
  }

  test('masks saved source, app, built-in/project/community test, and URI secrets in any error caught by the HTTP server', async () => {
    const { engine, lines } = await keyedEngine()
    const { port } = serveTestEngine(engine, 't', anyoneAs(owner))
    const savedSecrets = [
      SECRET,
      AGENT_KEY,
      COMMUNITY_TOKEN,
      PROJECT_TEST_SECRET,
      BUILTIN_TEST_SECRET,
      COMMUNITY_TEST_SECRET,
    ]
    const leakyId = encodeURIComponent(
      `postgresql://etlo:${URI_PASS}@db.example.com/shop ${savedSecrets.join(' ')}`,
    )

    const response = await fetch(`http://127.0.0.1:${port}/api/tables/${leakyId}/rows`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: '{}',
    })
    const body = (await response.json()) as { error: string }
    expect(response.ok).toBe(false)
    for (const secret of [URI_PASS, ...savedSecrets]) {
      expect(body.error).not.toContain(secret)
      for (const line of lines) expect(line.message).not.toContain(secret)
    }
    expect(body.error).toContain('***')
  })

  test('fails closed when secret masking itself cannot read the workspace', async () => {
    const { engine, lines } = await keyedEngine()
    const connectorsDir = join(workspaceOf(engine).root, 'connectors')
    await rm(connectorsDir, { recursive: true, force: true })
    await writeFile(connectorsDir, 'not a directory')
    onCleanup(async () => {
      await rm(connectorsDir, { force: true })
      await mkdir(connectorsDir, { recursive: true })
    })
    const { port } = serveTestEngine(engine, 't', anyoneAs(owner))
    const leakyId = encodeURIComponent(`leaked ${SECRET}`)

    const response = await fetch(`http://127.0.0.1:${port}/api/tables/${leakyId}/rows`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: '{}',
    })
    const body = (await response.json()) as { error: string }
    expect(response.ok).toBe(false)
    expect(body.error).toBe('Request failed; check the engine log for details.')
    expect(body.error).not.toContain(SECRET)
    expect(
      lines.some(
        (line) => line.level === 'warn' && line.message.includes('reading workspace secrets failed'),
      ),
    ).toBe(true)
    for (const line of lines) expect(line.message).not.toContain(SECRET)
  })
})

describe('dynamic route authentication and role boundaries', () => {
  test('every non-public route refuses unauthenticated callers with 401', async () => {
    const { port } = serveTestEngine(await sharedEngine(), 't', anyoneAs(owner))
    const leaks: string[] = []
    const extraRoutes = ['GET /api/dashboards/:id/stream', 'POST /api/chat', 'GET /api/events']
    for (const key of [...Object.keys(routes), ...extraRoutes]) {
      if (PUBLIC_ROUTES.has(key)) continue
      const response = await probeRoute(port!, key, {})
      await response.body?.cancel()
      if (response.status !== 401) leaks.push(`${key} (${response.status})`)
    }
    expect(leaks).toEqual([])
  })

  test('only the explicit bootstrap routes bypass authentication and only explicit RPC/self-token non-GET routes take read permission', () => {
    const unexpectedPublic = Object.entries(routes)
      .filter(([key, def]) => def.permission === 'none' && !PUBLIC_ROUTES.has(key))
      .map(([key]) => key)
    const unexpectedReadMutation = Object.entries(routes)
      .filter(
        ([key, def]) => def.permission === 'read' && !key.startsWith('GET ') && !READ_NON_GET_ROUTES.has(key),
      )
      .map(([key]) => key)
    expect(unexpectedPublic).toEqual([])
    expect(unexpectedReadMutation).toEqual([])
  })

  test('viewer, member, and admin are refused with 403 on every route their role lacks permission for', async () => {
    const engine = await sharedEngine()
    const auth = { authorization: 'Bearer t' }
    const leaks: string[] = []

    for (const actor of [viewer, member, admin]) {
      const server = serveTestEngine(engine, 't', anyoneAs(actor))
      for (const [key, def] of Object.entries(routes)) {
        if (def.permission === 'none' || can(actor.role, def.permission)) continue
        const response = await probeRoute(server.port!, key, auth)
        await response.body?.cancel()
        if (response.status !== 403) leaks.push(`${actor.role} ${key} (${response.status})`)
      }
      if (!can(actor.role, 'edit')) {
        const chatResponse = await probeRoute(server.port!, 'POST /api/chat', auth)
        await chatResponse.body?.cancel()
        if (chatResponse.status !== 403) leaks.push(`${actor.role} POST /api/chat (${chatResponse.status})`)
      }
    }

    expect(leaks).toEqual([])
  })

  test('every JSON route with a body refuses text/plain content-type as a CSRF defense', async () => {
    const { port } = serveTestEngine(await sharedEngine(), 't', anyoneAs(owner))
    const accepted: string[] = []
    for (const [key, def] of Object.entries(routes)) {
      const [method, pattern] = key.split(' ') as [string, string]
      if (!def.input || method === 'GET' || method === 'DELETE') continue
      const path = pattern.replaceAll(':id', 'nope')
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { authorization: 'Bearer t', 'content-type': 'text/plain' },
        body: '{}',
        signal: AbortSignal.timeout(5000),
      })
      await response.body?.cancel()
      if (response.status !== 415) accepted.push(`${key} (${response.status})`)
    }
    expect(accepted).toEqual([])
  })

  test('every JSON route with a body refuses malformed JSON with 400', async () => {
    const { port } = serveTestEngine(await sharedEngine(), 't', anyoneAs(owner))
    const accepted: string[] = []
    for (const [key, def] of Object.entries(routes)) {
      const [method, pattern] = key.split(' ') as [string, string]
      if (!def.input || method === 'GET' || method === 'DELETE') continue
      const path = pattern.replaceAll(':id', 'nope')
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: '{not-json',
        signal: AbortSignal.timeout(5000),
      })
      await response.body?.cancel()
      if (response.status !== 400) accepted.push(`${key} (${response.status})`)
    }
    expect(accepted).toEqual([])
  })

  test('every :id route refuses path-traversal IDs without succeeding or 500ing', async () => {
    const { port } = serveTestEngine(await sharedEngine(), 't', anyoneAs(owner))
    const leaks: string[] = []
    for (const key of Object.keys(routes)) {
      if (!key.includes(':id') || IDEMPOTENT_LOOKUP_ID_ROUTES.has(key)) continue
      const [method, pattern] = key.split(' ') as [string, string]
      const path = pattern.replaceAll(':id', '..%2Fescape')
      const body = method === 'GET' || method === 'DELETE' ? undefined : '{}'
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: body
          ? { authorization: 'Bearer t', 'content-type': 'application/json' }
          : { authorization: 'Bearer t' },
        body,
        signal: AbortSignal.timeout(5000),
      })
      await response.body?.cancel()
      if (response.status < 400 || response.status >= 500) leaks.push(`${key} (${response.status})`)
    }
    expect(leaks).toEqual([])
  })
})

describe("the engine's JSON answers", () => {
  test('every route in the table answers with cache-control: no-store, whatever its status', async () => {
    const { port } = serveTestEngine(await sharedEngine(), 't', anyoneAs(owner))
    const missing: string[] = []
    for (const key of Object.keys(routes)) {
      const [method, pattern] = key.split(' ') as [string, string]
      const path = pattern.replaceAll(':id', 'nope')
      const body = method === 'GET' || method === 'DELETE' ? undefined : '{}'
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(5000),
      })
      await response.body?.cancel()
      if (response.headers.get('cache-control') !== 'no-store') missing.push(`${key} (${response.status})`)
    }
    expect(missing).toEqual([])
  })

  test('a successful read, an unknown route and an unauthenticated call are each no-store', async () => {
    const { port } = serveTestEngine(await sharedEngine(), 't', anyoneAs(owner))
    const at = (path: string, headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${port}${path}`, { headers })
    const overview = await at('/api/overview', { authorization: 'Bearer t' })
    const unknown = await at('/api/nothing-here', { authorization: 'Bearer t' })
    const anonymous = await at('/api/overview', {})
    expect([overview.status, unknown.status, anonymous.status]).toEqual([200, 404, 401])
    for (const response of [overview, unknown, anonymous]) {
      expect(response.headers.get('cache-control')).toBe('no-store')
    }
  })

  test('POST /api/query/lint and /api/query/profile refuse non-SELECT SQL and mask secrets', async () => {
    const secret = 'HTTP_QUERY_SECRET_424242'
    const engine = await demoEngine()
    await workspaceOf(engine).saveSource({ id: 'billing', name: 'Billing', connector: 'demo', config: {} })
    await saveSourceSecrets(engine, 'billing', { apiKey: secret })
    const { port } = serveTestEngine(engine, 't', anyoneAs(viewer))
    const post = (path: string, sql: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ sql }),
      })

    const draftLint = await post('/api/query/lint', 'select from where')
    expect(draftLint.status).toBe(200)
    expect(await draftLint.json()).toEqual({ warnings: [] })

    for (const badSql of [
      'drop table models.deals',
      "select * from read_csv('/etc/hosts')",
      'select * from _sync.stream_state',
      `select * from fake_schema.${secret}`,
    ]) {
      for (const path of ['/api/query/lint', '/api/query/profile']) {
        const res = await post(path, badSql)
        const body = (await res.json()) as { error?: string }
        expect(res.status).toBe(400)
        expect(body.error ?? '').not.toContain(secret)
      }
    }

    const okProfile = await post(
      '/api/query/profile',
      `select count(*) as n from models.deals where stage = '${secret}'`,
    )
    expect(okProfile.status).toBe(200)
    const okBody = await okProfile.text()
    expect(okBody).not.toContain(secret)
    expect(JSON.parse(okBody).profile).toBeTruthy()
  })

  test('strips session cookies on cross-site Sec-Fetch-Site requests while allowing same-origin and none', async () => {
    const accounts = await openTestAccounts()
    const engine = await sharedEngine()
    const cookieAuth: Authenticator = {
      async authenticate(request) {
        return request.headers.get('cookie') === 'session=ok' ? owner : null
      },
    }
    const { port } = serveTestWorkspaces(
      { engines: new Map([['local', engine]]), defaultId: 'local' },
      { authenticator: cookieAuth, accounts },
    )
    const call = (secFetchSite: string) =>
      fetch(`http://127.0.0.1:${port}/api/overview`, {
        headers: { cookie: 'session=ok', 'sec-fetch-site': secFetchSite },
      })

    expect((await call('cross-site')).status).toBe(401)
    expect((await call('same-site')).status).toBe(401)
    expect((await call('same-origin')).status).toBe(200)
    expect((await call('none')).status).toBe(200)
  })
})
