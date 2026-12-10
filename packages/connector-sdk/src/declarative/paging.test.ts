import { afterAll, beforeAll, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { PageLimitError } from './read-run.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import type { SavedCheckpointState } from './stream-state.ts'

const DAYS = [1, 2, 3, 4, 4, 5, 6, 7, 8, 9]
const RECORDS = DAYS.map((day, i) => ({
  id: i + 1,
  updated_at: new Date(Date.UTC(2026, 0, day)).toISOString(),
}))

let server: ReturnType<typeof Bun.serve>
let base: string

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const page = Number(url.searchParams.get('page') ?? 1)
      if (url.pathname === '/forever') return Response.json([{ id: page }])
      if (url.pathname === '/repo') return Response.json({ id: 7, updated_at: RECORDS[0]!.updated_at })
      const since = url.searchParams.get('since')
      let items = since ? RECORDS.filter((r) => r.updated_at >= since) : RECORDS
      if (url.pathname === '/shuffled') items = [...items].reverse()
      return Response.json(items.slice((page - 1) * 2, page * 2))
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))

const ctx = (): ConnectorContext => ({
  config: {},
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: new AbortController().signal,
})

function build(stream: Partial<ConnectorSpecInput['streams'][number]>): Connector {
  const parsed = parseConnectorSpec({
    id: 'paging',
    name: 'Paging',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    streams: [
      {
        name: 'items',
        path: '/sorted',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
        },
        pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 2 },
        ...stream,
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function messages(connector: Connector, state?: unknown) {
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const out: ReadMessage[] = []
  for await (const message of connector.read(ctx(), { stream: stream!, state })) out.push(message)
  return out
}

const cursorOf = (state: unknown) => (state as SavedCheckpointState).partitions['{}']?.cursor

function describe(list: ReadMessage[]) {
  const kept = list.filter((m) => m.type !== 'records' || m.records.length > 0)
  return kept.map((m) => {
    if (m.type === 'records') return m.records.map((r) => r.id).join(',')
    if (m.type === 'checkpoint') return `@${String(cursorOf(m.state)).slice(8, 10)}`
    return 'skipped'
  })
}

test('running into the page limit fails instead of truncating', async () => {
  const connector = build({ path: '/forever', pagination: { type: 'page', param: 'page' }, maxPages: 5 })
  const seen: ReadMessage[] = []
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const run = (async () => {
    for await (const message of connector.read(ctx(), { stream: stream!, state: undefined })) {
      seen.push(message)
    }
  })()
  await expect(run).rejects.toBeInstanceOf(PageLimitError)
  await expect(run).rejects.toThrow('streams.items: still more pages after 5')
  expect(seen).toHaveLength(5)
})

test('incremental streams without a sort order checkpoint only at the end', async () => {
  const list = await messages(build({ incremental: { cursorField: 'updated_at', param: 'since' } }))
  expect(describe(list)).toEqual(['1,2', '3,4', '5,6', '7,8', '9,10', '@09'])
})

test('ascending streams checkpoint every page, below the last cursor seen', async () => {
  const sorted = build({ incremental: { cursorField: 'updated_at', param: 'since', order: 'asc' } })
  const list = await messages(sorted)
  expect(describe(list)).toEqual([
    '1,2',
    '@01',
    '3,4',
    '@03',
    '5,6',
    '@04',
    '7,8',
    '@06',
    '9,10',
    '@08',
    '@09',
  ])

  const resumed = await messages(sorted, { partitions: { '{}': { cursor: RECORDS[2]!.updated_at } } })
  const ids = resumed.flatMap((m) => (m.type === 'records' ? m.records.map((r) => r.id) : []))
  expect(ids).toEqual([3, 4, 5, 6, 7, 8, 9, 10])
})

test('a stream claiming ascending order that is not falls back to the end checkpoint', async () => {
  const logs: string[] = []
  const connector = build({
    path: '/shuffled',
    incremental: { cursorField: 'updated_at', param: 'since', order: 'asc' },
  })
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const out: ReadMessage[] = []
  for await (const message of connector.read(
    { ...ctx(), log: (m) => logs.push(m) },
    { stream: stream!, state: undefined },
  )) {
    out.push(message)
  }
  expect(describe(out)).toEqual(['10,9', '8,7', '6,5', '4,3', '2,1', '@09'])
  expect(logs[0]).toContain("aren't in ascending updated_at order")
})

test('a single stream reads the object at the records path as one record', async () => {
  const list = await messages(build({ path: '/repo', single: true, pagination: { type: 'none' } }))
  expect(describe(list)).toEqual(['7'])
})

test('an object where a list was expected fails, pointing at single', async () => {
  await expect(messages(build({ path: '/repo', pagination: { type: 'none' } }))).rejects.toThrow(
    'streams.items: records path "" did not point to an array. If the endpoint returns one record, set single: true',
  )
})

test('a single stream takes no pagination', () => {
  const parsed = parseConnectorSpec({
    id: 'paging',
    name: 'Paging',
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1',
    streams: [
      {
        name: 'items',
        path: '/repo',
        single: true,
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
        pagination: { type: 'page', param: 'page' },
      },
    ],
  })
  expect('problems' in parsed && parsed.problems.map((p) => p.path)).toEqual([['streams', 0, 'single']])
})

test("a followed page link on the base URL's origin sends query auth and auth's extra params again; one on another origin gets no auth", async () => {
  const seen: string[] = []
  const fetch = (request: Request): Response => {
    const url = new URL(request.url)
    seen.push(`${url.hostname}${url.pathname}${url.search} ${request.headers.get('x-site') ?? '-'}`)
    if (url.pathname === '/items') {
      const link = { link: '</items3?cursor=b>; rel="next"' }
      return Response.json({ items: [{ id: 1 }], next: '/items2?cursor=a' }, { headers: link })
    }
    if (url.pathname === '/items2' || url.pathname === '/items3') {
      const elsewhere = `http://localhost:${api.port}/items4?cursor=c`
      return Response.json(
        { items: [{ id: 2 }], next: elsewhere },
        { headers: { link: `<${elsewhere}>; rel="next"` } },
      )
    }
    return Response.json({ items: [{ id: 3 }] })
  }
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
  const other = Bun.serve({ hostname: '::1', port: api.port, fetch })
  try {
    for (const pagination of [{ type: 'next_url', path: 'next' }, { type: 'link_header' }] as const) {
      const parsed = parseConnectorSpec({
        id: 'keyed',
        name: 'Keyed',
        hosts: ['127.0.0.1', 'localhost'],
        baseUrl: `http://127.0.0.1:${api.port}`,
        config: [{ key: 'key', label: 'Key', type: 'secret', required: true }],
        auth: {
          type: 'query',
          name: 'api_key',
          value: '{{ secrets.key }}',
          extra: { params: { site: 'eu' }, headers: { 'X-Site': 'eu' } },
        },
        streams: [
          {
            name: 'items',
            path: '/items',
            records: 'items',
            primaryKey: ['id'],
            pagination,
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(JSON.stringify(parsed.problems))
      const context = { ...ctx(), secrets: { key: 'K' } }
      const connector = connectorFromSpec(parsed.spec)
      const [stream] = await connector.discover(context, { landed: [] })
      for await (const _message of connector.read(context, { stream: stream!, state: undefined })) {
      }
    }
  } finally {
    await api.stop(true)
    await other.stop(true)
  }
  expect(seen).toEqual([
    '127.0.0.1/items?site=eu&api_key=K eu',
    '127.0.0.1/items2?cursor=a&site=eu&api_key=K eu',
    'localhost/items4?cursor=c -',
    '127.0.0.1/items?site=eu&api_key=K eu',
    '127.0.0.1/items3?cursor=b&site=eu&api_key=K eu',
    'localhost/items4?cursor=c -',
  ])
})

test("auth adds to a followed page link on the base URL's origin only the parameters it lacks, leaving the link's query as the server wrote it", async () => {
  const seen: string[] = []
  const api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      seen.push(`${url.pathname}${url.search}`)
      if (!url.searchParams.has('q')) {
        return Response.json({ items: [{ id: 1 }], next: '/items?q=a%20b&sig=abc~d:e&page=2&site=us' })
      }
      return Response.json({ items: [{ id: 2 }] })
    },
  })
  try {
    const parsed = parseConnectorSpec({
      id: 'keyed',
      name: 'Keyed',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${api.port}`,
      config: [{ key: 'key', label: 'Key', type: 'secret', required: true }],
      auth: {
        type: 'query',
        name: 'api_key',
        value: '{{ secrets.key }}',
        extra: { params: { site: 'eu', page: '1' } },
      },
      streams: [
        {
          name: 'items',
          path: '/items',
          records: 'items',
          primaryKey: ['id'],
          pagination: { type: 'next_url', path: 'next' },
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
    if ('problems' in parsed) throw new Error(JSON.stringify(parsed.problems))
    const context = { ...ctx(), secrets: { key: 'K~1' } }
    const connector = connectorFromSpec(parsed.spec)
    const [stream] = await connector.discover(context, { landed: [] })
    for await (const _message of connector.read(context, { stream: stream!, state: undefined })) {
    }
  } finally {
    await api.stop(true)
  }
  expect(seen).toEqual([
    '/items?site=eu&page=1&api_key=K%7E1',
    '/items?q=a%20b&sig=abc~d:e&page=2&site=us&api_key=K%7E1',
  ])
})

test("a POST stream's followed page link on another origin is sent the stream's own body without auth's extra body", async () => {
  const seen: string[] = []
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    seen.push(`${url.hostname} ${await request.text()}`)
    if (url.hostname === '127.0.0.1') {
      return Response.json({ items: [{ id: 1 }], next: `http://localhost:${api.port}/items2` })
    }
    return Response.json({ items: [{ id: 2 }] })
  }
  const api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
  const other = Bun.serve({ hostname: '::1', port: api.port, fetch })
  try {
    const parsed = parseConnectorSpec({
      id: 'keyed',
      name: 'Keyed',
      hosts: ['127.0.0.1', 'localhost'],
      baseUrl: `http://127.0.0.1:${api.port}`,
      config: [{ key: 'key', label: 'Key', type: 'secret', required: true }],
      auth: { type: 'none', extra: { body: { token: '{{ secrets.key }}' } } },
      streams: [
        {
          name: 'items',
          path: '/items',
          method: 'POST',
          body: { query: 'all' },
          records: 'items',
          primaryKey: ['id'],
          pagination: { type: 'next_url', path: 'next' },
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
    if ('problems' in parsed) throw new Error(JSON.stringify(parsed.problems))
    const context = { ...ctx(), secrets: { key: 'K' } }
    const connector = connectorFromSpec(parsed.spec)
    const [stream] = await connector.discover(context, { landed: [] })
    for await (const _message of connector.read(context, { stream: stream!, state: undefined })) {
    }
  } finally {
    await api.stop(true)
    await other.stop(true)
  }
  expect(seen).toEqual(['127.0.0.1 {"query":"all","token":"K"}', 'localhost {"query":"all"}'])
})

test("an exchanged token sent as a query parameter replaces the one a followed page link carries, leaving the rest of the link's query as the server wrote it", async () => {
  const seen: string[] = []
  const api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/oauth/token') return Response.json({ access_token: 'T~1', expires_in: 3600 })
      seen.push(`${url.pathname}${url.search}`)
      if (!url.searchParams.has('q')) {
        return Response.json({ items: [{ id: 1 }], next: '/items?q=a%20b&token=stale&sig=abc~d:e' })
      }
      return Response.json({ items: [{ id: 2 }] })
    },
  })
  try {
    const parsed = parseConnectorSpec({
      id: 'exchanged',
      name: 'Exchanged',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${api.port}`,
      config: [{ key: 'client_secret', label: 'Client secret', type: 'secret', required: true }],
      auth: {
        type: 'token_exchange',
        url: `http://127.0.0.1:${api.port}/oauth/token`,
        credentials: {
          type: 'client_credentials',
          clientId: 'app',
          clientSecret: '{{ secrets.client_secret }}',
        },
        attach: { type: 'query', name: 'token' },
      },
      streams: [
        {
          name: 'items',
          path: '/items',
          records: 'items',
          primaryKey: ['id'],
          pagination: { type: 'next_url', path: 'next' },
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
    if ('problems' in parsed) throw new Error(JSON.stringify(parsed.problems))
    const context = { ...ctx(), secrets: { client_secret: 'shh' } }
    const connector = connectorFromSpec(parsed.spec)
    const [stream] = await connector.discover(context, { landed: [] })
    for await (const _message of connector.read(context, { stream: stream!, state: undefined })) {
    }
  } finally {
    await api.stop(true)
  }
  expect(seen).toEqual(['/items?token=T%7E1', '/items?q=a%20b&token=T%7E1&sig=abc~d:e'])
})
