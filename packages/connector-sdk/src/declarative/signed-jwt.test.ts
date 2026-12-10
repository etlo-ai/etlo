import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { generateKeyPairSync, verify, type KeyObject } from 'node:crypto'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type ConnectorContext, type ReadMessage } from '../connector.ts'

interface ReceivedJwt {
  header: Record<string, unknown>
  claims: Record<string, unknown>
  verified: boolean
}

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const pkcs8 = (key: KeyObject) => key.export({ type: 'pkcs8', format: 'pem' }).toString()

function decode(jwt: string, algorithm: 'RS256' | 'ES256'): ReceivedJwt {
  const [header = '', claims = '', signature = ''] = jwt.split('.')
  const json = (part: string) =>
    JSON.parse(Buffer.from(part, 'base64url').toString()) as Record<string, unknown>
  const signed = Buffer.from(`${header}.${claims}`)
  const bytes = Buffer.from(signature, 'base64url')
  const verified =
    algorithm === 'RS256'
      ? verify('sha256', signed, rsa.publicKey, bytes)
      : verify('sha256', signed, { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, bytes)
  return { header: json(header), claims: json(claims), verified }
}

class Provider {
  assertions: (ReceivedJwt & { grantType: string | null })[] = []
  calls: { token: string; jwt: ReceivedJwt | null; status: number }[] = []
  firstPageAdvanceMs = 0
  refuseQuoting = false
  private issued = 0

  reset() {
    Object.assign(this, new Provider())
  }

  async token(request: Request) {
    const form = new URLSearchParams(await request.text())
    const received = decode(form.get('assertion') ?? '', 'RS256')
    this.assertions.push({ ...received, grantType: form.get('grant_type') })
    if (this.refuseQuoting) {
      const quoted = `assertion ${form.get('assertion')} for ${String(received.claims.iss)}`
      return Response.json(
        { error: 'invalid_grant', error_description: `${quoted} is invalid` },
        { status: 400 },
      )
    }
    if (!received.verified) return Response.json({ error: 'invalid_grant' }, { status: 400 })
    return Response.json({ access_token: `access-${++this.issued}`, expires_in: 3599, token_type: 'Bearer' })
  }

  async api(request: Request) {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
    const jwt = token.startsWith('access-') ? null : decode(token, 'ES256')
    const expiry = Number(jwt?.claims.exp) * 1000
    const live = jwt === null ? token !== '' : jwt.verified && expiry > Date.now()
    this.calls.push({ token, jwt, status: live ? 200 : 401 })
    if (!live) return Response.json({ error: 'NOT_AUTHORIZED' }, { status: 401 })
    const page = Number(new URL(request.url).searchParams.get('page') ?? 1)
    if (page === 1 && this.firstPageAdvanceMs > 0) {
      setSystemTime(new Date(Date.now() + this.firstPageAdvanceMs))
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
      if (new URL(request.url).pathname === '/token') return provider.token(request)
      return provider.api(request)
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
afterEach(() => setSystemTime())
beforeEach(() => provider.reset())

function build(auth: Record<string, unknown>, config: ConnectorSpecInput['config']) {
  const parsed = parseConnectorSpec({
    id: 'provider',
    name: 'Provider',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    config,
    auth,
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
        pagination: { type: 'page', param: 'page', size: 2 },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

function context(config: Record<string, unknown>, secrets: Record<string, string>) {
  const obtained: string[] = []
  const ctx: ConnectorContext = {
    config,
    secrets: { ...secrets },
    fetch: globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
    credentialObtained: (value) => {
      obtained.push(value)
      ctx.secrets[`obtained:${obtained.length}`] = value
    },
  }
  return { ctx, obtained }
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

const serviceAccountKey = () =>
  JSON.stringify({
    type: 'service_account',
    project_id: 'acme',
    private_key_id: 'key-id-1',
    private_key: pkcs8(rsa.privateKey),
    client_email: 'reader@acme.iam.gserviceaccount.com',
    token_uri: `${base}/token`,
  })

const keyFile = '$parseJson(secrets.service_account)'
const serviceAccount = () => ({
  type: 'token_exchange',
  url: `${base}/token`,
  credentials: {
    type: 'jwt_bearer',
    algorithm: 'RS256',
    key: `{{ ${keyFile}.private_key }}`,
    header: { kid: `{{ ${keyFile}.private_key_id }}` },
    claims: {
      iss: `{{ ${keyFile}.client_email }}`,
      scope: 'https://www.googleapis.com/auth/analytics.readonly',
      aud: `{{ ${keyFile}.token_uri }}`,
    },
  },
})
const serviceAccountField = [
  { key: 'service_account', label: 'Service account key (JSON)', type: 'secret' as const },
]

test('a service account key file signs a JWT assertion that is exchanged for the token every page carries', async () => {
  const connector = build(serviceAccount(), serviceAccountField)
  const { ctx, obtained } = context({}, { service_account: serviceAccountKey() })
  const before = Math.floor(Date.now() / 1000)

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  const [assertion] = provider.assertions
  expect(provider.assertions).toHaveLength(1)
  expect(assertion!.verified).toBe(true)
  expect(assertion!.grantType).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
  expect(assertion!.header).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'key-id-1' })
  const { iat, exp, ...claims } = assertion!.claims
  expect(claims).toEqual({
    iss: 'reader@acme.iam.gserviceaccount.com',
    scope: 'https://www.googleapis.com/auth/analytics.readonly',
    aud: `${base}/token`,
  })
  expect(iat).toBeGreaterThanOrEqual(before)
  expect(exp).toBe((iat as number) + 3600)
  expect(provider.calls.map((call) => [call.token, call.status])).toEqual([
    ['access-1', 200],
    ['access-1', 200],
    ['access-1', 200],
  ])
  expect(obtained).toContain('access-1')
})

const apiKeyFields: ConnectorSpecInput['config'] = [
  { key: 'issuer_id', label: 'Issuer id', type: 'string' },
  { key: 'key_id', label: 'Key id', type: 'string' },
  { key: 'private_key', label: 'Private key (.p8)', type: 'secret' },
]
const apiKey = (lifetime: string) => ({
  type: 'jwt',
  algorithm: 'ES256',
  key: '{{ secrets.private_key }}',
  header: { kid: '{{ config.key_id }}' },
  claims: { iss: '{{ config.issuer_id }}', aud: 'appstoreconnect-v1' },
  lifetime,
})
const apiKeyContext = () =>
  context({ issuer_id: 'issuer-1', key_id: 'KEY123' }, { private_key: pkcs8(ec.privateKey) })

test('a signed JWT auth sends the JWT it signs as the bearer token, with no token endpoint', async () => {
  const connector = build(apiKey('PT20M'), apiKeyFields)
  const { ctx, obtained } = apiKeyContext()

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.assertions).toEqual([])
  expect(provider.calls.map((call) => call.status)).toEqual([200, 200, 200])
  const tokens = new Set(provider.calls.map((call) => call.token))
  expect(tokens.size).toBe(1)
  const jwt = provider.calls[0]!.jwt!
  expect(jwt.verified).toBe(true)
  expect(jwt.header).toEqual({ alg: 'ES256', typ: 'JWT', kid: 'KEY123' })
  expect(jwt.claims).toMatchObject({ iss: 'issuer-1', aud: 'appstoreconnect-v1' })
  expect(Number(jwt.claims.exp) - Number(jwt.claims.iat)).toBe(20 * 60)
  expect(obtained).toContain(provider.calls[0]!.token)
})

test('a signed JWT close to its expiry is signed again before the next request, which the API never refuses', async () => {
  provider.firstPageAdvanceMs = 1200
  const connector = build(apiKey('PT2S'), apiKeyFields)

  expect(await readAll(connector, apiKeyContext().ctx)).toEqual([1, 2, 3, 4])

  expect(provider.calls.map((call) => call.status)).toEqual([200, 200, 200])
  expect(provider.calls[1]!.token).not.toBe(provider.calls[0]!.token)
  expect(provider.calls[2]!.token).toBe(provider.calls[1]!.token)
})

test('a key pasted with its line breaks written as \\n signs', async () => {
  const connector = build(apiKey('PT20M'), apiKeyFields)
  const pasted = pkcs8(ec.privateKey).replaceAll('\n', '\\n')
  const { ctx } = context({ issuer_id: 'issuer-1', key_id: 'KEY123' }, { private_key: pasted })

  expect(await readAll(connector, ctx)).toEqual([1, 2, 3, 4])

  expect(provider.calls[0]!.jwt!.verified).toBe(true)
})

async function readError(connector: ReturnType<typeof build>, ctx: ConnectorContext) {
  const error = await readAll(connector, ctx).then(
    () => new Error('the read succeeded'),
    (e: Error) => e,
  )
  return error.message
}

const keyLines = (pem: string) =>
  pem.split('\n').filter((line) => line.length > 20 && !line.startsWith('-----'))

test('a private key that is not PKCS#8 PEM fails the read with what is wrong with its form, never its text', async () => {
  const pkcs1 = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
  const notAKey = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC-not-a-key'
  const cases = [
    { key: pkcs1, message: 'not an unencrypted PKCS#8 key (BEGIN PRIVATE KEY)' },
    { key: notAKey, message: 'is not PEM text that begins with -----BEGIN PRIVATE KEY-----' },
    { key: pkcs8(rsa.privateKey), message: "the private key isn't a P-256 EC key, which ES256 signs with" },
  ]
  for (const { key, message } of cases) {
    const connector = build(apiKey('PT20M'), apiKeyFields)
    const { ctx } = context({ issuer_id: 'issuer-1', key_id: 'KEY123' }, { private_key: key })

    const error = await readError(connector, ctx)

    expect(error).toContain(message)
    expect(error).not.toContain(notAKey)
    for (const line of keyLines(key)) expect(error).not.toContain(line)
  }
  expect(provider.calls).toEqual([])
})

test('a claim that fails on a value read out of a JSON key file fails the read without that value', async () => {
  const quotingTheValueTheyFailOn = [
    `-(${keyFile}.private_key)`,
    `$toMillis(${keyFile}.private_key)`,
    `-${keyFile}`,
  ]
  for (const expression of quotingTheValueTheyFailOn) {
    const auth = serviceAccount()
    auth.credentials.claims.iss = `{{ ${expression} }}`
    const connector = build(auth, serviceAccountField)
    const { ctx } = context({}, { service_account: serviceAccountKey() })

    const error = await readError(connector, ctx)

    expect(error).toContain('auth.credentials.claims.iss')
    for (const line of keyLines(pkcs8(rsa.privateKey))) expect(error).not.toContain(line)
  }
  expect(provider.assertions).toEqual([])
})

test('a refused assertion fails the read without the assertion it quotes back', async () => {
  provider.refuseQuoting = true
  const connector = build(serviceAccount(), serviceAccountField)
  const { ctx } = context({}, { service_account: serviceAccountKey() })

  const error = await readError(connector, ctx)

  expect(error).toContain('the token endpoint refused the credentials (HTTP 400')
  expect(error).toContain('assertion *** for reader@acme.iam.gserviceaccount.com is invalid')
  expect(provider.calls).toEqual([])
})

test('a key file that is not JSON fails the read without quoting it', async () => {
  const connector = build(serviceAccount(), serviceAccountField)
  const { ctx } = context(
    {},
    { service_account: '{"private_key": "-----BEGIN PRIVATE KEY-----\nMIIEvQ-truncated' },
  )

  const error = await readError(connector, ctx)

  expect(error).toContain("$parseJson: the text isn't valid JSON")
  expect(error).not.toContain('MIIEvQ-truncated')
})

test('a spec is refused for a private key that no secret holds, which nothing would mask, or claims that set iat or exp', () => {
  const problems = (auth: Record<string, unknown>) => {
    const parsed = parseConnectorSpec({
      id: 'provider',
      name: 'Provider',
      hosts: ['api.example.com'],
      baseUrl: 'https://api.example.com',
      config: apiKeyFields,
      auth,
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

  expect(problems(apiKey('PT20M'))).toEqual([])
  expect(problems({ ...apiKey('PT20M'), key: '{{ config.key_id }}' })).toEqual([
    'auth.key: the private key must come from a secret setting, e.g. "{{ secrets.private_key }}"',
  ])
  expect(problems({ ...apiKey('PT20M'), claims: { iss: 'x', exp: 1 } })).toEqual([
    'auth.claims.exp: exp is set from the signing time and lifetime; leave it out',
  ])
  expect(problems({ ...apiKey('PT20M'), header: { kid: '{{ config.kid }}' } })).toEqual([
    'auth.header.kid: "{{ config.kid }}" uses config.kid, which isn\'t in config',
  ])
  const exchange = { type: 'token_exchange', url: 'https://api.example.com/token' }
  const jwtBearer = { ...apiKey('PT1H'), type: 'jwt_bearer', key: 'inline' }
  expect(problems({ ...exchange, credentials: jwtBearer })).toEqual([
    'auth.credentials.key: the private key must come from a secret setting, e.g. "{{ secrets.private_key }}"',
  ])
})
