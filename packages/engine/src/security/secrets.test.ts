import { afterEach, describe, expect, test } from 'bun:test'
import { defineConnector, HttpError, type StreamSchema } from '@etlo/connector-sdk'
import {
  cleanup,
  inProcess,
  metaOf,
  onceForAllTests,
  openTestEngine,
  owner,
  recordingLogger,
  saveSourceSecrets,
  streamRecordsOf,
  syncToEnd,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer, keyApi } from './fixtures.ts'

afterEach(cleanup)

const openEngine = (options: Parameters<typeof openTestEngine>[0] = {}) =>
  openTestEngine({ blank: true, ...options })
const sharedRefusalEngine = onceForAllTests(() => openEngine({ allowPrivateNetwork: true }))

describe('secrets stay out of errors', () => {
  test('HttpError messages drop the query string and fragment', () => {
    const error = new HttpError(
      401,
      'nope',
      'https://user:pw@api.example.com/items?api_key=SECRET#token=SECRET',
    )
    expect(error.message).toBe('HTTP 401 from https://api.example.com/items: nope')
  })

  test('an API key in the URL is not in check or sync errors, the log, events or the overview', async () => {
    const secret = 'SUPERSECRETKEY123'
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const { spec } = keyApi('the-right-key')
    await engine.saveConnector(owner, spec())

    const created = await engine
      .createSource(owner, { name: 'Keyed', connector: 'keyed', config: { key: secret } })
      .catch((e: Error) => e)
    expect(created).toBeInstanceOf(Error)
    expect((created as Error).message).toContain('HTTP 401')
    expect((created as Error).message).not.toContain(secret)

    const events: string[] = []
    engine.on((event) => events.push(JSON.stringify(event)))
    await workspaceOf(engine).saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', {
      key: secret,
    })
    const outcome = await engine.sync(owner, 'keyed')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('invalid api_key ***')
    expect(lines.some((line) => line.level === 'debug' && line.message.startsWith('[keyed] GET '))).toBe(true)

    const stored = metaOf(engine).syncRuns.latestRuns()
    const overview = await engine.overview(owner)
    for (const text of [
      outcome.error!,
      JSON.stringify(stored),
      JSON.stringify(overview),
      ...lines.map((line) => line.message),
      ...events,
    ]) {
      expect(text).not.toContain(secret)
    }
  })

  test('an expression that tries I/O, quotes a secret or exceeds its caps fails the sync without the secret', async () => {
    const secret = 'SUPERSECRETKEY123'
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const hits: string[] = []
    const server = localServer((request) => {
      hits.push(request.url)
      return Response.json([{ id: 1 }])
    })
    const expressions = {
      fetch: `$httpGet('http://127.0.0.1:${server.port}/leak?key=' & secrets.key)`,
      cast: '$number(secrets.key)',
      steps: '($f := function($n) { $f($n + 1) }; $f(0))',
      items: '$count([1..1000000])',
      padding: '$pad(secrets.key, 1000000000)',
      doubling: '$reduce([1..40], function($text, $n) { $text & $text }, secrets.key)',
    }
    for (const [id, expression] of Object.entries(expressions)) {
      await engine.saveConnector(owner, {
        id,
        name: id,
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        config: [{ key: 'key', label: 'API key', type: 'secret', required: true }],
        auth: {
          type: 'query',
          name: 'key',
          value: '{{ secrets.key }}',
          extra: { params: { q: `{{ ${expression} }}` } },
        },
        streams: [
          {
            name: 'items',
            path: '/items',
            primaryKey: ['id'],
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
          },
        ],
      })
      await workspaceOf(engine).saveSource({ id, name: id, connector: id, config: {} })
      await saveSourceSecrets(engine, id, { key: secret })
      const outcome = await engine.sync(owner, id)
      expect(outcome.status).toBe('failed')
      expect(outcome.error).toContain('auth.extra.params.q')
      expect(outcome.error).not.toContain(secret)
    }
    expect(hits).toEqual([])
    const stored = metaOf(engine).syncRuns.latestRuns()
    for (const text of [JSON.stringify(stored), ...lines.map((line) => line.message)]) {
      expect(text).not.toContain(secret)
    }
  })

  test('a computed field or filter that fails on a record the API echoed the key into fails the sync without the secret', async () => {
    const secret = 'SUPERSECRETKEY123'
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const server = localServer((request) => {
      const key = new URL(request.url).searchParams.get('key')
      return Response.json([{ id: 1, name: key }])
    })
    const sites = {
      computed: { computed: { label: '{{ $number(record.name) }}' } },
      filter: { filter: '{{ $number(record.name) > 0 }}' },
    }
    for (const [id, site] of Object.entries(sites)) {
      await engine.saveConnector(owner, {
        id,
        name: id,
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        config: [{ key: 'key', label: 'API key', type: 'secret', required: true }],
        auth: queryKey,
        streams: [
          {
            name: 'items',
            path: '/items',
            primaryKey: ['id'],
            schema: { type: 'object', properties: { id: { type: 'integer' }, label: { type: 'number' } } },
            ...site,
          },
        ],
      })
      await workspaceOf(engine).saveSource({ id, name: id, connector: id, config: {} })
      await saveSourceSecrets(engine, id, { key: secret })
      const outcome = await engine.sync(owner, id)
      expect(outcome.status).toBe('failed')
      expect(outcome.error).toContain(`streams.items.${id === 'computed' ? 'computed.label' : 'filter'}`)
      expect(outcome.error).not.toContain(secret)
    }
    const stored = metaOf(engine).syncRuns.latestRuns()
    for (const text of [JSON.stringify(stored), ...lines.map((line) => line.message)]) {
      expect(text).not.toContain(secret)
    }
  })

  test('a records hook that reads secrets by name, or by a name built at runtime, is refused before anything runs', async () => {
    const engine = await sharedRefusalEngine()
    const named = await engine.saveConnector(
      owner,
      echoingKeySpec('named', 'http://127.0.0.1', "{{ response.items.{ 'id': id, 'key': $$.secrets.key } }}"),
    )
    expect(named.result).toEqual({
      saved: false,
      errors: [expect.stringContaining("reads secrets, which a records expression can't")],
    })
    const built = await engine.saveConnector(
      owner,
      echoingKeySpec(
        'built',
        'http://127.0.0.1',
        "{{ $number($string([$lookup($$, 'sec' & 'rets'), response])) }}",
      ),
    )
    expect(built.result).toEqual({
      saved: false,
      errors: [expect.stringContaining('reads the whole input with $ or $$, secrets with it')],
    })
  })

  test.each([
    {
      id: 'cast',
      does: 'quotes the response the API echoed the key into',
      records: '{{ $number($string(response)) }}',
      says: 'cast value to a number: "{\\"items\\":[{\\"id\\":1,\\"echo\\":\\"***\\"}]}"',
    },
    {
      id: 'steps',
      does: 'is written to exceed its steps cap',
      records: '{{ $sum([1..99999].$sum([1..8].($ * 2))) ? [] }}',
      says: 'a records expression may',
    },
    {
      id: 'items',
      does: 'is written to exceed its items cap',
      records: '{{ $count([1..200000]) ? [] }}',
      says: 'a records expression may',
    },
    {
      id: 'records',
      does: 'is written to exceed its records cap',
      records: "{{ [1..60000].{ 'id': $, 'echo': $$.response.items[0].echo } }}",
      says: 'a records expression may',
    },
  ])('a records hook that $does fails without the secret', async ({ id, records, says }) => {
    const secret = 'SUPERSECRETKEY123'
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const server = localServer((request) => {
      const key = new URL(request.url).searchParams.get('key')
      return Response.json({ items: [{ id: 1, echo: key }] })
    })
    await engine.saveConnector(owner, echoingKeySpec(id, `http://127.0.0.1:${server.port}`, records))
    await workspaceOf(engine).saveSource({ id, name: id, connector: id, config: {} })
    await saveSourceSecrets(engine, id, { key: secret })
    const outcome = await syncToEnd(engine, id)
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('streams.items.records')
    expect(outcome.error).toContain(says)
    expect(outcome.error).not.toContain(secret)
    const stored = metaOf(engine).syncRuns.latestRuns()
    for (const text of [JSON.stringify(stored), ...lines.map((line) => line.message)]) {
      expect(text).not.toContain(secret)
    }
  })

  test('a spec that reads a secret in a request parameter is refused before anything runs, naming the auth to send it with', async () => {
    const engine = await sharedRefusalEngine()
    const saved = await engine.saveConnector(
      owner,
      keyReadAt('param', { params: { api_key: '{{ secrets.key }}' } }),
    )
    expect(saved.result).toEqual({
      saved: false,
      errors: [
        '"{{ secrets.key }}" reads secrets, which a request param can\'t: only auth ' +
          'sends a credential. Send it with auth: { "type": "query", "name": "api_key", "value": ' +
          '"{{ secrets.key }}" }, or as auth.extra.params.api_key beside another auth type',
      ],
    })
  })

  test.each([
    {
      site: 'a path',
      stream: { path: '/items/{{ secrets.key }}' },
      says: '"/items/{{ secrets.key }}" reads secrets, which a URL can\'t',
    },
    {
      site: 'a header',
      stream: { headers: { 'X-Key': '{{ secrets.key }}' } },
      says: "which a request header can't",
    },
    {
      site: 'a body',
      stream: { method: 'POST', body: { key: '{{ secrets.key }}' } },
      says: "which a request body can't",
    },
    {
      site: 'a computed field',
      stream: { computed: { id: '{{ secrets.key }}' } },
      says: "which a computed field can't",
    },
    { site: 'a filter', stream: { filter: '{{ secrets.key = "x" }}' }, says: "which a filter can't" },
    {
      site: 'a page token',
      stream: { pagination: { type: 'cursor', param: 'after', token: '{{ secrets.key }}' } },
      says: "which a pagination's token or url can't",
    },
    {
      site: 'a param, by reading the whole input',
      stream: { params: { q: '{{ $string($) }}' } },
      says: "reads the whole input with $ or $$, secrets with it, which a request param can't",
    },
    {
      site: 'a param, by $eval',
      stream: { params: { q: "{{ $eval('secrets.key') }}" } },
      says: "which a request param can't",
    },
  ])('a spec that reads a secret in $site is refused before anything runs', async ({ stream, says }) => {
    const engine = await sharedRefusalEngine()
    const saved = await engine.saveConnector(owner, keyReadAt('elsewhere', stream))
    expect(saved.result).toEqual({ saved: false, errors: [expect.stringContaining(says)] })
  })

  test("a query key with characters a form encodes differently is masked where the API quotes the request's query", async () => {
    const secret = "key~with !'()"
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const server = localServer(
      (request) => new Response(`Bad request: ${new URL(request.url).search}`, { status: 400 }),
    )
    await engine.saveConnector(owner, encodedFormsConnector('quoted', server, queryAuth))
    await workspaceOf(engine).saveSource({ id: 'quoted', name: 'Quoted', connector: 'quoted', config: {} })
    await saveSourceSecrets(engine, 'quoted', { key: secret })

    const outcome = await engine.sync(owner, 'quoted')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('api_key=***')
    const texts = await failedRunTexts(engine, 'quoted', outcome.error!, lines)
    for (const form of sentForms(secret)) {
      for (const text of texts) expect(text).not.toContain(form)
    }
  })

  test("Bun's own fetch error drops the request's query string", async () => {
    const secret = "key~with !'()"
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    // Bun: fetch throws ZlibError quoting the full fetched URL on a corrupt gzip body.
    const server = localServer(() => new Response('not gzip', { headers: { 'content-encoding': 'gzip' } }))
    await engine.saveConnector(owner, encodedFormsConnector('zipped', server, queryAuth))
    await workspaceOf(engine).saveSource({ id: 'zipped', name: 'Zipped', connector: 'zipped', config: {} })
    await saveSourceSecrets(engine, 'zipped', { key: secret })

    const outcome = await engine.sync(owner, 'zipped')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('ZlibError')
    for (const text of await failedRunTexts(engine, 'zipped', outcome.error!, lines)) {
      expect(text).not.toContain('api_key')
    }
  })

  test('an HTTP Basic header the API echoes back is masked', async () => {
    const secret = 'SUPERSECRETKEY123'
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const server = localServer(
      (request) => new Response(`Unauthorized: ${request.headers.get('authorization')}`, { status: 401 }),
    )
    const basicAuth = { type: 'basic', username: 'me@example.com', password: '{{ secrets.key }}' }
    await engine.saveConnector(owner, encodedFormsConnector('echoed', server, basicAuth))
    await workspaceOf(engine).saveSource({ id: 'echoed', name: 'Echoed', connector: 'echoed', config: {} })
    await saveSourceSecrets(engine, 'echoed', { key: secret })

    const outcome = await engine.sync(owner, 'echoed')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('Unauthorized: Basic ***')
    const encoded = btoa(`me@example.com:${secret}`)
    for (const text of await failedRunTexts(engine, 'echoed', outcome.error!, lines)) {
      expect(text).not.toContain(encoded)
    }
  })

  test('a header value an expression derives from a secret is masked where the API echoes it', async () => {
    const secret = 'SUPERSECRETKEY123'
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const server = localServer(
      (request) => new Response(`Unauthorized: ${request.headers.get('authorization')}`, { status: 401 }),
    )
    const derivedAuth = {
      type: 'header',
      name: 'Authorization',
      value: "Basic {{ $base64encode(secrets.key & ':') }}",
    }
    await engine.saveConnector(owner, encodedFormsConnector('derived', server, derivedAuth))
    await workspaceOf(engine).saveSource({ id: 'derived', name: 'Derived', connector: 'derived', config: {} })
    await saveSourceSecrets(engine, 'derived', { key: secret })

    const outcome = await engine.sync(owner, 'derived')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('Unauthorized: Basic ***')
    const encoded = btoa(`${secret}:`)
    for (const text of await failedRunTexts(engine, 'derived', outcome.error!, lines)) {
      expect(text).not.toContain(encoded)
    }
  })

  test("a word an expression picks by whether a secret is set isn't masked as one", async () => {
    const engine = await openEngine({ allowPrivateNetwork: true })
    const server = localServer(
      (request) => new Response(`Unauthorized: format ${request.headers.get('x-format')}`, { status: 401 }),
    )
    const pickedAuth = {
      type: 'header',
      name: 'X-Format',
      value: "{{ $exists(secrets.key) ? 'json' : 'form' }}",
    }
    await engine.saveConnector(owner, encodedFormsConnector('picked', server, pickedAuth))
    await workspaceOf(engine).saveSource({ id: 'picked', name: 'Picked', connector: 'picked', config: {} })
    await saveSourceSecrets(engine, 'picked', { key: 'SUPERSECRETKEY123' })

    const outcome = await engine.sync(owner, 'picked')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('Unauthorized: format json')
  })

  test("a secret in a URL path segment, from an API's next link, is masked in the form the URL carries it", async () => {
    const secret = 'ab cd|ef^g'
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const server = localServer((request) => {
      const url = new URL(request.url)
      const key = request.headers.get('x-key')
      if (url.pathname === '/items') return Response.json({ items: [{ id: 1 }], next: `/items/${key}` })
      return new Response(`Not found: ${request.url}`, { status: 404 })
    })
    const [stream] = encodedFormsConnector('segment', server, {}).streams
    const spec = {
      ...encodedFormsConnector('segment', server, {
        type: 'header',
        name: 'X-Key',
        value: '{{ secrets.key }}',
      }),
      streams: [{ ...stream, records: 'items', pagination: { type: 'next_url', path: 'next' } }],
    }
    await engine.saveConnector(owner, spec)
    await workspaceOf(engine).saveSource({ id: 'segment', name: 'Segment', connector: 'segment', config: {} })
    await saveSourceSecrets(engine, 'segment', { key: secret })

    const outcome = await engine.sync(owner, 'segment')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('/items/***')
    const texts = await failedRunTexts(engine, 'segment', outcome.error!, lines)
    for (const form of [...sentForms(secret), 'ab%20cd|ef%5Eg']) {
      for (const text of texts) expect(text).not.toContain(form)
    }
  })

  test('a secret with " and \\ echoed in JSON nested in JSON is masked', async () => {
    const secret = 'ab"cd\\ef-key'
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const server = localServer((request) => {
      const given = JSON.stringify({ given: request.headers.get('x-key') })
      return Response.json({ error: given }, { status: 403 })
    })
    const headerAuth = { type: 'header', name: 'X-Key', value: '{{ secrets.key }}' }
    await engine.saveConnector(owner, encodedFormsConnector('nested', server, headerAuth))
    await workspaceOf(engine).saveSource({ id: 'nested', name: 'Nested', connector: 'nested', config: {} })
    await saveSourceSecrets(engine, 'nested', { key: secret })

    const outcome = await engine.sync(owner, 'nested')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain(String.raw`{\"given\":\"***\"}`)
    for (const text of await failedRunTexts(engine, 'nested', outcome.error!, lines)) {
      expect(text).not.toContain('ef-key')
    }
  })

  test('a stream a connector names with a secret value fails the run before anything is read, the name masked', async () => {
    const secret = 'STREAMNAMEDSECRET42'
    const { log, lines } = recordingLogger()
    const named = defineConnector({
      id: 'named',
      name: 'Named',
      version: '0.0.0',
      description: 'test',
      hosts: [],
      configFields: [{ key: 'token', label: 'Token', type: 'secret' }],
      discover: async (ctx): Promise<StreamSchema[]> => [
        { name: 'items', primaryKey: [], columns: { id: 'BIGINT' }, syncMode: 'snapshot' },
        { name: `table_${String(ctx.secrets.token)}`, primaryKey: [], columns: {}, syncMode: 'snapshot' },
      ],
      async *read() {
        yield { type: 'records', records: [{ id: 1 }] }
      },
    })
    const engine = await openEngine({ ...inProcess([named]), log })
    await workspaceOf(engine).saveSource({ id: 'named', name: 'Named', connector: 'named', config: {} })
    await saveSourceSecrets(engine, 'named', { token: secret })

    const outcome = await engine.sync(owner, 'named')

    expect(outcome).toMatchObject({ status: 'failed', records: 0 })
    expect(outcome.error).toContain('table_***')
    const stored = metaOf(engine).syncRuns.latestRuns()
    for (const text of [outcome.error!, JSON.stringify(stored), ...lines.map((line) => line.message)]) {
      expect(text).not.toContain(secret)
    }
  })

  test("a stream save's error that quotes a field masks the connector's saved secrets, its test's and its sources'", async () => {
    const tested = 'TESTSECRETKEY456'
    const synced = 'SOURCESECRETKEY789'
    const engine = await openEngine({ allowPrivateNetwork: true })
    const { spec } = keyApi('the-right-key')
    await engine.saveConnector(owner, spec())
    await engine.saveConnectorTestSettings(owner, 'keyed', { secrets: { key: tested } })
    await workspaceOf(engine).saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', { key: synced })
    const pasted = {
      name: 'items',
      path: '/items',
      params: { q: `${tested} ${synced} {{ config.missing }}` },
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    }

    const saved = await engine.saveConnectorStream(owner, 'keyed', { stream: pasted, scriptText: null })

    expect(saved.result).toEqual({
      saved: false,
      errors: [
        'streams.items.params.q: "*** *** {{ config.missing }}" uses config.missing, which isn\'t in config',
      ],
    })
  })

  test("a whole connector save's error that quotes a field masks the connector's saved secrets too", async () => {
    const tested = 'TESTSECRETKEY456'
    const engine = await openEngine({ allowPrivateNetwork: true })
    const { spec } = keyApi('the-right-key')
    await engine.saveConnector(owner, spec())
    await engine.saveConnectorTestSettings(owner, 'keyed', { secrets: { key: tested } })
    const whole = spec()
    const [stream] = whole.streams
    const pasted = { ...whole, streams: [{ ...stream, params: { q: `${tested} {{ config.missing }}` } }] }

    const saved = await engine.saveConnector(owner, pasted)

    expect(saved.result).toMatchObject({ saved: false })
    expect(JSON.stringify(saved.result)).not.toContain(tested)
    expect(JSON.stringify(saved.result)).toContain('***')
  })
})

const queryAuth = { type: 'query', name: 'api_key', value: '{{ secrets.key }}' }

const queryKey = { type: 'query', name: 'key', value: '{{ secrets.key }}' }

function keyReadAt(id: string, stream: Record<string, unknown>) {
  return {
    id,
    name: id,
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1',
    config: [{ key: 'key', label: 'API key', type: 'secret', required: true }],
    auth: queryKey,
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'string' } } },
        ...stream,
      },
    ],
  }
}

function encodedFormsConnector(
  id: string,
  server: ReturnType<typeof localServer>,
  auth: Record<string, string>,
  path = '/items',
) {
  return {
    id,
    name: id,
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${server.port}`,
    config: [{ key: 'key', label: 'API key', type: 'secret', required: true }],
    auth,
    streams: [
      {
        name: 'items',
        path,
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  }
}

function sentForms(secret: string) {
  return [secret, encodeURIComponent(secret), new URLSearchParams({ k: secret }).toString().slice(2)]
}

describe("a file's signed link", () => {
  const SIGNATURE = 'X-Amz-Signature=sig-0f9e8d7c'

  async function syncSignedFile(file: (url: URL) => Response) {
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname !== '/bulk-data/cards') return file(url)
      return Response.json({ download_uri: `${url.origin}/files/cards.jsonl?${SIGNATURE}&X-Amz-Expires=60` })
    })
    await engine.saveConnector(owner, {
      id: 'signed',
      name: 'Signed',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      streams: [
        {
          name: 'card',
          path: '/bulk-data/cards',
          file: { format: 'jsonl', url: '{{ response.download_uri }}' },
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
    await workspaceOf(engine).saveSource({ id: 'signed', name: 'Signed', connector: 'signed', config: {} })
    const outcome = await engine.sync(owner, 'signed')
    const texts = [
      outcome.error ?? '',
      JSON.stringify(await engine.syncHistory(owner, 'signed', 10)),
      JSON.stringify(metaOf(engine).syncRuns.trace('signed')),
      JSON.stringify(await streamRecordsOf(engine).of('signed')),
      ...lines.map((line) => line.message),
    ]
    return { outcome, texts, lines }
  }

  test("is in no trace line or log line of a sync that reads it, which still show the file's address", async () => {
    const { outcome, texts, lines } = await syncSignedFile(() => new Response('{"id": 1}\n'))

    expect(outcome.status).toBe('succeeded')
    expect(lines.map((line) => line.message)).toContainEqual(
      expect.stringMatching(/GET http:.*\/files\/cards\.jsonl 200/),
    )
    for (const text of texts) expect(text).not.toContain('sig-0f9e8d7c')
  })

  test('is in no error, when the file is refused, its host echoes the link in the refusal, or its gzip breaks mid-download', async () => {
    const refused = await syncSignedFile(() => new Response('<Error>AccessDenied</Error>', { status: 403 }))
    const echoed = await syncSignedFile(
      (url) => new Response(`<Error>AccessDenied for ${url.href}</Error>`, { status: 403 }),
    )
    const broken = await syncSignedFile(
      () => new Response('not gzip', { headers: { 'content-encoding': 'gzip' } }),
    )

    expect(refused.outcome.error).toContain('/files/cards.jsonl')
    expect(echoed.outcome.error).toContain('AccessDenied for http://127.0.0.1')
    expect(broken.outcome.status).toBe('failed')
    for (const text of [...refused.texts, ...echoed.texts, ...broken.texts]) {
      expect(text).not.toContain('sig-0f9e8d7c')
    }
  })

  test('is in no error when the refusal quotes it JSON-escaped, in upper case, or in a problem title', async () => {
    const jsonEscaped = (url: URL, slash: string) => url.href.replaceAll('/', slash)
    const plain = await syncSignedFile(
      (url) => new Response(`{"error":"expired","url":"${jsonEscaped(url, '\\/')}"}`, { status: 403 }),
    )
    const upper = await syncSignedFile(
      (url) => new Response(`AccessDenied for ${url.href.replace('http:', 'HTTP:')}`, { status: 403 }),
    )
    const problem = await syncSignedFile(
      (url) =>
        new Response(`{"type":"about:blank","title":"Expired: ${jsonEscaped(url, '\\u002f')}"}`, {
          status: 403,
        }),
    )

    expect(plain.outcome.error).toContain('expired')
    expect(problem.outcome.error).toContain('Expired: http://127.0.0.1')
    for (const text of [...plain.texts, ...upper.texts, ...problem.texts]) {
      expect(text).not.toContain('sig-0f9e8d7c')
    }
  })
})

async function failedRunTexts(
  engine: Awaited<ReturnType<typeof openTestEngine>>,
  sourceId: string,
  error: string,
  lines: { message: string }[],
) {
  const history = JSON.stringify(await engine.syncHistory(owner, sourceId, 10))
  const streams = JSON.stringify(await streamRecordsOf(engine).of(sourceId))
  return [error, history, streams, ...lines.map((line) => line.message)]
}

function echoingKeySpec(id: string, baseUrl: string, records: string) {
  return {
    id,
    name: id,
    hosts: ['127.0.0.1'],
    baseUrl,
    config: [{ key: 'key', label: 'API key', type: 'secret' as const, required: true }],
    auth: queryKey,
    streams: [
      {
        name: 'items',
        path: '/items',
        records,
        primaryKey: ['id'],
        schema: { type: 'object' as const, properties: { id: { type: 'integer' } } },
      },
    ],
  }
}

describe('a stream script', () => {
  test('an error from a script stream carries no secret value, nor does what it logs', async () => {
    const secret = 'SUPERSECRETKEY123'
    const { log, lines } = recordingLogger()
    const engine = await openEngine({ allowPrivateNetwork: true, log })
    const { spec } = keyApi('the-right-key')
    const { path: _path, ...declared } = spec().streams[0]!
    const workspace = workspaceOf(engine)
    await workspace.saveConnectorSpec('keyed', { ...spec(), streams: [{ ...declared, script: 'items.js' }] })
    const script = [
      'export default async function* read({ request, log }) {',
      '  try {',
      "    yield (await request('GET', '/items')).body",
      '  } catch (error) {',
      "    log('the API said ' + error.message + ' ' + JSON.stringify(error))",
      "    throw new Error('gave up after ' + error.message + ' ' + error.body)",
      '  }',
      '}',
    ].join('\n')
    await workspace.saveConnectorScripts('keyed', { 'items.js': script })
    await workspace.saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', { key: secret })

    const outcome = await engine.sync(owner, 'keyed')

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('gave up after HTTP 401')
    expect(outcome.error).toContain('invalid api_key ***')
    const texts = [
      outcome.error!,
      JSON.stringify(metaOf(engine).syncRuns.latestRuns()),
      JSON.stringify(metaOf(engine).syncRuns.trace('keyed')),
      ...lines.map((line) => line.message),
    ]
    expect(texts.some((text) => text.includes('the API said HTTP 401'))).toBe(true)
    for (const text of texts) expect(text).not.toContain(secret)
  })
})

describe('a database driver’s error', () => {
  const quoting = (uriPassword: string, pairPassword: string) =>
    defineConnector({
      id: 'quoting',
      name: 'Quoting',
      version: '1.0.0',
      description: 'test',
      hosts: [],
      configFields: [{ key: 'password', label: 'Password', type: 'secret' }],
      async check() {
        throw new Error(`could not connect to postgresql://etlo:${uriPassword}@db.example.com:5432/shop`)
      },
      discover: async () => [
        { name: 'items', primaryKey: ['id'], columns: { id: 'BIGINT' }, syncMode: 'snapshot' as const },
      ],
      async *read() {
        throw new Error(`connection lost: host=db.example.com password='${pairPassword}' dbname=shop`)
      },
    })

  test('masks a password in a URI’s user-info and in a password= pair, typed as a secret or not', async () => {
    const typed = 'TYPED-SECRET-42'
    const engine = await openEngine(inProcess([quoting(typed, 'pw 1')]))
    const refused = await engine
      .createSource(owner, { name: 'Quoting', connector: 'quoting', config: { password: typed } })
      .catch((error: Error) => error)
    expect((refused as Error).message).toBe(
      'could not connect to postgresql://etlo:***@db.example.com:5432/shop',
    )

    const unknown = await openEngine(inProcess([quoting('pw1', 'pw 1')]))
    await workspaceOf(unknown).saveSource({
      id: 'quoting',
      name: 'Quoting',
      connector: 'quoting',
      config: {},
    })
    const outcome = await unknown.sync(owner, 'quoting')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('connection lost: host=db.example.com password=*** dbname=shop')
    const texts = [outcome.error!, JSON.stringify(metaOf(unknown).syncRuns.latestRuns())]
    for (const text of texts) expect(text).not.toContain('pw 1')
  })
})
