import { afterAll, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

interface Heard {
  host: string
  path: string
  headers: Headers
}

const CARDS = [
  { id: 1, name: 'Bolt' },
  { id: 2, name: 'Bear' },
  { id: 3, name: 'Island' },
]

const jsonLines = (records: unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join('')

let servers: ReturnType<typeof Bun.serve>[] = []
let api: string
let elsewhere: string
let heard: Heard[] = []
let serve: (url: URL, request: Request) => Response | Promise<Response>

beforeAll(() => {
  const fetch = (request: Request) => {
    const url = new URL(request.url)
    heard.push({ host: url.hostname, path: `${url.pathname}${url.search}`, headers: request.headers })
    return serve(url, request)
  }
  const first = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
  servers = [first, Bun.serve({ hostname: '::1', port: first.port, fetch })]
  api = `http://127.0.0.1:${first.port}`
  elsewhere = `http://localhost:${first.port}`
})
afterAll(async () => {
  await Promise.all(servers.map((server) => server.stop(true)))
})
beforeEach(() => {
  heard = []
})

const ctx = (signal = new AbortController().signal): ConnectorContext => ({
  config: {},
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal,
})

const cardStream = (extra: Partial<StreamInput> = {}): StreamInput => ({
  name: 'card',
  path: '/bulk-data/cards',
  file: { format: 'jsonl', url: '{{ response.download_uri }}' },
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
  ...extra,
})

function build(extra: Partial<StreamInput> = {}, spec: Partial<ConnectorSpecInput> = {}): Connector {
  const parsed = parseConnectorSpec({
    id: 'cards',
    name: 'Cards',
    hosts: ['127.0.0.1'],
    baseUrl: api,
    streams: [cardStream(extra)],
    ...spec,
  } as ConnectorSpecInput)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function read(connector: Connector) {
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(ctx(), { stream: stream!, state: undefined })) {
      messages.push(message)
    }
  } catch (caught) {
    error = caught
  }
  const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
  return { records, error }
}

test("a response that names a file is followed with a GET, and the file's lines are the records", async () => {
  serve = (url) => {
    if (url.pathname === '/bulk-data/cards') {
      return Response.json({ download_uri: `${api}/files/cards.jsonl` })
    }
    return new Response(jsonLines(CARDS))
  }

  const { records, error } = await read(build())

  expect(error).toBeUndefined()
  expect(records.map((record) => record.name)).toEqual(['Bolt', 'Bear', 'Island'])
  expect(heard.map((request) => request.path)).toEqual(['/bulk-data/cards', '/files/cards.jsonl'])
})

test("a file at the base URL's origin is sent the connector's and the stream's headers and auth; a file on another host neither", async () => {
  let fileAt = ''
  serve = (url) => {
    if (url.pathname === '/bulk-data/cards') {
      return Response.json({ download_uri: `${fileAt}/files/cards.jsonl` })
    }
    return new Response(jsonLines(CARDS))
  }
  const connector = build(
    { headers: { 'x-stream': 'from the stream' } },
    {
      hosts: ['127.0.0.1', 'localhost'],
      config: [{ key: 'token', label: 'Token', type: 'secret' }],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      headers: { 'x-connector': 'from the connector' },
    },
  )
  const sent = (at: Heard) => ({
    host: at.host,
    authorization: at.headers.get('authorization'),
    connector: at.headers.get('x-connector'),
    stream: at.headers.get('x-stream'),
  })
  const withToken = { ...ctx(), secrets: { token: 'tok-1' } }
  const readWith = async () => {
    const [stream] = await connector.discover(withToken, { landed: [] })
    for await (const _ of connector.read(withToken, { stream: stream!, state: undefined })) continue
  }

  fileAt = api
  await readWith()
  const onApi = heard.map(sent)
  heard = []
  fileAt = elsewhere
  await readWith()
  const onAnotherHost = heard.map(sent)

  const own = { authorization: 'Bearer tok-1', connector: 'from the connector', stream: 'from the stream' }
  expect(onApi).toEqual([
    { host: '127.0.0.1', ...own },
    { host: '127.0.0.1', ...own },
  ])
  expect(onAnotherHost).toEqual([
    { host: '127.0.0.1', ...own },
    { host: 'localhost', authorization: null, connector: null, stream: null },
  ])
})

test("a key auth sends in the query string, and auth's extra params and headers, go with a file at the base URL's origin and not with one elsewhere", async () => {
  let fileAt = ''
  serve = (url) => {
    if (url.pathname === '/bulk-data/cards') {
      return Response.json({ download_uri: `${fileAt}/files/cards.jsonl?sig=abc` })
    }
    return new Response(jsonLines(CARDS))
  }
  const connector = build(
    { params: { lang: 'en' } },
    {
      hosts: ['127.0.0.1', 'localhost'],
      config: [{ key: 'key', label: 'Key', type: 'secret' }],
      auth: {
        type: 'query',
        name: 'api_key',
        value: '{{ secrets.key }}',
        extra: { headers: { 'x-app-key': '{{ secrets.key }}' }, params: { app: 'cards' } },
      },
    },
  )
  const withKey = { ...ctx(), secrets: { key: 'key-1' } }
  const readWith = async () => {
    const [stream] = await connector.discover(withKey, { landed: [] })
    for await (const _ of connector.read(withKey, { stream: stream!, state: undefined })) continue
  }

  fileAt = api
  await readWith()
  fileAt = elsewhere
  await readWith()

  expect(
    heard.map((request) => `${request.host}${request.path} ${request.headers.get('x-app-key')}`),
  ).toEqual([
    '127.0.0.1/bulk-data/cards?app=cards&api_key=key-1&lang=en key-1',
    '127.0.0.1/files/cards.jsonl?sig=abc&app=cards&api_key=key-1 key-1',
    '127.0.0.1/bulk-data/cards?app=cards&api_key=key-1&lang=en key-1',
    'localhost/files/cards.jsonl?sig=abc null',
  ])
})

test("a url that renders to nothing, or to something that isn't an address, fails the read and quotes the template", async () => {
  const answers = [{}, { download_uri: 'cards.jsonl' }, { download_uri: 'ftp://127.0.0.1/cards.jsonl' }]
  const errors: string[] = []
  for (const answer of answers) {
    serve = () => Response.json(answer)
    const { error } = await read(build())
    errors.push((error as Error).message)
  }

  const quoted = 'streams.card: its file.url "{{ response.download_uri }}"'
  const check = 'check where the response names its file'
  expect(errors).toEqual([
    `${quoted} rendered nothing; ${check}`,
    `${quoted} rendered something that isn't an http or https address; ${check}`,
    `${quoted} rendered something that isn't an http or https address; ${check}`,
  ])
  expect(heard.map((request) => request.path)).toEqual(Array(3).fill('/bulk-data/cards'))
})

test("a file's url reads the response and its headers but never secrets", () => {
  const problemsOf = (url: string) => {
    const parsed = parseConnectorSpec({
      id: 'cards',
      name: 'Cards',
      hosts: ['127.0.0.1'],
      baseUrl: api,
      config: [{ key: 'key', label: 'Key', type: 'secret' }],
      streams: [cardStream({ file: { format: 'jsonl', url } })],
    })
    return 'problems' in parsed ? parsed.problems : []
  }

  expect(problemsOf('{{ headers.location }}')).toEqual([])
  expect(problemsOf('{{ response.uri & "?key=" & secrets.key }}')).toEqual([
    {
      path: ['streams', 0, 'file', 'url'],
      message:
        '"{{ response.uri & "?key=" & secrets.key }}" reads secrets, which a file\'s url can\'t: the file may be ' +
        'on another host, which is never sent one. Send a credential with auth instead',
    },
  ])
  expect(problemsOf('{{ lastRecord.uri }}').map((problem) => problem.path)).toEqual([
    ['streams', 0, 'file', 'url'],
  ])
})

test('a partitioned stream fetches the file each partition names', async () => {
  serve = (url) => {
    const set = url.searchParams.get('set')
    if (url.pathname === '/bulk-data/cards') {
      return Response.json({ download_uri: `${api}/files/${set}.jsonl` })
    }
    const id = url.pathname === '/files/alpha.jsonl' ? 1 : 2
    return new Response(jsonLines([{ id, name: url.pathname }]))
  }
  const connector = build({
    params: { set: '{{ partition.set }}' },
    partition: { type: 'list', name: 'set', values: ['alpha', 'beta'] },
  })

  const { records, error } = await read(connector)

  expect(error).toBeUndefined()
  expect(records.map((record) => record.name)).toEqual(['/files/alpha.jsonl', '/files/beta.jsonl'])
  expect(heard.map((request) => request.path)).toEqual([
    '/bulk-data/cards?set=alpha',
    '/files/alpha.jsonl',
    '/bulk-data/cards?set=beta',
    '/files/beta.jsonl',
  ])
})

const quickRetries = { retries: 2, timeoutMs: 5_000, maxRetryAfterMs: 1_000, run: 'a test', backoffMs: 1 }

test("the file's GET is retried and matched against the stream's response rules until its response starts", async () => {
  let fileAnswers: Response[] = []
  serve = (url) => {
    if (url.pathname === '/bulk-data/cards') {
      return Response.json({ download_uri: `${api}/files/cards.jsonl` })
    }
    return fileAnswers.shift() ?? new Response(jsonLines(CARDS))
  }
  const connector = build({
    responseRules: [{ status: [410], action: 'skip', message: 'the export expired' }],
  })
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const readAll = async () => {
    const messages: ReadMessage[] = []
    const retrying = { ...ctx(), requestLimits: quickRetries }
    for await (const message of connector.read(retrying, { stream: stream!, state: undefined })) {
      messages.push(message)
    }
    return messages
  }

  fileAnswers = [new Response('busy', { status: 503 })]
  const retried = await readAll()
  const retriedPaths = heard.map((request) => request.path)
  heard = []
  fileAnswers = [new Response('gone', { status: 410 })]
  const skipped = await readAll()

  expect(retried.flatMap((m) => (m.type === 'records' ? m.records : [])).map((r) => r.id)).toEqual([1, 2, 3])
  expect(retriedPaths).toEqual(['/bulk-data/cards', '/files/cards.jsonl', '/files/cards.jsonl'])
  expect(skipped.flatMap((m) => (m.type === 'records' ? m.records : []))).toEqual([])
  expect(heard.map((request) => request.path)).toEqual(['/bulk-data/cards', '/files/cards.jsonl'])
})

test("the file's GET waits the stream's rate limit after the request that named it", async () => {
  serve = (url) => {
    if (url.pathname === '/bulk-data/cards') {
      return Response.json({ download_uri: `${api}/files/cards.jsonl` })
    }
    return new Response(jsonLines(CARDS))
  }
  setSystemTime(new Date('2026-01-01T00:00:00Z'))
  try {
    const connector = build({ rateLimit: { requestsPerSecond: 10 } })
    const [stream] = await connector.discover(ctx(), { landed: [] })
    const seen: string[] = []
    const traced: ConnectorContext = {
      ...ctx(),
      trace: (event) => {
        if (event.type === 'wait') seen.push(`wait ${event.reason}`)
      },
      fetch: (async (input: Request | string | URL, init?: RequestInit) => {
        seen.push(`request ${new URL(String(input)).pathname}`)
        return globalThis.fetch(input, init)
      }) as typeof fetch,
    }
    for await (const _ of connector.read(traced, { stream: stream!, state: undefined })) continue

    expect(seen).toEqual(['request /bulk-data/cards', 'wait rate limit', 'request /files/cards.jsonl'])
  } finally {
    setSystemTime()
  }
})

test('a download that breaks after its response started fails the read and is not sent again', async () => {
  const sent = new TextEncoder().encode(jsonLines(CARDS))
  let fileRequests = 0
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket) {
        fileRequests++
        socket.write(`HTTP/1.1 200 OK\r\ncontent-length: ${sent.length * 2}\r\n\r\n`)
        socket.write(sent)
        setTimeout(() => socket.end(), 20)
      },
    },
  })
  try {
    serve = () => Response.json({ download_uri: `http://127.0.0.1:${listener.port}/cards.jsonl` })
    const connector = build()
    const [stream] = await connector.discover(ctx(), { landed: [] })
    const retrying = { ...ctx(), requestLimits: quickRetries }
    const reading = (async () => {
      for await (const _ of connector.read(retrying, { stream: stream!, state: undefined })) continue
    })()

    await expect(reading).rejects.toThrow('streams.card: the file broke off after 3 lines (')
    expect(heard.map((request) => request.path)).toEqual(['/bulk-data/cards'])
    expect(fileRequests).toBe(1)
  } finally {
    listener.stop(true)
  }
})
