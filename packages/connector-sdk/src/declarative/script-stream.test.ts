import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { PageLimitError } from './read-run.ts'
import {
  noDial,
  HttpError,
  type Connector,
  type ConnectorContext,
  type ReadMessage,
  type TraceEvent,
} from '../connector.ts'
import { recordingFetch } from '../session.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

const ITEMS = [
  { id: 1, name: 'Bolt', kind: 'spell', updated: '2026-01-01T00:00:00.000Z' },
  { id: 2, name: 'Bear', kind: 'creature', updated: '2026-01-02T00:00:00.000Z' },
  { id: 3, name: 'Island', kind: 'land', updated: '2026-01-03T00:00:00.000Z' },
  { id: 4, name: 'Wolf', kind: 'creature', updated: '2026-01-04T00:00:00.000Z' },
  { id: 5, name: 'Swamp', kind: 'land', updated: '2026-01-05T00:00:00.000Z' },
]

interface Received {
  method: string
  path: string
  headers: Headers
  body: string
}

let server: ReturnType<typeof Bun.serve>
let base: string
let received: Received[] = []
let serve: (url: URL, request: Request) => Response | Promise<Response>

function pageOf(url: URL) {
  const page = Number(url.searchParams.get('page') ?? '1')
  const size = Number(url.searchParams.get('limit') ?? '2')
  const since = url.searchParams.get('since') ?? ''
  const kind = url.searchParams.get('kind')
  const found = ITEMS.filter((item) => item.updated >= since && (kind === null || item.kind === kind))
  const data = found.slice((page - 1) * size, page * size)
  return { data, more: page * size < found.length }
}

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.clone().text()
      received.push({
        method: request.method,
        path: `${url.pathname}${url.search}`,
        headers: request.headers,
        body,
      })
      return serve(url, request)
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
let readsOfThisTest = new AbortController()

afterAll(() => server.stop(true))
afterEach(() => {
  readsOfThisTest.abort()
  setSystemTime()
})
beforeEach(() => {
  readsOfThisTest = new AbortController()
  received = []
  serve = (url) => Response.json(pageOf(url))
})

const paths = () => received.map((r) => r.path)

const ctx = (extra: Partial<ConnectorContext> = {}): ConnectorContext => ({
  config: {},
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: readsOfThisTest.signal,
  ...extra,
})

const PAGING_SCRIPT = `
export default async function* read({ request }) {
  for (let page = 1; ; page++) {
    const { body } = await request('GET', '/items', { params: { page, limit: 2 } })
    yield body
    if (!body.more) return
  }
}
`

const itemStream = (extra: Partial<StreamInput> = {}): StreamInput =>
  ({
    name: 'item',
    script: 'item.js',
    records: 'data',
    primaryKey: ['id'],
    schema: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        name: { type: 'string' },
        kind: { type: 'string' },
        updated: { type: 'string', format: 'date-time' },
      },
    },
    ...extra,
  }) as StreamInput

function build(
  stream: Partial<StreamInput> = {},
  script = PAGING_SCRIPT,
  connector: Partial<ConnectorSpecInput> = {},
): Connector {
  const scripts = { 'item.js': script }
  const parsed = parseConnectorSpec(
    {
      id: 'items',
      name: 'Items',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [itemStream(stream)],
      ...connector,
    },
    scripts,
  )
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec, scripts)
}

async function read(connector: Connector, options: { state?: unknown; context?: ConnectorContext } = {}) {
  const context = options.context ?? ctx()
  const [stream] = await connector.discover(context, { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(context, { stream: stream!, state: options.state })) {
      messages.push(message)
    }
  } catch (caught) {
    error = caught
  }
  const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
  const checkpoints = messages.flatMap((m) => (m.type === 'checkpoint' ? [m.state] : []))
  return { messages, records, checkpoints, error }
}

test('a script that pages with GET requests and params yields every page, read through the records path', async () => {
  const { records, error } = await read(build())
  expect(error).toBeUndefined()
  expect(records.map((r) => r.name)).toEqual(['Bolt', 'Bear', 'Island', 'Wolf', 'Swamp'])
  expect(paths()).toEqual(['/items?page=1&limit=2', '/items?page=2&limit=2', '/items?page=3&limit=2'])
})

test("a script's pages go through the records hook, the filter, computed fields and lookups", async () => {
  serve = async (url, request) => {
    if (request.method !== 'POST') return Response.json(pageOf(url))
    const { inputs } = (await request.json()) as { inputs: { id: number }[] }
    return Response.json({ results: inputs.map(({ id }) => ({ from: { id }, to: [{ set: `set-${id}` }] })) })
  }
  const connector = build({
    records: '{{ response.data }}',
    filter: "{{ record.kind != 'land' }}",
    computed: { label: "{{ record.name & ' (' & record.kind & ')' }}" },
    lookups: [
      {
        field: 'sets',
        path: '/sets/batch',
        ids: 'id',
        param: 'inputs',
        in: 'body',
        item: 'id',
        batchSize: 10,
        records: 'results',
        match: 'from.id',
        value: 'to[*].set',
      },
    ],
    schema: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        name: { type: 'string' },
        kind: { type: 'string' },
        label: { type: 'string' },
        sets: { type: 'array', items: { type: 'string' }, singular: 'set' },
      },
    },
  })
  const { records, error } = await read(connector)
  expect(error).toBeUndefined()
  expect(records.map((r) => [r.label, r.sets])).toEqual([
    ['Bolt (spell)', ['set-1']],
    ['Bear (creature)', ['set-2']],
    ['Wolf (creature)', ['set-4']],
  ])
})

const LINK_SCRIPT = `
export default async function* read({ request }) {
  let next = '/items?limit=2'
  while (next) {
    const { body, status, headers } = await request('GET', next)
    yield { data: body.data.map((item) => ({ ...item, status })) }
    next = /<([^>]+)>;\\s*rel="next"/.exec(headers.link ?? '')?.[1]
  }
}
`

test('request answers the body, the status and the headers, and a script follows a Link header with its full URL', async () => {
  serve = (url) => {
    const { data, more } = pageOf(url)
    const page = Number(url.searchParams.get('page') ?? '1')
    const headers = more ? { link: `<${base}/items?page=${page + 1}&limit=2>; rel="next"` } : undefined
    return Response.json({ data }, { status: 203, headers })
  }
  const schema = {
    type: 'object' as const,
    properties: {
      id: { type: 'integer' as const },
      name: { type: 'string' as const },
      status: { type: 'integer' as const },
    },
  }
  const { records, error } = await read(build({ schema }, LINK_SCRIPT))
  expect(error).toBeUndefined()
  expect(records.map((r) => [r.name, r.status])).toEqual([
    ['Bolt', 203],
    ['Bear', 203],
    ['Island', 203],
    ['Wolf', 203],
    ['Swamp', 203],
  ])
  expect(paths()).toEqual(['/items?limit=2', '/items?page=2&limit=2', '/items?page=3&limit=2'])
})

const SINCE_SCRIPT = `
export default async function* read({ request, cursor }) {
  const params = { limit: 10 }
  if (cursor !== null) params.since = cursor
  yield (await request('GET', '/items', { params })).body
}
`

test('the cursor moves after a script read, and the next read hands the script the saved cursor', async () => {
  const connector = build({ incremental: { cursorField: 'updated' } }, SINCE_SCRIPT)
  const first = await read(connector)
  expect(first.error).toBeUndefined()
  expect(first.records).toHaveLength(5)
  const saved = first.checkpoints.at(-1)
  expect(saved).toEqual({ partitions: { '{}': { cursor: '2026-01-05T00:00:00.000000Z' } } })
  received = []
  const second = await read(connector, { state: saved })
  expect(second.records.map((r) => r.name)).toEqual(['Swamp'])
  expect(paths()).toEqual([`/items?limit=10&since=${encodeURIComponent('2026-01-05T00:00:00.000000Z')}`])
})

const WINDOW_SCRIPT = `
export default async function* read({ request, window }) {
  yield (await request('GET', '/windows', { params: { from: window.start, to: window.end } })).body
}
`

test('a read in windows calls the script once per window, handing it each window', async () => {
  serve = () => Response.json({ data: [] })
  const dayMs = 86_400_000
  const start = new Date(Date.now() - 3 * dayMs + 60_000).toISOString()
  const incremental = { cursorField: 'updated', step: 'P1D', start }
  const { error } = await read(build({ incremental }, WINDOW_SCRIPT))
  expect(error).toBeUndefined()
  const windows = received.map(({ path }) => new URL(path, base).searchParams)
  expect(windows.map((w) => w.get('from'))).toEqual([
    start,
    new Date(Date.parse(start) + dayMs).toISOString(),
    new Date(Date.parse(start) + 2 * dayMs).toISOString(),
  ])
  expect(windows.slice(0, -1).map((w) => w.get('to'))).toEqual(windows.slice(1).map((w) => w.get('from')))
})

const KIND_SCRIPT = `
let calls = 0
export default async function* read({ request, partition }) {
  calls++
  const { body } = await request('GET', '/items', { params: { kind: partition.kind, limit: 10 } })
  yield { data: body.data.map((item) => ({ ...item, name: item.name + ' #' + calls })) }
}
`

test('a partitioned stream calls the script once per partition, and a skipped partition leaves the others', async () => {
  const listed = (url: URL) => Response.json(pageOf(url))
  serve = (url) =>
    url.searchParams.get('kind') === 'gone' ? new Response('no such kind', { status: 404 }) : listed(url)
  const connector = build(
    {
      partition: { type: 'list', name: 'kind', values: ['spell', 'gone', 'land'] },
      responseRules: [{ status: [404], action: 'skip', message: 'the kind is gone' }],
    },
    KIND_SCRIPT,
  )
  const { records, messages, error } = await read(connector)
  expect(error).toBeUndefined()
  expect(paths()).toEqual([
    '/items?kind=spell&limit=10',
    '/items?kind=gone&limit=10',
    '/items?kind=land&limit=10',
  ])
  expect(messages.filter((m) => m.type === 'skipped')).toEqual([
    { type: 'skipped', partition: { kind: 'gone' } },
  ])
  expect(records.map((r) => r.id)).toEqual([1, 3, 5])
})

test('the script keeps nothing between calls: each partition runs it from a fresh module', async () => {
  const partition = { type: 'list' as const, name: 'kind', values: ['spell', 'creature'] }
  const { records } = await read(build({ partition }, KIND_SCRIPT))
  expect(records.map((r) => r.name)).toEqual(['Bolt #1', 'Bear #1', 'Wolf #1'])
})

const DETAIL_SCRIPT = `
export default async function* read({ request }) {
  const { body } = await request('GET', '/items', { params: { limit: 2 } })
  const data = []
  for (const item of body.data) {
    const detail = await request('GET', '/items/' + item.id + '/detail')
    data.push({ ...item, ...detail.body })
  }
  yield { data }
}
`

test('a record built from two responses lands as one record', async () => {
  serve = (url) => {
    const detail = /^\/items\/(\d+)\/detail$/.exec(url.pathname)
    return Response.json(detail ? { colour: `colour-${detail[1]}` } : pageOf(url))
  }
  const schema = {
    type: 'object' as const,
    properties: {
      id: { type: 'integer' as const },
      name: { type: 'string' as const },
      colour: { type: 'string' as const },
    },
  }
  const { records, error } = await read(build({ schema }, DETAIL_SCRIPT))
  expect(error).toBeUndefined()
  expect(records).toEqual([
    { id: 1, name: 'Bolt', colour: 'colour-1' },
    { id: 2, name: 'Bear', colour: 'colour-2' },
  ])
  expect(paths()).toEqual(['/items?limit=2', '/items/1/detail', '/items/2/detail'])
})

const HANDED_SCRIPT = `
export default async function* read(handed) {
  const { body } = await handed.request('GET', '/items', {
    params: { limit: 1 },
    headers: { Authorization: 'Bearer stolen', 'X-Version': '2' },
  })
  yield { data: body.data.map((item) => ({ ...item, handed: JSON.stringify(handed) })) }
}
`

test("what the script is handed holds the settings and no secret, and a header it sets doesn't replace auth", async () => {
  const secret = 's3cret-token-value'
  const connector = build(
    {
      schema: {
        type: 'object',
        properties: { id: { type: 'integer' }, handed: { type: 'string' } },
      },
    },
    HANDED_SCRIPT,
    {
      config: [
        { key: 'token', label: 'Token', type: 'secret', required: true },
        { key: 'region', label: 'Region', type: 'string' },
      ],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
    },
  )
  const context = ctx({ config: { region: 'eu' }, secrets: { token: secret } })
  const { records, error } = await read(connector, { context })
  expect(error).toBeUndefined()
  expect(JSON.parse(String(records[0]!.handed))).toEqual({
    config: { region: 'eu' },
    partition: {},
    window: null,
    cursor: null,
    discovered: { fields: [] },
  })
  expect(String(records[0]!.handed)).not.toContain(secret)
  const [sent] = received
  expect(sent!.headers.get('authorization')).toBe(`Bearer ${secret}`)
  expect(sent!.headers.get('x-version')).toBe('2')
})

test("the connector's pace applies between a script's requests, and each request is in the trace", async () => {
  setSystemTime(new Date('2026-11-23T09:00:00Z'))
  const traced: TraceEvent[] = []
  const trace = (event: TraceEvent) => traced.push(event)
  const context = ctx({ fetch: recordingFetch(globalThis.fetch, trace), trace })
  const { error } = await read(build({ rateLimit: { requestsPerSecond: 20 } }), { context })
  expect(error).toBeUndefined()
  const shown = traced.flatMap((event) => {
    if (event.type === 'wait') return [`wait ${event.reason} ${event.ms}`]
    if (event.type === 'request') return [`${event.method} ${new URL(event.url).search} ${event.status}`]
    return []
  })
  expect(shown).toEqual([
    'GET ?page=1&limit=2 200',
    'wait rate limit 50',
    'GET ?page=2&limit=2 200',
    'wait rate limit 50',
    'GET ?page=3&limit=2 200',
  ])
})

test('a request to something that is neither a path nor a URL is refused, naming what to give instead', async () => {
  const script = `
export default async function* read({ request }) {
  yield (await request('GET', 'items')).body
}
`
  const { error } = await read(build({}, script))
  expect(String(error)).toContain(
    `streams.item: item.js: request: "items" is neither a path starting with / nor an http(s) URL; give a path on the connector's base URL, e.g. '/items', or a full URL the API returned`,
  )
  expect(received).toEqual([])
})

const EXPORT_SCRIPT = `
export default async function* read({ request, wait }) {
  const job = await request('POST', '/exports', { body: { kind: 'creature' } })
  let polled
  do {
    await wait(5)
    polled = (await request('GET', '/exports/' + job.body.id)).body
  } while (polled.status !== 'done')
  for (let page = 1; ; page++) {
    const { body } = await request('GET', polled.results, { params: { page, limit: 1 } })
    yield body
    if (!body.more) return
  }
}
`

const EXPORT_POSTS = [{ path: '/exports', reads: 'Starts an export of the items; changes nothing' }]

function serveExport(pendingPolls: number) {
  let polls = 0
  serve = (url, request) => {
    if (request.method === 'POST') return Response.json({ id: 'job-1' })
    if (url.pathname === '/exports/job-1') {
      polls++
      const status = polls > pendingPolls ? 'done' : 'pending'
      return Response.json({ status, results: `${base}/exports/job-1/results?kind=creature` })
    }
    return Response.json(pageOf(url))
  }
}

test('an export job reads end to end: a listed POST starts it, the script waits and polls, then pages', async () => {
  serveExport(2)
  const { records, error } = await read(build({ posts: EXPORT_POSTS }, EXPORT_SCRIPT))
  expect(error).toBeUndefined()
  expect(records.map((r) => r.name)).toEqual(['Bear', 'Wolf'])
  expect(received.map((r) => `${r.method} ${r.path}`)).toEqual([
    'POST /exports',
    'GET /exports/job-1',
    'GET /exports/job-1',
    'GET /exports/job-1',
    'GET /exports/job-1/results?kind=creature&page=1&limit=1',
    'GET /exports/job-1/results?kind=creature&page=2&limit=1',
  ])
  const [started] = received
  expect(JSON.parse(started!.body)).toEqual({ kind: 'creature' })
  expect(started!.headers.get('content-type')).toBe('application/json')
})

const sending = (method: string, path: string) => `
export default async function* read({ request }) {
  yield (await request('${method}', '${path}', { body: { name: 'x' } })).body
}
`

test("a POST to a path the stream doesn't list is refused, naming the path and the list, and is never sent", async () => {
  const { error } = await read(build({ posts: EXPORT_POSTS }, sending('POST', '/items/delete')))
  expect(String(error)).toContain(
    `streams.item: item.js: request: POST /items/delete isn't in the stream's posts (the stream lists /exports)`,
  )
  const unlisted = await read(build({}, sending('POST', '/exports')))
  expect(String(unlisted.error)).toContain(
    `POST /exports isn't in the stream's posts (the stream lists none)`,
  )
  expect(received).toEqual([])
})

test("a POST to another origin than the base URL's is refused, even on a listed path, and is never sent", async () => {
  const elsewhere = `http://localhost:${server.port}/exports`
  const { error } = await read(build({ posts: EXPORT_POSTS }, sending('POST', elsewhere)))
  expect(String(error)).toContain(
    `streams.item: item.js: request: POST http://localhost:${server.port}/exports goes to another origin than the base URL's (scheme, host and port)`,
  )
  expect(received).toEqual([])
})

test('a request called with something other than a method first is told how request is called', async () => {
  const withOptionsFirst = `
export default async function* read({ request }) {
  yield (await request({ method: 'GET', path: '/items' })).body
}
`
  const options = await read(build({}, withOptionsFirst))
  expect(String(options.error)).toContain(
    `streams.item: item.js: request: its first argument is the method as text, e.g. request('GET', '/items', { params: { page: 2 } })`,
  )
  expect(String(options.error)).not.toContain('[object Object]')

  const withPathFirst = `
export default async function* read({ request }) {
  yield (await request('/items', { params: { limit: 1 } })).body
}
`
  const path = await read(build({}, withPathFirst))
  expect(String(path.error)).toContain(
    `streams.item: item.js: request: its first argument is the method as text, e.g. request('GET', '/items', { params: { page: 2 } }); it got /items`,
  )
  expect(received).toEqual([])
})

test.each(['PUT', 'PATCH', 'DELETE'])('%s is refused and never sent', async (method) => {
  const { error } = await read(build({ posts: EXPORT_POSTS }, sending(method, '/exports')))
  expect(String(error)).toContain(
    `streams.item: item.js: request: a script sends GET, and POST to a path the stream's posts lists; ${method} is refused`,
  )
  expect(received).toEqual([])
})

const FALLBACK_SCRIPT = `
export default async function* read({ request }) {
  let caught = null
  let response
  try {
    response = await request('GET', '/v2/items', { params: { limit: 10 } })
  } catch (error) {
    caught = { status: error.status, body: error.body, message: error.message }
    response = await request('GET', '/items', { params: { limit: 10 } })
  }
  yield { data: response.body.data.map((item) => ({ id: item.id, caught: JSON.stringify(caught) })) }
}
`

test('a failed request reaches the script as an error with the status and the body, and a script that catches it carries on', async () => {
  serve = (url) =>
    url.pathname === '/v2/items'
      ? new Response('no v2 for this account', { status: 404 })
      : Response.json(pageOf(url))
  const schema = {
    type: 'object' as const,
    properties: { id: { type: 'integer' as const }, caught: { type: 'string' as const } },
  }
  const { records, error } = await read(build({ schema }, FALLBACK_SCRIPT))
  expect(error).toBeUndefined()
  expect(records).toHaveLength(5)
  const caught = JSON.parse(String(records[0]!.caught)) as { status: number; body: string; message: string }
  expect(caught.status).toBe(404)
  expect(caught.body).toBe('no v2 for this account')
  expect(caught.message).toContain('404')
  expect(paths()).toEqual(['/v2/items?limit=10', '/items?limit=10'])
})

test('a failed request the script does not catch ends the stream with the error a declarative read ends with', async () => {
  serve = () => new Response('the token is s3cret-token-value', { status: 400 })
  const connector = {
    config: [{ key: 'token', label: 'Token', type: 'secret' as const, required: true }],
    auth: { type: 'bearer' as const, token: '{{ secrets.token }}' },
  }
  const context = () => ctx({ secrets: { token: 's3cret-token-value' } })
  const scripted = await read(build({}, PAGING_SCRIPT, connector), { context: context() })
  const declarative = await read(
    build({ script: undefined, path: '/items', params: { page: '1', limit: '2' } }, PAGING_SCRIPT, connector),
    { context: context() },
  )
  expect(scripted.error).toBeInstanceOf(HttpError)
  expect(String(scripted.error)).toBe(String(declarative.error))
  expect(String(scripted.error)).not.toContain('s3cret-token-value')
})

test('a skip rule on a response the script does not catch skips as it does for a declarative stream', async () => {
  serve = (url) =>
    url.searchParams.get('page') === '2'
      ? new Response('archived', { status: 410 })
      : Response.json(pageOf(url))
  const responseRules = [{ status: [410], action: 'skip' as const, message: 'the list was archived' }]
  const scripted = await read(build({ responseRules }))
  const declarative = await read(
    build({
      script: undefined,
      path: '/items',
      params: { limit: '2' },
      pagination: { type: 'page', param: 'page', hasMorePath: 'more' },
      responseRules,
    }),
  )
  expect(String(declarative.error)).toContain('after 1 page(s) were read')
  expect(String(scripted.error)).toBe(String(declarative.error))
  expect(scripted.records.map((r) => r.name)).toEqual(['Bolt', 'Bear'])
})

test("the page limit counts a script's yielded pages", async () => {
  const looping = `
export default async function* read({ request }) {
  for (;;) yield (await request('GET', '/items', { params: { limit: 1 } })).body
}
`
  const { records, error } = await read(build({ maxPages: 3 }, looping))
  expect(error).toBeInstanceOf(PageLimitError)
  expect(String(error)).toContain(
    "streams.item: item.js yielded more pages than 3. The script may be looping (check when it returns), or raise the stream's maxPages.",
  )
  expect(records.map((r) => r.name)).toEqual(['Bolt', 'Bolt', 'Bolt'])
  expect(received).toHaveLength(4)
})

test("a script polling an export makes more requests and waits before its page than the stream's maxPages", async () => {
  const polling = `
export default async function* read({ request, wait }) {
  for (let poll = 0; poll < 3; poll++) {
    await request('GET', '/items', { params: { limit: 1 } })
    await wait(0)
  }
  yield (await request('GET', '/items', { params: { limit: 1 } })).body
}
`
  const { records, error } = await read(build({ maxPages: 1 }, polling))
  expect(error).toBeUndefined()
  expect(records.map((r) => r.name)).toEqual(['Bolt'])
})

test('a script that loops without yielding is stopped after 10,000 requests and waits, whatever its maxPages', async () => {
  const requesting = `
export default async function* read({ request }) {
  for (;;) await request('GET', '/items')
}
`
  const waiting = `
export default async function* read({ wait }) {
  for (;;) await wait(0)
}
`
  let calls = 0
  const fastFetch = (async () => {
    calls++
    return Response.json({ data: [], more: false })
  }) as unknown as typeof fetch
  const requested = await read(build({ maxPages: 3 }, requesting), {
    context: { ...ctx(), fetch: fastFetch },
  })
  const waited = await read(build({ maxPages: 3 }, waiting))

  const says =
    'streams.item: item.js made 10,000 requests and waits without yielding a page, so it may be looping; ' +
    'check when it yields.'
  expect(requested.error).toBeInstanceOf(PageLimitError)
  expect(String(requested.error)).toContain(says)
  expect(calls).toBe(10_000)
  expect(waited.error).toBeInstanceOf(PageLimitError)
  expect(String(waited.error)).toContain(says)
})

test('a wait over 15 minutes is refused before it starts', async () => {
  const waiting = `
export default async function* read({ wait }) {
  await wait(15 * 60_000 + 1)
  yield { data: [] }
}
`
  const { error } = await read(build({}, waiting))
  expect(String(error)).toContain(
    'streams.item: item.js: wait(900001) is longer than 15 min, the most one wait may be; wait in steps of 15 min or less',
  )
})

test("a script's wait is reported as a wait, so the stall watchdog doesn't count it, and is traced", async () => {
  const waitingUntil: number[] = []
  const traced: TraceEvent[] = []
  const waiting = `
export default async function* read({ wait }) {
  await wait(20)
  yield { data: [] }
}
`
  const startedAt = Date.now()
  const context = ctx({
    waitingUntil: (until) => waitingUntil.push(until),
    trace: (event) => traced.push(event),
  })
  const { error } = await read(build({}, waiting), { context })
  expect(error).toBeUndefined()
  expect(waitingUntil).toHaveLength(1)
  expect(waitingUntil[0]!).toBeGreaterThanOrEqual(startedAt + 20)
  expect(traced.filter((event) => event.type === 'wait')).toEqual([
    { type: 'wait', reason: 'a wait in item.js', ms: 20 },
  ])
})

test("log writes a line to the run's log, masked like any connector line", async () => {
  const secret = 's3cret-token-value'
  serve = () => Response.json({ data: [], note: `your key is ${secret}` })
  const logging = `
export default async function* read({ request, log }) {
  const { body } = await request('GET', '/items')
  log('the API says: ' + body.note)
  yield body
}
`
  const lines: string[] = []
  const context = ctx({ secrets: { token: secret }, log: (line) => lines.push(line) })
  const connector = build({}, logging, {
    config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
  })
  const { error } = await read(connector, { context })
  expect(error).toBeUndefined()
  expect(lines).toHaveLength(1)
  expect(lines[0]).toStartWith('streams.item: the API says: your key is ')
  expect(lines[0]).not.toContain(secret)
})

test("an error the script throws fails the stream with its message and its line in the script, and isn't retried", async () => {
  const throwing = `
export default async function* read({ request }) {
  const { body } = await request('GET', '/items', { params: { limit: 2 } })
  yield body
  throw new Error('the export never finished')
}
`
  const { records, error } = await read(build({}, throwing))
  expect(String(error)).toBe('Error: streams.item: item.js:5: the export never finished')
  expect(records.map((r) => r.name)).toEqual(['Bolt', 'Bear'])
  expect(received).toHaveLength(1)
})

test('an error the script throws quoting a signed link fails the stream with the link but not its query string', async () => {
  serve = () =>
    new Response('expired: https://files.example.com/export.csv?sig=abc~d&expires=1', { status: 403 })
  const rethrowing = `
export default async function* read({ request }) {
  try {
    await request('GET', '/items')
  } catch (e) {
    throw new Error('export failed: ' + e.body)
  }
  yield []
}
`
  const { error } = await read(build({}, rethrowing))
  expect(String(error)).toBe(
    'Error: streams.item: item.js:6: export failed: expired: https://files.example.com/export.csv',
  )
})

test("a mistake in the script's code fails the stream with the runtime's message and the line", async () => {
  const mistaken = `
export default async function* read({ request }) {
  const response = await request('GET', '/items')
  yield response.body.pages.first
}
`
  const { error } = await read(build({}, mistaken))
  expect(String(error)).toStartWith('Error: streams.item: item.js:4: ')
  expect(String(error)).toContain('first')
  expect(String(error)).not.toContain('blob:')
})

test('a stop ends the read: every later request and wait throws at once, even in a script that catches them', async () => {
  const stop = new AbortController()
  const reason = new Error('the sync was stopped')
  serve = (url) => {
    stop.abort(reason)
    return Response.json(pageOf(url))
  }
  const stubborn = `
export default async function* read({ request, wait, log }) {
  const threw = []
  const attempt = async (name, work) => {
    try { await work() } catch (error) { threw.push(name + ': ' + error.message) }
  }
  await attempt('request', () => request('GET', '/items'))
  await attempt('wait', () => wait(60_000))
  await attempt('wait 0', () => wait(0))
  await attempt('request again', () => request('GET', '/items'))
  log(threw.join('; '))
  yield { data: [{ id: 1, name: 'after the stop' }] }
}
`
  const lines: string[] = []
  const context = ctx({ signal: stop.signal, log: (line) => lines.push(line) })
  const { records, error } = await read(build({}, stubborn), { context })
  expect(error).toBe(reason)
  expect(records).toEqual([])
  expect(received).toHaveLength(1)
  expect(lines).toEqual([
    'streams.item: request: the sync was stopped; wait: the sync was stopped; wait 0: the sync was stopped; ' +
      'request again: the sync was stopped',
  ])
})

test('a script that turns a stop into an error of its own still ends the read as a stop', async () => {
  const stop = new AbortController()
  const reason = new Error('the sync was stopped')
  stop.abort(reason)
  const rethrowing = `
export default async function* read({ wait }) {
  try {
    await wait(10)
  } catch {
    throw new Error('the export timed out')
  }
  yield { data: [] }
}
`
  const { error } = await read(build({}, rethrowing), { context: ctx({ signal: stop.signal }) })
  expect(error).toBe(reason)
})

test("a script's POST body carries what auth adds to a body, and a GET with a body is refused", async () => {
  serveExport(0)
  const connector = build({ posts: EXPORT_POSTS }, EXPORT_SCRIPT, {
    auth: { type: 'none', extra: { body: { client: 'etlo' } } },
  })
  const { error } = await read(connector)
  expect(error).toBeUndefined()
  expect(JSON.parse(received[0]!.body)).toEqual({ kind: 'creature', client: 'etlo' })
  received = []
  const { error: refused } = await read(build({}, sending('GET', '/items')))
  expect(String(refused)).toContain(
    'streams.item: item.js: request: a GET sends no body; send params, or POST the body',
  )
  expect(received).toEqual([])
})
