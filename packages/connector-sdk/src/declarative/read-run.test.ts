import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  noDial,
  type BrowserPage,
  type Connector,
  type ConnectorContext,
  type ReadMessage,
  type TraceEvent,
} from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

const REPOS = ['acme/api', 'acme/web', 'acme/docs'].map((full_name, i) => ({
  full_name,
  owner: 'Acme',
  updated_at: `2026-01-0${i + 1}T00:00:00.000Z`,
  extra: 'a field no schema lists',
}))

const ISSUE_UPDATED_AT = '2026-01-01T00:00:00.000Z'

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/repos' || /^\/orgs\/[^/]+\/repos$/.test(url.pathname)) {
        const since = url.searchParams.get('since')
        return Response.json(REPOS.filter((repo) => !since || repo.updated_at >= since))
      }
      if (/^\/repos\/[^/]+\/[^/]+\/issues$/.test(url.pathname)) {
        return Response.json([{ number: 1, updated_at: ISSUE_UPDATED_AT }])
      }
      return new Response('not found', { status: 404 })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
})

function context(config: Record<string, unknown> = {}): ConnectorContext {
  return {
    config,
    secrets: {},
    fetch: globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
}

function build(streams: StreamInput[], config: ConnectorSpecInput['config'] = []): Connector {
  const parsed = parseConnectorSpec({
    id: 'code',
    name: 'Code',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    config,
    streams,
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function read(connector: Connector, ctx: ConnectorContext, name: string, state?: unknown) {
  const stream = (await connector.discover(ctx, { landed: [] })).find((s) => s.name === name)!
  const messages: ReadMessage[] = []
  for await (const message of connector.read(ctx, { stream, state })) messages.push(message)
  return messages
}

const listed = (messages: ReadMessage[]) => messages.filter((message) => message.type === 'partitions')

const savedCursor = (cursor: string) => ({ partitions: { '{}': { cursor } } })

const repositories = (extra: Partial<StreamInput> = {}): StreamInput => ({
  name: 'repositories',
  path: '/repos',
  primaryKey: ['full_name'],
  schema: {
    type: 'object',
    properties: { full_name: { type: 'string' }, updated_at: { type: 'string', format: 'date-time' } },
  },
  ...extra,
})

const issueSchema = {
  type: 'object' as const,
  properties: {
    number: { type: 'integer' as const },
    updated_at: { type: 'string' as const, format: 'date-time' },
  },
}

const issues = (partition: StreamInput['partition'], extra: Partial<StreamInput> = {}): StreamInput => ({
  name: 'issues',
  path: '/repos/{{ partition.repository }}/issues',
  partition,
  primaryKey: ['number'],
  schema: issueSchema,
  ...extra,
})

const underRepositories = {
  type: 'parent' as const,
  stream: 'repositories',
  values: { repository: 'full_name' },
}

const repositoryList: ConnectorSpecInput['config'] = [
  { key: 'repositories', label: 'Repositories', type: 'list' },
]

test('an empty list setting lists no partitions, since an emptied list is likelier a mistake than every value removed', async () => {
  const connector = build(
    [issues({ type: 'list', name: 'repository', config: 'repositories' })],
    repositoryList,
  )

  expect(listed(await read(connector, context({ repositories: ['acme/api'] }), 'issues'))).toEqual([
    { type: 'partitions', partitions: [{ repository: 'acme/api' }] },
  ])
  expect(listed(await read(connector, context({ repositories: [] }), 'issues'))).toEqual([])
})

test("a stream under a parent's records lists no partitions, since a parent record also drops out through a filter or a changedOnly read", async () => {
  const connector = build([repositories(), issues(underRepositories)])

  const messages = await read(connector, context(), 'issues')

  expect(messages.filter((message) => message.type === 'records')).toHaveLength(REPOS.length)
  expect(listed(messages)).toEqual([])
})

test("a parent's own read with a lower bound (a saved cursor, or incremental.start) isn't reused for its children, since it sees only the records changed since", async () => {
  const latest = REPOS[2]!.updated_at
  const bounded = [
    { incremental: { cursorField: 'updated_at', param: 'since' }, state: savedCursor(latest) },
    { incremental: { cursorField: 'updated_at', param: 'since', start: latest }, state: undefined },
  ]
  for (const { incremental, state } of bounded) {
    const connector = build([repositories({ incremental }), issues(underRepositories)])
    const ctx = context()
    const parent = await read(connector, ctx, 'repositories', state)
    expect(parent.flatMap((message) => (message.type === 'records' ? message.records : []))).toHaveLength(1)
    requests = []

    await read(connector, ctx, 'issues')
    expect(requests).toEqual(['/repos', ...REPOS.map((repo) => `/repos/${repo.full_name}/issues`)])
  }
})

test('a start that fails to render fails only a read that needs it: a read from a saved cursor goes ahead', async () => {
  const start: ConnectorSpecInput['config'] = [{ key: 'start', label: 'Start', type: 'string' }]
  const connector = build(
    [
      repositories({
        incremental: { cursorField: 'updated_at', param: 'since', start: '{{ config.start }}' },
      }),
    ],
    start,
  )

  const resumed = await read(connector, context(), 'repositories', savedCursor(REPOS[1]!.updated_at))
  expect(resumed.filter((message) => message.type === 'records')).toHaveLength(1)
  await expect(read(connector, context(), 'repositories')).rejects.toThrow('Missing config.start')
})

test("a parent under schemaDrift fail is read for its children without its rule: only the parent's own sync refuses a field", async () => {
  const strict = repositories({
    schemaDrift: 'fail',
    incremental: { cursorField: 'updated_at', param: 'since' },
  })
  const changed = issues(
    { ...underRepositories, changedOnly: true },
    { name: 'changed_issues', incremental: { cursorField: 'updated_at' } },
  )
  const connector = build([strict, issues(underRepositories, { name: 'all_issues' }), changed])

  await expect(read(connector, context(), 'repositories')).rejects.toThrow(
    "the API sent fields the schema doesn't list: owner, extra",
  )
  for (const child of ['all_issues', 'changed_issues']) {
    const messages = await read(connector, context(), child)
    const rows = messages.flatMap((message) => (message.type === 'records' ? message.records : []))
    expect([child, rows.map((row) => row.repository)]).toEqual([child, REPOS.map((repo) => repo.full_name)])
  }
})

test('a credential check whose stream has no partition to read sends no request and passes', async () => {
  const connector = build(
    [issues({ type: 'list', name: 'repository', config: 'repositories' })],
    repositoryList,
  )

  await connector.check!(context({ repositories: [] }))
  expect(requests).toEqual([])
  await connector.check!(context({ repositories: ['acme/api'] }))
  expect(requests).toEqual(['/repos/acme/api/issues'])
})

test('every page yields its records, even one that kept none, so the runtime sees the read progress', async () => {
  const connector = build([repositories({ incremental: { cursorField: 'updated_at' } })])

  const messages = await read(connector, context(), 'repositories', savedCursor('2026-02-01T00:00:00.000Z'))

  expect(messages).toEqual([{ type: 'records', records: [] }])
})

test('only a read from nothing must find rows again: a read from a saved cursor that finds none passes', async () => {
  const site = 'https://shop.example.com'
  const parsed = parseConnectorSpec({
    id: 'shop',
    name: 'Shop',
    transport: 'browser',
    browser: { startPage: `${site}/`, delayMs: 250, signedIn: { request: '/api/me' } },
    hosts: ['shop.example.com'],
    baseUrl: site,
    streams: [
      {
        name: 'invoice',
        path: '/api/invoices',
        records: 'invoices',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
        },
        incremental: { cursorField: 'updated_at' },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  const connector = connectorFromSpec(parsed.spec)
  const page: BrowserPage = {
    navigate: async (url) => ({ url, status: 200 }),
    extract: async () => ({ items: [], next: null }),
  }
  const ctx: ConnectorContext = {
    ...context(),
    page,
    fetch: (async (input: Request | string | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      return url.pathname === '/api/me' ? Response.json({ me: 'ada' }) : Response.json({ invoices: [] })
    }) as typeof fetch,
  }
  const [stream] = await connector.discover(ctx, { landed: [] })
  const readWith = async (state: unknown) => {
    for await (const _ of connector.read(ctx, { stream: stream!, state, expected: { rows: 3 } })) continue
  }

  await readWith(savedCursor('2026-01-01T00:00:00.000Z'))
  await expect(readWith(undefined)).rejects.toThrow('it read no rows, where its last successful sync read 3')
})

describe('declarative read tracing', () => {
  const DAY_MS = 86_400_000
  const start = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - 15 * DAY_MS)
  const traceSpec: ConnectorSpecInput = {
    id: 'code',
    name: 'Code',
    hosts: ['127.0.0.1'],
    baseUrl: '',
    rateLimit: { requestsPerSecond: 100 },
    streams: [
      {
        name: 'repositories',
        path: '/repos',
        primaryKey: ['full_name'],
        schema: { type: 'object', properties: { full_name: { type: 'string' } } },
      },
      {
        name: 'issues',
        path: '/repos/{{ partition.repository }}/issues',
        partition: { type: 'parent', stream: 'repositories', values: { repository: 'full_name' } },
        primaryKey: ['number'],
        schema: {
          type: 'object',
          properties: { number: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
        },
        incremental: {
          cursorField: 'updated_at',
          param: 'since',
          endParam: 'until',
          step: 'P10D',
          start: start.toISOString(),
        },
      },
    ],
  }

  afterEach(() => setSystemTime())

  async function traceOf(name: string) {
    const parsed = parseConnectorSpec({ ...traceSpec, baseUrl: base })
    if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
    const connector = connectorFromSpec(parsed.spec)
    const traced: TraceEvent[] = []
    const ctx: ConnectorContext = {
      config: {},
      secrets: {},
      fetch: (async (input: Request | string | URL) => {
        const pathname = new URL(input instanceof Request ? input.url : String(input)).pathname
        const repos = [{ full_name: 'acme/api' }, { full_name: 'acme/web' }]
        return Response.json(pathname === '/repos' ? repos : [])
      }) as unknown as typeof fetch,
      dial: noDial,
      log: () => {},
      debug: () => {},
      signal: new AbortController().signal,
      trace: (event) => traced.push(event),
    }
    const stream = (await connector.discover(ctx, { landed: [] })).find(
      (discovered) => discovered.name === name,
    )!
    for await (const _ of connector.read(ctx, { stream, state: undefined })) {
    }
    return traced
  }

  test('a read traces each partition and window it reads, a parent read included, and its rate-limit waits', async () => {
    const now = new Date()
    setSystemTime(now)
    const traced = await traceOf('issues')

    const positions = traced.filter((event) => event.type === 'position')
    const tenDaysOn = new Date(start.getTime() + 10 * DAY_MS).toISOString()
    expect(positions.map(({ stream, partition, from, to }) => ({ stream, partition, from, to }))).toEqual([
      { stream: 'repositories', partition: {}, from: undefined, to: undefined },
      { stream: 'issues', partition: { repository: 'acme/api' }, from: start.toISOString(), to: tenDaysOn },
      { stream: 'issues', partition: { repository: 'acme/api' }, from: tenDaysOn, to: now.toISOString() },
      { stream: 'issues', partition: { repository: 'acme/web' }, from: start.toISOString(), to: tenDaysOn },
      { stream: 'issues', partition: { repository: 'acme/web' }, from: tenDaysOn, to: now.toISOString() },
    ])
    const waits = traced.filter((event) => event.type === 'wait')
    expect(waits).toEqual(Array.from({ length: 4 }, () => ({ type: 'wait', reason: 'rate limit', ms: 10 })))
  })

  test('a partitioned read says which partition of how many it starts on; its parent read and a stream without say none', async () => {
    const partitions = (traced: TraceEvent[]) => traced.filter((event) => event.type === 'partition')
    expect(partitions(await traceOf('issues'))).toEqual([
      { type: 'partition', stream: 'issues', number: 1, total: 2, kind: 'partition' },
      { type: 'partition', stream: 'issues', number: 2, total: 2, kind: 'partition' },
    ])
    expect(partitions(await traceOf('repositories'))).toEqual([])
  })
})
