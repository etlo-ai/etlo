import { expect, test } from 'bun:test'
import { parseConnectorSpec } from './interpreter.ts'
import { SpecRequests } from './request-builder.ts'
import { connectorSpecSchema } from './spec.ts'

test("a stream's header overrides the connector's, and auth overrides both", async () => {
  const parsed = parseConnectorSpec({
    id: 'tool',
    name: 'Tool',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [{ key: 'token', label: 'Token', type: 'secret' }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    headers: { 'x-api-version': '1', 'x-client': 'etlo', authorization: 'Bearer from-the-connector' },
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        headers: { 'x-api-version': '2', authorization: 'Bearer from-the-stream' },
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))

  const built = await new SpecRequests(parsed.spec).build(
    { config: {}, secrets: { token: 'tok-1' } },
    parsed.spec.streams[0]!,
  )

  expect(built.headers).toEqual({
    accept: 'application/json',
    'x-api-version': '2',
    'x-client': 'etlo',
    authorization: 'Bearer tok-1',
  })
})

test("auth replaces a spec's own Authorization header whatever its case, and a stream's header the connector's", async () => {
  const parsed = parseConnectorSpec({
    id: 'tool',
    name: 'Tool',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [{ key: 'token', label: 'Token', type: 'secret' }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    headers: { Authorization: 'Bearer from-the-connector', 'X-Api-Version': '1', Accept: 'text/csv' },
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        headers: { 'x-api-version': '2' },
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))

  const built = await new SpecRequests(parsed.spec).build(
    { config: {}, secrets: { token: 'tok-1' } },
    parsed.spec.streams[0]!,
  )
  const sent = new Headers(built.headers)

  expect([sent.get('authorization'), sent.get('x-api-version'), sent.get('accept')]).toEqual([
    'Bearer tok-1',
    '2',
    'text/csv',
  ])
})

test("a header auth replaces the connector's header of the same name in another case, on every page", async () => {
  const spec = specWithAuth(
    { type: 'header', name: 'X-Api-Key', value: '{{ secrets.api_key }}' },
    [API_KEY],
    { headers: { 'x-api-key': 'from-the-stream' } },
  )
  const values = { config: {}, secrets: { api_key: 'key-1' } }
  const requests = new SpecRequests(spec)

  const first = await requests.build(values, spec.streams[0]!)
  const later = await requests.later(values, first.request, first.headers)

  expect(new Headers(first.headers).get('x-api-key')).toBe('key-1')
  expect(new Headers(later.headers).get('x-api-key')).toBe('key-1')
})

function specWithAuth(auth: Record<string, unknown>, config: Record<string, unknown>[], stream = {}) {
  const parsed = parseConnectorSpec({
    id: 'tool',
    name: 'Tool',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config,
    auth,
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
        ...stream,
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return parsed.spec
}

const API_KEY = { key: 'api_key', label: 'API key', type: 'secret', required: true }
const APP_KEY = { key: 'app_key', label: 'Application key', type: 'secret', required: true }

test('auth sends its extra headers and params beside the credential on every request', async () => {
  const spec = specWithAuth(
    {
      type: 'header',
      name: 'DD-API-KEY',
      value: '{{ secrets.api_key }}',
      extra: { headers: { 'DD-APPLICATION-KEY': '{{ secrets.app_key }}' }, params: { site: 'eu' } },
    },
    [API_KEY, APP_KEY],
  )

  const built = await new SpecRequests(spec).build(
    { config: {}, secrets: { api_key: 'key-1', app_key: 'app-1' } },
    spec.streams[0]!,
  )

  expect(built.headers).toEqual({
    accept: 'application/json',
    'DD-APPLICATION-KEY': 'app-1',
    'DD-API-KEY': 'key-1',
  })
  expect(built.request.url.searchParams.get('site')).toBe('eu')
})

const OPTIONAL_KEY = { key: 'api_key', label: 'API key', type: 'secret' }

test('header and query auth send nothing while an optional key is left empty', async () => {
  const header = specWithAuth(
    { type: 'header', name: 'Authorization', value: 'Bearer {{ secrets.api_key }}' },
    [OPTIONAL_KEY],
  )
  const query = specWithAuth({ type: 'query', name: 'key', value: '{{ secrets.api_key }}' }, [OPTIONAL_KEY])
  const unset = { config: {}, secrets: {} }

  const fromHeader = await new SpecRequests(header).build(unset, header.streams[0]!)
  const fromQuery = await new SpecRequests(query).build(unset, query.streams[0]!)

  expect(fromHeader.headers).toEqual({ accept: 'application/json' })
  expect(fromQuery.request.url.search).toBe('')
})

test('an auth header whose expression comes out empty is not sent', async () => {
  const spec = specWithAuth(
    {
      type: 'header',
      name: 'Authorization',
      value: '{{ secrets.api_key ? ("Bearer " & secrets.api_key) : "" }}',
    },
    [OPTIONAL_KEY],
  )

  const built = await new SpecRequests(spec).build({ config: {}, secrets: {} }, spec.streams[0]!)

  expect(built.headers).toEqual({ accept: 'application/json' })
})

test('an extra header or param that reads an optional setting left empty is not sent', async () => {
  const spec = specWithAuth(
    {
      type: 'bearer',
      token: '{{ secrets.api_key }}',
      extra: {
        headers: { 'X-Account': '{{ secrets.account }}' },
        params: { account: '{{ secrets.account }}' },
      },
    },
    [API_KEY, { key: 'account', label: 'Account token', type: 'secret' }],
  )

  const built = await new SpecRequests(spec).build(
    { config: {}, secrets: { api_key: 'k' } },
    spec.streams[0]!,
  )

  expect(built.headers).toEqual({ accept: 'application/json', authorization: 'Bearer k' })
  expect(built.request.url.search).toBe('')
})

test('a required key left empty still fails the request, naming the setting', async () => {
  const spec = specWithAuth({ type: 'query', name: 'key', value: '{{ secrets.api_key }}' }, [API_KEY])

  const built = new SpecRequests(spec).build({ config: {}, secrets: {} }, spec.streams[0]!)

  expect(built).rejects.toThrow('auth.value: Missing secrets.api_key')
})

test("auth's extra body fields join the JSON body of a request that sends one, and only such a request", async () => {
  const auth = {
    type: 'none',
    extra: { body: { secret: '{{ secrets.api_key }}', client_id: '{{ config.client_id }}' } },
  }
  const config = [API_KEY, { key: 'client_id', label: 'Client id', type: 'string', required: true }]
  const post = specWithAuth(auth, config, { method: 'POST', body: { count: 100, secret: 'from-the-stream' } })
  const get = specWithAuth(auth, config)
  const values = { config: { client_id: 'c-1' }, secrets: { api_key: 'k' } }

  const posted = await new SpecRequests(post).build(values, post.streams[0]!)
  const got = await new SpecRequests(get).build(values, get.streams[0]!)

  expect(posted.request.body).toEqual({ count: 100, secret: 'k', client_id: 'c-1' })
  expect(got.request.body).toBeUndefined()
})

const WHOLE_INPUT_READS = [
  '{{ $string($) }}',
  "{{ $string($lookup($, 'secrets')) }}",
  '{{ $string($each($, function($v){$v})) }}',
  '{{ $string($$) }}',
  "{{ $eval('$string(secrets)') }}",
]

test('a template outside auth is handed no secrets, however it reads the input', async () => {
  const sent = WHOLE_INPUT_READS.map((text, i) => [`q${i}`, text])
  const spec = connectorSpecSchema.parse({
    id: 'tool',
    name: 'Tool',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [API_KEY],
    auth: { type: 'header', name: 'X-Key', value: '{{ secrets.api_key }}' },
    headers: Object.fromEntries(sent.map(([key, text]) => [`x-connector-${key}`, text])),
    streams: [
      {
        name: 'items',
        path: `/items/{{ $string($) }}`,
        method: 'POST',
        params: Object.fromEntries(sent),
        headers: Object.fromEntries(sent.map(([key, text]) => [`x-${key}`, text])),
        body: Object.fromEntries(sent),
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })

  const built = await new SpecRequests(spec).build(
    { config: {}, secrets: { api_key: 'the-secret-key' } },
    spec.streams[0]!,
  )

  const { 'X-Key': credential, ...headers } = built.headers
  expect(credential).toBe('the-secret-key')
  const request = JSON.stringify({ url: built.request.url.toString(), headers, body: built.request.body })
  expect(request).not.toContain('the-secret-key')
})
