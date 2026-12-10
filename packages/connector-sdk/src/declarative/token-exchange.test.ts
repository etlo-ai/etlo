import { afterAll, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type ConnectorContext, type ReadMessage } from '../connector.ts'

class Provider {
  exchanges: { fields: Record<string, string>; authorization: string | null }[] = []
  calls: { authorization: string | null; status: number }[] = []
  lifetimeSeconds: number | null = 3600
  rotate = false
  refreshToken = 'refresh-1'
  firstPageDelayMs = 0
  revokeAfter: number | null = null
  refuseAll = false
  expiryAsTime = false
  refuseFirstTokenTwiceTheSecondLate = false
  tokenRequested: (() => void) | null = null
  private readonly expiries = new Map<string, number>()
  private readonly revoked = new Set<string>()
  private issued = 0
  private firstTokenRefusals = 0
  private readonly newerTokenSeen = Promise.withResolvers<void>()

  reset() {
    Object.assign(this, new Provider())
  }

  async token(request: Request) {
    this.tokenRequested?.()
    const fields = Object.fromEntries(new URLSearchParams(await request.text()))
    this.exchanges.push({ fields, authorization: request.headers.get('authorization') })
    if (fields.grant_type === 'refresh_token' && fields.refresh_token !== this.refreshToken) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 })
    }
    const token = `access-${++this.issued}`
    const expiry = Date.now() + (this.lifetimeSeconds ?? 3600) * 1000
    this.expiries.set(token, expiry)
    const body: Record<string, unknown> = { access_token: token, token_type: 'Bearer' }
    if (this.lifetimeSeconds !== null && this.expiryAsTime) body.expires_at = new Date(expiry).toISOString()
    else if (this.lifetimeSeconds !== null) body.expires_in = this.lifetimeSeconds
    if (this.rotate) {
      this.refreshToken = `refresh-${this.issued + 1}`
      body.refresh_token = this.refreshToken
    }
    return Response.json(body)
  }

  async login(request: Request) {
    const body = (await request.json()) as Record<string, unknown>
    this.exchanges.push({ fields: body as Record<string, string>, authorization: null })
    if (body.apiKey !== 'key-1') {
      return Response.json({ message: `unknown key ${String(body.apiKey)}` }, { status: 403 })
    }
    const token = `session-${++this.issued}`
    this.expiries.set(token, Date.now() + 3600_000)
    return Response.json({ data: { session: token } })
  }

  async api(request: Request) {
    const session = request.headers.get('x-session')?.replace(/^Token /, '')
    const authorization = session ? `Bearer ${session}` : request.headers.get('authorization')
    const token = authorization?.replace(/^Bearer /, '') ?? ''
    if (this.refuseFirstTokenTwiceTheSecondLate && token === 'access-1') {
      this.calls.push({ authorization, status: 401 })
      this.firstTokenRefusals++
      if (this.firstTokenRefusals === 2) await this.newerTokenSeen.promise
      return Response.json({ error: 'invalid_token' }, { status: 401 })
    }
    if (token !== 'access-1') this.newerTokenSeen.resolve()
    const expiry = this.expiries.get(token)
    const live = expiry !== undefined && expiry > Date.now() && !this.revoked.has(token) && !this.refuseAll
    this.calls.push({ authorization, status: live ? 200 : 401 })
    if (!live) return Response.json({ error: 'invalid_token' }, { status: 401 })
    if (this.calls.length === this.revokeAfter) {
      for (const issued of this.expiries.keys()) this.revoked.add(issued)
    }
    const url = new URL(request.url)
    const page = Number(url.searchParams.get('page') ?? 1)
    if (page === 1 && this.firstPageDelayMs > 0) setSystemTime(Date.now() + this.firstPageDelayMs)
    if (url.pathname === '/changes') {
      const since = url.searchParams.get('since') ?? ''
      const changes = [1, 2, 3, 4].map((id) => ({ id, updated: `2026-01-0${id}T00:00:00.000Z` }))
      return Response.json(changes.filter((item) => item.updated >= since).slice(page - 1, page))
    }
    const items = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]
    return Response.json(items.slice((page - 1) * 2, page * 2))
  }
}

const provider = new Provider()
let server: ReturnType<typeof Bun.serve>
let base: string

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === '/oauth/token') return provider.token(request)
      if (path === '/login') return provider.login(request)
      return provider.api(request)
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(async () => {
  setSystemTime()
  await server.stop(true)
})
beforeEach(() => {
  setSystemTime()
  provider.reset()
})

type StreamInput = ConnectorSpecInput['streams'][number]

function build(
  auth: Record<string, unknown>,
  config: ConnectorSpecInput['config'] = [],
  stream: Partial<StreamInput> = {},
) {
  const parsed = parseConnectorSpec({
    id: 'provider',
    name: 'Provider',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    config: [
      { key: 'client_id', label: 'Client id', type: 'string' },
      { key: 'client_secret', label: 'Client secret', type: 'secret' },
      ...(config ?? []),
    ],
    auth: { type: 'token_exchange', url: `${base}/oauth/token`, ...auth },
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
        pagination: { type: 'page', param: 'page', size: 2 },
        ...stream,
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

function context(secrets: Record<string, string> = {}) {
  const obtained: string[] = []
  const replaced: [key: string, value: string][] = []
  const ctx: ConnectorContext = {
    config: { client_id: 'app-1' },
    secrets: { client_secret: 'shh-client', ...secrets },
    fetch: globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
    credentialObtained: (value) => void obtained.push(value),
    secretReplaced: async (key, value) => void replaced.push([key, value]),
  }
  return { ctx, obtained, replaced }
}

async function readFrom(
  connector: ReturnType<typeof build>,
  ctx: ConnectorContext,
  state: unknown,
  killAfter?: number,
) {
  const [stream] = await connector.discover(ctx, { landed: [] })
  const ids: unknown[] = []
  let saved = state
  let checkpoints = 0
  for await (const message of connector.read(ctx, { stream: stream!, state }) as AsyncIterable<ReadMessage>) {
    if (message.type === 'records') ids.push(...message.records.map((record) => record.id))
    if (message.type !== 'checkpoint') continue
    saved = message.state
    checkpoints++
    if (checkpoints === killAfter) break
  }
  return { ids, saved }
}

async function readAll(connector: ReturnType<typeof build>, ctx: ConnectorContext) {
  const [stream] = await connector.discover(ctx, { landed: [] })
  const records: Record<string, unknown>[] = []
  for await (const message of connector.read(ctx, {
    stream: stream!,
    state: undefined,
  }) as AsyncIterable<ReadMessage>) {
    if (message.type === 'records') records.push(...message.records)
  }
  return records.map((record) => record.id)
}

const clientCredentials = {
  credentials: {
    type: 'client_credentials',
    clientId: '{{ config.client_id }}',
    clientSecret: '{{ secrets.client_secret }}',
  },
}

test('client credentials are exchanged once for a token that every page carries as a bearer token', async () => {
  const connector = build(clientCredentials)
  const { ctx, obtained } = context()

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges.map((exchange) => exchange.fields)).toEqual([
    { grant_type: 'client_credentials', client_id: 'app-1', client_secret: 'shh-client' },
  ])
  expect(provider.calls).toEqual([
    { authorization: 'Bearer access-1', status: 200 },
    { authorization: 'Bearer access-1', status: 200 },
    { authorization: 'Bearer access-1', status: 200 },
  ])
  expect(obtained).toEqual(['access-1'])
})

test('a token close to its expiry is exchanged again before the next request, which the API never refuses', async () => {
  provider.lifetimeSeconds = 1
  provider.firstPageDelayMs = 600
  const connector = build(clientCredentials)

  expect(await readAll(connector, context().ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges).toHaveLength(2)
  expect(provider.calls.map((call) => call.status)).toEqual([200, 200, 200])
  expect(provider.calls[1]!.authorization).toBe('Bearer access-2')
})

test('without an expires_in, the declared lifetime decides when the token is exchanged again', async () => {
  provider.lifetimeSeconds = null
  provider.firstPageDelayMs = 600
  const connector = build({ ...clientCredentials, lifetime: 'PT1S' })

  expect(await readAll(connector, context().ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges).toHaveLength(2)
})

test('an expiry time in the response decides when the token is exchanged again, as a lifetime does', async () => {
  provider.lifetimeSeconds = 1
  provider.expiryAsTime = true
  provider.firstPageDelayMs = 600
  const connector = build({ ...clientCredentials, expiresAt: 'expires_at' })

  expect(await readAll(connector, context().ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges).toHaveLength(2)
  expect(provider.calls.map((call) => call.status)).toEqual([200, 200, 200])
})

test("a password grant sends the user's credentials, and the client's as HTTP Basic when the spec asks", async () => {
  const connector = build(
    {
      credentials: {
        type: 'password',
        username: '{{ config.username }}',
        password: '{{ secrets.password }}',
        clientId: '{{ config.client_id }}',
        clientSecret: '{{ secrets.client_secret }}',
        clientAuth: 'basic',
      },
      body: { scope: 'read' },
    },
    [
      { key: 'username', label: 'Username', type: 'string' },
      { key: 'password', label: 'Password', type: 'secret' },
    ],
  )
  const { ctx } = context({ password: 'pw-1' })
  ctx.config.username = 'ada'

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges).toEqual([
    {
      fields: { grant_type: 'password', username: 'ada', password: 'pw-1', scope: 'read' },
      authorization: `Basic ${btoa('app-1:shh-client')}`,
    },
  ])
})

test('a client sent as HTTP Basic has its id and secret form-encoded before base64, as OAuth asks', async () => {
  const connector = build({ credentials: { ...clientCredentials.credentials, clientAuth: 'basic' } })
  const { ctx } = context({ client_secret: 's€cret pw' })
  ctx.config.client_id = 'app:1'

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges[0]!.authorization).toBe(`Basic ${btoa('app%3A1:s%E2%82%ACcret+pw')}`)
})

const refreshToken = {
  credentials: {
    type: 'refresh_token',
    clientId: '{{ config.client_id }}',
    clientSecret: '{{ secrets.client_secret }}',
    refreshToken: 'refresh_token',
  },
}
const refreshField = [{ key: 'refresh_token', label: 'Refresh token', type: 'secret' as const }]

test('a refresh token the provider rotates is handed to the runtime to save, and the next exchange sends it', async () => {
  provider.rotate = true
  provider.lifetimeSeconds = 1
  provider.firstPageDelayMs = 600
  const connector = build(refreshToken, refreshField)
  const { ctx, replaced } = context({ refresh_token: 'refresh-1' })

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges.map((exchange) => exchange.fields)).toEqual([
    {
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: 'app-1',
      client_secret: 'shh-client',
    },
    {
      grant_type: 'refresh_token',
      refresh_token: 'refresh-2',
      client_id: 'app-1',
      client_secret: 'shh-client',
    },
  ])
  expect(replaced).toEqual([
    ['refresh_token', 'refresh-2'],
    ['refresh_token', 'refresh-3'],
  ])
})

test("a rotated refresh token leaves the context's secrets, which are the runtime's, as they were", async () => {
  provider.rotate = true
  const connector = build(refreshToken, refreshField)
  const { ctx, replaced } = context({ refresh_token: 'refresh-1' })

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(replaced).toEqual([['refresh_token', 'refresh-2']])
  expect(ctx.secrets.refresh_token).toBe('refresh-1')
})

test('a refresh token that was never entered fails the read naming the setting to fill in, sending nothing', async () => {
  const connector = build(refreshToken, refreshField)

  const error = await readAll(connector, context().ctx).catch((e: Error) => e)

  expect((error as Error).message).toBe(
    'auth: the refresh token setting "refresh_token" is empty; authorize the OAuth client and enter its refresh ' +
      "token in the source's settings",
  )
  expect(provider.exchanges).toEqual([])
})

test('a sync killed after the provider rotated the refresh token resumes with the one saved before the kill', async () => {
  provider.rotate = true
  const changes: Partial<StreamInput> = {
    path: '/changes',
    schema: {
      type: 'object',
      properties: { id: { type: 'integer' }, updated: { type: 'string', format: 'date-time' } },
    },
    pagination: { type: 'page', param: 'page' },
    incremental: { cursorField: 'updated', param: 'since', order: 'asc' },
  }
  const connector = build(refreshToken, refreshField, changes)
  const first = context({ refresh_token: 'refresh-1' })

  const killed = await readFrom(connector, first.ctx, undefined, 1)
  expect(killed.ids).toEqual([1, 2])
  expect(first.replaced).toEqual([['refresh_token', 'refresh-2']])

  const second = context({ refresh_token: first.replaced[0]![1] })
  const resumed = await readFrom(connector, second.ctx, killed.saved)
  expect(resumed.ids).toEqual([1, 2, 3, 4])
  expect(provider.exchanges.map((exchange) => exchange.fields.refresh_token)).toEqual([
    'refresh-1',
    'refresh-2',
  ])
  expect(second.replaced).toEqual([['refresh_token', 'refresh-3']])
  expect(provider.calls.every((call) => call.status === 200)).toBe(true)
})

test('a refresh response without a new refresh token keeps the stored one', async () => {
  const connector = build(refreshToken, refreshField)
  const { ctx, replaced } = context({ refresh_token: 'refresh-1' })

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(replaced).toEqual([])
})

test('a token the API refuses mid-sync is exchanged again once, and the page is sent again with the new one', async () => {
  provider.revokeAfter = 1
  const connector = build(clientCredentials)

  expect(await readAll(connector, context().ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges).toHaveLength(2)
  expect(provider.calls).toEqual([
    { authorization: 'Bearer access-1', status: 200 },
    { authorization: 'Bearer access-1', status: 401 },
    { authorization: 'Bearer access-2', status: 200 },
    { authorization: 'Bearer access-2', status: 200 },
  ])
})

test('an API that refuses the new token too fails the read with its 401, after one new token', async () => {
  provider.refuseAll = true
  const connector = build(clientCredentials)

  const error = await readAll(connector, context().ctx).catch((e: Error) => e)

  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain('HTTP 401')
  expect(provider.exchanges).toHaveLength(2)
  expect(provider.calls).toHaveLength(2)
})

test('requests sent at once without a token wait for one exchange', async () => {
  const connector = build(clientCredentials)
  const { ctx } = context()

  const reads = await Promise.all([readAll(connector, ctx), readAll(connector, ctx)])

  expect(reads).toEqual([
    [1, 2, 3, 4],
    [1, 2, 3, 4],
  ])
  expect(provider.exchanges).toHaveLength(1)
})

test('a 401 for a token a newer one already replaced keeps the newer one', async () => {
  provider.refuseFirstTokenTwiceTheSecondLate = true
  const connector = build(clientCredentials)
  const { ctx } = context()

  const reads = await Promise.all([readAll(connector, ctx), readAll(connector, ctx)])

  expect(reads).toEqual([
    [1, 2, 3, 4],
    [1, 2, 3, 4],
  ])
  expect(provider.exchanges).toHaveLength(2)
  expect(provider.calls.filter((call) => call.status === 401)).toHaveLength(2)
})

test('a sync stopped during the token request ends stopped, not as an auth failure', async () => {
  const stop = new AbortController()
  const stopped = new Error('the sync was stopped')
  provider.tokenRequested = () => stop.abort(stopped)
  const connector = build(clientCredentials)
  const ctx = { ...context().ctx, signal: stop.signal }

  const error = await readAll(connector, ctx).catch((e: unknown) => e)

  expect(error).toBe(stopped)
  expect(provider.calls).toEqual([])
})

test("a stream's own authorization header never replaces the exchanged token", async () => {
  const connector = build(clientCredentials, [], { headers: { authorization: 'Bearer from-the-stream' } })
  const { ctx } = context()

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.calls.map((call) => call.authorization)).toEqual([
    'Bearer access-1',
    'Bearer access-1',
    'Bearer access-1',
  ])
})

test("a stream's Authorization header in another case never goes out beside the exchanged token", async () => {
  const connector = build(clientCredentials, [], { headers: { Authorization: 'Bearer from-the-stream' } })
  const { ctx } = context()

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.calls.map((call) => call.authorization)).toEqual([
    'Bearer access-1',
    'Bearer access-1',
    'Bearer access-1',
  ])
})

test("the client's HTTP Basic replaces a token request header of the same name in another case", async () => {
  const connector = build({
    credentials: { ...clientCredentials.credentials, clientAuth: 'basic' },
    headers: { Authorization: 'Basic from-the-spec' },
  })
  const { ctx } = context()

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges[0]!.authorization).toBe(`Basic ${btoa('app-1:shh-client')}`)
})

test('a login request swaps an API key for a session token, sent in a header of its own', async () => {
  const connector = build(
    {
      url: `${base}/login`,
      in: 'json',
      credentials: { type: 'login' },
      body: { apiKey: '{{ secrets.api_key }}' },
      token: 'data.session',
      attach: { type: 'header', name: 'X-Session', prefix: 'Token ' },
    },
    [{ key: 'api_key', label: 'API key', type: 'secret' }],
  )
  const { ctx, obtained } = context({ api_key: 'key-1' })

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.exchanges.map((exchange) => exchange.fields)).toEqual([{ apiKey: 'key-1' }])
  expect(provider.calls.map((call) => call.status)).toEqual([200, 200, 200])
  expect(obtained).toEqual(['session-1'])
})

test("a refused exchange fails the read with the endpoint's answer, every secret in it masked", async () => {
  const connector = build(
    {
      url: `${base}/login`,
      in: 'json',
      credentials: { type: 'login' },
      body: { apiKey: '{{ secrets.api_key }}' },
    },
    [{ key: 'api_key', label: 'API key', type: 'secret' }],
  )
  const { ctx } = context({ api_key: 'wrong-key-123' })

  const error = await readAll(connector, ctx).catch((e: Error) => e)

  expect((error as Error).message).toContain('auth: the token endpoint refused the credentials (HTTP 403')
  expect((error as Error).message).toContain('unknown key ***')
  expect((error as Error).message).not.toContain('wrong-key-123')
  expect(provider.calls).toEqual([])
})

function problems(auth: Record<string, unknown>) {
  const parsed = parseConnectorSpec({
    id: 'provider',
    name: 'Provider',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [
      { key: 'client_id', label: 'Client id', type: 'string' },
      { key: 'client_secret', label: 'Client secret', type: 'secret' },
    ],
    auth: { type: 'token_exchange', url: 'https://api.example.com/oauth/token', ...auth },
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  return 'problems' in parsed ? parsed.problems.map((p) => `${p.path.join('.')}: ${p.message}`) : []
}

test("the refresh token's secret is one of the settings the spec reads, though no template names it", () => {
  const parsed = parseConnectorSpec({
    id: 'provider',
    name: 'Provider',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [
      { key: 'client_id', label: 'Client id', type: 'string' },
      { key: 'client_secret', label: 'Client secret', type: 'secret' },
      ...refreshField,
    ],
    auth: { type: 'token_exchange', url: 'https://api.example.com/oauth/token', ...refreshToken },
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  expect([...parsed.facts.configKeys].sort()).toEqual(['client_id', 'client_secret', 'refresh_token'])
})

test('a token exchange spec is refused for a token host outside hosts, a refresh token that is no secret, or a bad template', () => {
  expect(problems(clientCredentials)).toEqual([])
  expect(problems({ ...clientCredentials, url: 'https://login.example.org/token' })).toEqual([
    'hosts: hosts must include the token endpoint host "login.example.org"',
  ])
  expect(
    problems({ ...refreshToken, credentials: { ...refreshToken.credentials, refreshToken: 'client_id' } }),
  ).toEqual([
    'auth.credentials.refreshToken: "client_id" must be a secret config field, which holds the refresh token',
  ])
  expect(problems({ ...clientCredentials, body: { scope: '{{ config.scope }}' } })).toEqual([
    'auth.body.scope: "{{ config.scope }}" uses config.scope, which isn\'t in config',
  ])
})
