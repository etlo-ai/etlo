import { afterAll, beforeAll, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { columnType, inferSchema } from '../json-schema.ts'
import { fieldDefault } from './partitions.ts'
import { hasPath, readFirst, readPath } from './paths.ts'
import { testConnector } from '../testing.ts'
import { noDial, type Connector, type ConnectorContext } from '../connector.ts'

const ITEMS = Array.from({ length: 5 }, (_, i) => ({
  id: i + 1,
  title: `Item ${i + 1}`,
  user: { login: `user${i % 2}` },
  labels: [{ name: 'a' }, { name: 'b' }],
  updated_at: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  count: i % 2 === 0 ? String(i) : 'n/a',
  closed_at: null,
}))

let server: ReturnType<typeof Bun.serve>
let base: string

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (request.headers.get('authorization') !== 'Bearer secret-token') {
        return new Response('nope', { status: 401 })
      }
      const since = url.searchParams.get('since')
      const items = since ? ITEMS.filter((item) => item.updated_at > since) : ITEMS
      switch (url.pathname) {
        case '/paged': {
          const page = Number(url.searchParams.get('page') ?? 1)
          const size = Number(url.searchParams.get('per_page') ?? 2)
          return Response.json({ items: items.slice((page - 1) * size, page * size) })
        }
        case '/cursor': {
          const start = Number(url.searchParams.get('after') ?? 0)
          const next = start + 2 < items.length ? String(start + 2) : null
          return Response.json({ data: items.slice(start, start + 2), paging: { next } })
        }
        case '/facts': {
          const pages = [['Cats purr.', 'Cats nap.'], ['Cats climb.', 'Cats purr.'], []]
          const page = Number(url.searchParams.get('page') ?? 1)
          return Response.json({ data: (pages[page - 1] ?? []).map((fact) => ({ fact })) })
        }
        case '/linked': {
          const page = Number(url.searchParams.get('page') ?? 1)
          const headers: Record<string, string> = {}
          if (page * 2 < items.length) headers.link = `<${base}/linked?page=${page + 1}>; rel="next"`
          return Response.json(items.slice((page - 1) * 2, page * 2), { headers })
        }
        case '/grouped':
          return Response.json({
            groups: [
              { items: items.slice(0, 2).map((item) => ({ item })) },
              { items: [] },
              { items: items.slice(2).map((item) => ({ item })) },
            ],
          })
        case '/grouped-paged': {
          const page = Number(url.searchParams.get('page') ?? 1)
          const size = Number(url.searchParams.get('per_page') ?? 2)
          const slice = items.slice((page - 1) * size, page * size).map((item) => ({ item }))
          return Response.json({ groups: [{ items: slice.slice(0, 1) }, { items: slice.slice(1) }] })
        }
        default:
          return new Response('not found', { status: 404 })
      }
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))

const ctx = (config: Record<string, unknown> = {}): ConnectorContext => ({
  config,
  secrets: { token: 'secret-token' },
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: new AbortController().signal,
})

function spec(stream: Partial<ConnectorSpecInput['streams'][number]>): ConnectorSpecInput {
  return {
    id: 'fake',
    name: 'Fake API',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'items',
        path: '/paged',
        records: 'items',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            title: { type: 'string' },
            author: { type: ['null', 'string'] },
            labels: { type: 'array', items: { type: 'string' } },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        fields: { author: 'user.login', labels: 'labels[*].name' },
        pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 2 },
        ...stream,
      },
    ],
  }
}

function build(input: ConnectorSpecInput): Connector {
  const parsed = parseConnectorSpec(input)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function readAll(connector: Connector, state?: unknown) {
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const records: Record<string, unknown>[] = []
  let checkpoint: unknown
  for await (const message of connector.read(ctx(), { stream: stream!, state })) {
    if (message.type === 'records') records.push(...message.records)
    else if (message.type === 'checkpoint') checkpoint = message.state
  }
  return { records, checkpoint }
}

test('page pagination with auth and field paths', async () => {
  const { records } = await readAll(build(spec({})))
  expect(records.map((r) => r.id)).toEqual([1, 2, 3, 4, 5])
  expect(records[0]).toEqual({
    id: 1,
    title: 'Item 1',
    author: 'user0',
    labels: ['a', 'b'],
    updated_at: '2026-01-01T00:00:00.000000Z',
  })
})

test('cursor and link-header pagination', async () => {
  const cursor = await readAll(
    build(
      spec({
        path: '/cursor',
        records: 'data',
        pagination: { type: 'cursor', path: 'paging.next', param: 'after' },
      }),
    ),
  )
  expect(cursor.records.map((r) => r.id)).toEqual([1, 2, 3, 4, 5])
  const linked = await readAll(
    build(spec({ path: '/linked', records: '', pagination: { type: 'link_header' } })),
  )
  expect(linked.records.map((r) => r.id)).toEqual([1, 2, 3, 4, 5])
})

test('incremental streams checkpoint the max cursor, in the one state shape, and resume from it', async () => {
  const connector = build(
    spec({ incremental: { cursorField: 'updated_at', param: 'since', format: 'iso', lookbackSeconds: 0 } }),
  )
  expect((await connector.discover(ctx(), { landed: [] }))[0]!.syncMode).toBe('incremental')
  const first = await readAll(connector)
  expect(first.checkpoint).toEqual({ partitions: { '{}': { cursor: '2026-01-05T00:00:00.000000Z' } } })
  const resumed = await readAll(connector, { partitions: { '{}': { cursor: '2026-01-03T00:00:00.000Z' } } })
  expect(resumed.records.map((r) => r.id)).toEqual([4, 5])
})

test('each problem says where in the spec it is', () => {
  const result = parseConnectorSpec({
    ...spec({ primaryKey: ['nope'] }),
    hosts: ['api.example.com'],
    auth: { type: 'bearer', token: '{{ config.token }}' },
  })
  expect('problems' in result && result.problems.map((p) => p.path)).toEqual([
    ['hosts'],
    ['auth', 'token'],
    ['streams', 0, 'primaryKey', 0],
  ])
  const shape = parseConnectorSpec({ id: 'Bad Id', name: 'x', hosts: [], baseUrl: 'x', streams: [] })
  expect('problems' in shape && shape.problems.map((p) => p.path)).toEqual([['id'], ['hosts'], ['streams']])
})

test('setup steps name settings the spec has, each in one step', () => {
  const steps = [
    { title: 'Create a token', url: 'https://example.com/settings/tokens', fields: ['token'] },
    { title: 'Paste it again', fields: ['token', 'tokne'] },
  ]
  const result = parseConnectorSpec({ ...spec({}), setup: { steps } })
  expect('problems' in result && result.problems.map((p) => p.message)).toEqual([
    'setup.steps.1: a step without a page to open is one setting; give each of "token", "tokne" its own step',
    'setup.steps.1.fields: "token" is already in an earlier step; keep it in one',
    `setup.steps.1.fields: "tokne" isn't a config field; use one of config's keys`,
  ])
  const bundled = parseConnectorSpec({
    ...spec({}),
    config: [
      { key: 'token', label: 'Token', type: 'secret', required: true },
      { key: 'project', label: 'Project', type: 'string' },
      { key: 'since', label: 'Since', type: 'string' },
    ],
    setup: {
      steps: [
        { title: 'Create a token', url: 'https://example.com/settings/tokens', fields: ['token'] },
        { title: 'Choose what to sync', fields: ['project', 'since'] },
      ],
    },
  })
  expect('problems' in bundled && bundled.problems.map((p) => p.message)).toEqual([
    'setup.steps.1: a step without a page to open is one setting; give each of "project", "since" its own step',
  ])
  const insecure = parseConnectorSpec({
    ...spec({}),
    setup: { steps: [{ title: 'Open', url: 'http://example.com' }] },
  })
  expect('problems' in insecure && insecure.problems.map((p) => p.path)).toEqual([
    ['setup', 'steps', 0, 'url'],
  ])
})

test('the test harness catches broken pagination, empty columns and bad values', async () => {
  const connector = build(
    spec({
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          title: { type: 'string' },
          author: { type: ['null', 'string'] },
          count: { type: ['null', 'integer'] },
          closed_at: { type: ['null', 'string'], format: 'date-time' },
        },
      },
      fields: { author: 'owner.login' },
      pagination: { type: 'page', param: 'pg', sizeParam: 'per_page', size: 2 },
    }),
  )
  const result = await testConnector(connector, ctx(), { maxPages: 3 })
  const [stream] = result.streams
  expect(stream).toMatchObject({ pages: 2, records: 4, complete: false })
  expect(stream!.error).toContain('streams.items: the API answered with the same records as an earlier page')
  expect(stream!.warnings.join('\n')).toContain('couldn\'t convert "n/a" in column "count" to BIGINT')
  expect(stream!.warnings.join('\n')).toContain("Page 2 is identical to page 1: pagination isn't advancing")
  expect(stream!.warnings.join('\n')).toContain("Not in the API's response: author (from owner.login)")
  expect(stream!.warnings.join('\n')).not.toContain('closed_at')
  expect(stream!.emptyFields).toEqual(['closed_at'])
  expect(result.requests).toHaveLength(2)
  expect(result.requests[0]!.status).toBe(200)
  expect(stream!.unmappedFields).toEqual(['user', 'labels', 'updated_at'])
  expect(stream!.inferredSchema!.properties!.updated_at).toEqual({ type: 'string', format: 'date-time' })
})

test('the test harness reports errors and never leaks secrets', async () => {
  const connector = build({ ...spec({}), auth: { type: 'query', name: 'key', value: '{{ secrets.token }}' } })
  const result = await testConnector(connector, ctx())
  expect(result.ok).toBe(false)
  expect(result.streams[0]!.error).toContain('HTTP 401')
  expect(JSON.stringify(result)).not.toContain('secret-token')
  expect(result.requests[0]!.url).toContain('key=***')
})

test('readPath handles nesting, indexes and wildcards', () => {
  const value = { a: { b: [{ c: 1 }, { c: 2 }] } }
  expect(readPath(value, 'a.b[1].c')).toBe(2)
  expect(readPath(value, 'a.b[*].c')).toEqual([1, 2])
  expect(readPath(value, 'a.x.y')).toBeUndefined()
  expect(readPath([1, 2], '')).toEqual([1, 2])
  expect(readPath([[1, 2], 'x', [3]], '[*][*]')).toEqual([1, 2, 3])
  expect(readPath([[1, 2]], '[0][1]')).toBe(2)
})

test("readPath and hasPath read only a value's own fields, not the members every object inherits", () => {
  const record = JSON.parse('{"a":{},"toString":"own","__proto__":{"x":1}}')
  expect(readPath(record, 'constructor')).toBeUndefined()
  expect(readPath(record, 'a.valueOf')).toBeUndefined()
  expect(readPath(record, 'toString')).toBe('own')
  expect(readPath(record, '__proto__.x')).toBe(1)
  expect(hasPath(record, 'constructor')).toBe(false)
  expect(hasPath(record, 'toString')).toBe(true)
})

test('a records path unwraps each element with [*] and flattens the lists nested [*] reach', async () => {
  const { records } = await readAll(
    build(spec({ path: '/grouped', records: 'groups[*].items[*].item', pagination: undefined })),
  )
  expect(records.map((r) => r.id)).toEqual([1, 2, 3, 4, 5])
  expect(records[0]!.author).toBe('user0')
})

test('a sync of records under a wildcard path, killed mid-read, resumes from what it saved', async () => {
  const connector = build(
    spec({
      path: '/grouped-paged',
      records: 'groups[*].items[*].item',
      incremental: { cursorField: 'updated_at', param: 'since', order: 'asc' },
    }),
  )
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const killed: unknown[] = []
  let saved: unknown
  for await (const message of connector.read(ctx(), { stream: stream!, state: undefined })) {
    if (message.type === 'records') killed.push(...message.records.map((r) => r.id))
    if (message.type !== 'checkpoint') continue
    saved = message.state
    break
  }
  expect(killed).toEqual([1, 2])

  const resumed = await readAll(connector, saved)
  expect(resumed.records.map((r) => r.id)).toEqual([2, 3, 4, 5])
  expect(resumed.records[0]).toMatchObject({ id: 2, author: 'user1', labels: ['a', 'b'] })
})

test('readFirst takes the first path that is set, skipping missing, null and empty strings while keeping an empty list', () => {
  const record = { updatedAt: null, archivedAt: '', createdAt: '2026-01-01', tags: [] as string[] }
  expect(readFirst(record, ['updatedAt', 'archivedAt', 'createdAt'])).toBe('2026-01-01')
  expect(readFirst(record, ['missing', 'updatedAt'])).toBeNull()
  expect(readFirst(record, ['tags', 'createdAt'])).toEqual([])
})

test('a list of paths in fields fills the column from the first one that is set', async () => {
  const { records } = await readAll(build(spec({ fields: { author: ['closed_at', 'user.login'] } })))
  expect(records.map((r) => r.author)).toEqual(['user0', 'user1', 'user0', 'user1', 'user0'])
  const fallback = await readAll(build(spec({ fields: { author: ['closed_at', 'title'] } })))
  expect(fallback.records[0]).toMatchObject({ author: 'Item 1', title: 'Item 1' })
})

test('the connector test names every path of a coalesced field the API never sends', async () => {
  const result = await testConnector(build(spec({ fields: { author: ['owner.login', 'creator'] } })), ctx())
  const [stream] = result.streams
  expect(stream!.warnings.join('\n')).toContain(
    "Not in the API's response: author (from owner.login or creator)",
  )
  const sent = await testConnector(build(spec({ fields: { author: ['owner.login', 'user.login'] } })), ctx())
  expect(sent.streams[0]!.warnings.join('\n')).not.toContain('author')
  expect(sent.streams[0]!.unmappedFields).not.toContain('user')
})

test('JSON Schema properties map to DuckDB column types', () => {
  expect(columnType({ type: 'string' })).toBe('VARCHAR')
  expect(columnType({ type: ['null', 'string'], format: 'date-time' })).toBe('TIMESTAMP')
  expect(columnType({ type: 'string', format: 'date' })).toBe('DATE')
  expect(columnType({ type: ['null', 'integer'] })).toBe('BIGINT')
  expect(columnType({ type: 'number' })).toBe('DOUBLE')
  expect(columnType({ type: 'boolean' })).toBe('BOOLEAN')
  expect(columnType({ type: 'object' })).toBe('JSON')
  expect(columnType({ type: ['string', 'integer'] })).toBe('VARCHAR')
})

test('schemas can be inferred from sample records', () => {
  const schema = inferSchema([
    { id: 1, price: 2, name: 'a', at: '2026-01-01T00:00:00Z', tags: ['x'], owner: { id: 7 } },
    { id: 2, price: 2.5, name: null, at: '2026-01-02T10:00:00Z', tags: [], owner: null },
  ])
  expect(schema.properties).toEqual({
    id: { type: 'integer' },
    price: { type: 'number' },
    name: { type: ['null', 'string'] },
    at: { type: 'string', format: 'date-time' },
    tags: { type: 'array', items: { type: 'string' } },
    owner: { type: ['null', 'object'], properties: { id: { type: 'integer' } } },
  })
})

test("a key that isn't unique is reported as such, not as broken pagination", async () => {
  const facts = (primaryKey: string[]) =>
    build(
      spec({
        path: '/facts',
        records: 'data',
        primaryKey,
        schema: { type: 'object', properties: { fact: { type: 'string' } } },
        fields: {},
        pagination: { type: 'page', param: 'page' },
      }),
    )
  const keyed = (await testConnector(facts(['fact']), ctx())).streams[0]!
  expect(keyed.complete).toBe(true)
  expect(keyed.warnings).toEqual([
    '1 record reuses a primary key seen earlier (for example "Cats purr."). The key isn\'t unique, so these records collapse into one row when syncing. Use a unique key, or for a full-refresh stream with no stable id, leave primaryKey empty.',
  ])

  const unkeyed = (await testConnector(facts([]), ctx())).streams[0]!
  expect(unkeyed).toMatchObject({ records: 4, warnings: [] })
})

test('a partition named like a member every object has is a text column', () => {
  const parsed = parseConnectorSpec({
    id: 'tracker',
    name: 'Tracker',
    hosts: ['example.com'],
    baseUrl: 'https://example.com',
    config: [{ key: 'accounts', label: 'Accounts', type: 'list' }],
    streams: [
      {
        name: 'issue',
        path: '/{{ partition.constructor }}/issues',
        partition: { type: 'list', name: 'constructor', config: 'accounts' },
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  expect(Object.entries(parsed.facts.streams[0]!.stream.columns)).toEqual([
    ['constructor', 'VARCHAR'],
    ['id', 'BIGINT'],
  ])
})

test('a valid spec comes with what it implies: the settings it reads, how each stream syncs and its tables', () => {
  const parsed = parseConnectorSpec({
    id: 'tracker',
    name: 'Tracker',
    hosts: ['example.com'],
    baseUrl: 'https://{{ config.workspace }}.example.com',
    config: [
      { key: 'workspace', label: 'Workspace', type: 'string' },
      { key: 'token', label: 'Token', type: 'secret' },
      { key: 'repositories', label: 'Repositories', type: 'list' },
      { key: 'unused', label: 'Unused', type: 'string' },
    ],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'issue',
        path: '/{{ partition.repository }}/issues',
        partition: { type: 'list', name: 'repository', config: 'repositories' },
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            updated_at: { type: 'string', format: 'date-time' },
            labels: {
              type: 'array',
              singular: 'label',
              items: { type: 'object', properties: { name: { type: 'string' } } },
            },
          },
        },
        incremental: { cursorField: 'updated_at', param: 'since' },
      },
      {
        name: 'issue_label',
        path: '/labels',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  const { configKeys, streams } = parsed.facts
  expect([...configKeys].sort()).toEqual(['repositories', 'token', 'workspace'])
  const summary = streams.map(({ stream, layout }) => ({
    stream: stream.name,
    syncMode: stream.syncMode,
    tables: [layout.table.name, ...layout.children.map((child) => child.name)],
  }))
  expect(summary).toEqual([
    { stream: 'issue', syncMode: 'incremental', tables: ['issue', 'issue_labels'] },
    { stream: 'issue_label', syncMode: 'snapshot', tables: ['issue_label'] },
  ])
  expect(streams[0]!.layout.table).toEqual({
    name: 'issue',
    columns: { repository: 'VARCHAR', id: 'BIGINT', updated_at: 'TIMESTAMP' },
    primaryKey: ['repository', 'id'],
  })
})

test('a boolean setting validates, and holds its default, or false, when nothing sets it', () => {
  const booleanSpec = (field: Record<string, unknown>) => ({
    ...spec({ params: { include_archived: '{{ config.include_archived }}' } }),
    config: [
      { key: 'token', label: 'Token', type: 'secret', required: true },
      { key: 'include_archived', label: 'Include archived', type: 'boolean', ...field },
    ],
  })
  const withDefault = parseConnectorSpec(booleanSpec({ default: true }))
  if ('problems' in withDefault) throw new Error(withDefault.problems.map((p) => p.message).join('\n'))
  expect(withDefault.spec.config[1]).toEqual({
    key: 'include_archived',
    label: 'Include archived',
    type: 'boolean',
    default: true,
  })
  expect(fieldDefault(withDefault.spec.config[1]!)).toBe(true)
  const withoutDefault = parseConnectorSpec(booleanSpec({}))
  if ('problems' in withoutDefault) throw new Error(withoutDefault.problems.map((p) => p.message).join('\n'))
  expect(fieldDefault(withoutDefault.spec.config[1]!)).toBe(false)
  const textDefault = parseConnectorSpec({
    ...booleanSpec({}),
    config: [{ key: 'region', label: 'Region', type: 'string', default: 'eu' }],
  })
  expect('problems' in textDefault && textDefault.problems.map((p) => p.path)).toEqual([
    ['config', 0, 'default'],
  ])
})

test('a connector id may start with a digit, like 7shifts', () => {
  expect('spec' in parseConnectorSpec({ ...spec({}), id: '7shifts' })).toBe(true)
  expect('problems' in parseConnectorSpec({ ...spec({}), id: '_shifts' })).toBe(true)
})

function browserSpec(browser: Record<string, unknown> = { startPage: `${base}/` }): ConnectorSpecInput {
  return { ...spec({}), transport: 'browser', browser } as ConnectorSpecInput
}

test('a connector reads over HTTP unless it says otherwise', () => {
  const parsed = parseConnectorSpec(spec({}))
  expect('spec' in parsed && parsed.spec.transport).toBe('http')
})

test('a browser connector names the page its requests are sent from, paced by default', () => {
  const parsed = parseConnectorSpec(browserSpec())
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  expect(parsed.spec.transport).toBe('browser')
  expect(parsed.spec.browser).toMatchObject({ startPage: `${base}/`, delayMs: 1000 })
})

test('a browser field on an HTTP connector is refused, and a browser connector needs its start page', () => {
  const onHttp = parseConnectorSpec({ ...spec({}), browser: { startPage: `${base}/` } } as ConnectorSpecInput)
  expect('problems' in onHttp && onHttp.problems.map((p) => p.path)).toEqual([['browser']])
  const noPage = parseConnectorSpec(browserSpec({}))
  expect('problems' in noPage && noPage.problems.map((p) => p.path)).toEqual([['browser', 'startPage']])
})

test("a browser connector's start page is within its hosts", () => {
  const parsed = parseConnectorSpec(browserSpec({ startPage: 'https://elsewhere.example.com/' }))
  expect('problems' in parsed && parsed.problems).toEqual([
    { path: ['hosts'], message: 'hosts must include the start page host "elsewhere.example.com"' },
  ])
})

test("a browser connector's pace stays between the runtime's floor and cap", () => {
  for (const delayMs of [0, 100, 600_000]) {
    const parsed = parseConnectorSpec(browserSpec({ startPage: `${base}/`, delayMs }))
    expect('problems' in parsed && parsed.problems.map((p) => p.path)).toEqual([['browser', 'delayMs']])
  }
})

test('a browser connector that needs a sign-in says how a sync tells it is still signed in', () => {
  const byPage = parseConnectorSpec(
    browserSpec({ startPage: `${base}/`, signedIn: { page: `${base}/account`, loginPath: '/login' } }),
  )
  if ('problems' in byPage) throw new Error(byPage.problems.map((p) => p.message).join('\n'))
  expect(byPage.spec.transport === 'browser' && byPage.spec.browser.signedIn).toEqual({
    page: `${base}/account`,
    loginPath: '/login',
  })
  const byRequest = parseConnectorSpec(
    browserSpec({ startPage: `${base}/`, signedIn: { request: '/api/me' } }),
  )
  if ('problems' in byRequest) throw new Error(byRequest.problems.map((p) => p.message).join('\n'))
  expect(byRequest.spec.transport === 'browser' && byRequest.spec.browser.signedIn).toEqual({
    request: '/api/me',
    status: [200],
  })
})

test("a sign-in check needs its condition, and its page is within the connector's hosts", () => {
  const noCondition = parseConnectorSpec(
    browserSpec({ startPage: `${base}/`, signedIn: { page: `${base}/account` } }),
  )
  expect('problems' in noCondition && noCondition.problems.map((p) => p.path)).toEqual([
    ['browser', 'signedIn'],
  ])
  const elsewhere = parseConnectorSpec(
    browserSpec({
      startPage: `${base}/`,
      signedIn: { page: 'https://elsewhere.example.com/account', loginPath: '/login' },
    }),
  )
  expect('problems' in elsewhere && elsewhere.problems).toEqual([
    { path: ['hosts'], message: 'hosts must include the sign-in check page host "elsewhere.example.com"' },
  ])
})

test('a browser connector lists the script hosts its pages need and each stream the POSTs it sends, none by default', () => {
  const plain = parseConnectorSpec(browserSpec())
  expect('spec' in plain && plain.spec.transport === 'browser' && plain.spec.browser).toMatchObject({
    scriptHosts: [],
  })
  expect('spec' in plain && plain.spec.streams[0]?.posts).toBeUndefined()
  const search = { posts: [{ path: '/api/search', reads: 'Searches invoices; changes nothing' }] }
  const listed = parseConnectorSpec({
    ...browserSpec({ startPage: `${base}/`, scriptHosts: ['cdn.example-cdn.com'] }),
    streams: spec(search).streams,
  })
  if ('problems' in listed) throw new Error(listed.problems.map((p) => p.message).join('\n'))
})

test("a browser connector's POST stream needs its path among its own POSTs the user approves", () => {
  const post = { method: 'POST' as const, path: '/search', body: {} }
  const unlisted = parseConnectorSpec({ ...browserSpec(), streams: spec(post).streams })
  expect('problems' in unlisted && unlisted.problems.map((p) => p.path)).toEqual([['streams', 0, 'method']])
  const listed = parseConnectorSpec({
    ...browserSpec({ startPage: `${base}/` }),
    streams: spec({ ...post, posts: [{ path: '/search', reads: 'Searches; changes nothing' }] }).streams,
  })
  if ('problems' in listed) throw new Error(listed.problems.map((p) => p.message).join('\n'))
})

test("an HTTP connector's stream without a script has no posts: they are a scraper's or a script's", () => {
  const parsed = parseConnectorSpec(spec({ posts: [{ path: '/search', reads: 'Searches' }] }))
  expect('problems' in parsed && parsed.problems.map((p) => p.path)).toEqual([['streams', 0, 'posts']])
})

test('a script host is a host name, and an approved POST a path with nothing to fill in', () => {
  const parsed = parseConnectorSpec({
    ...browserSpec({ startPage: `${base}/`, scriptHosts: ['https://cdn.example.com/lib.js'] }),
    streams: spec({ posts: [{ path: '/search/{{ config.kind }}', reads: 'Searches' }] }).streams,
  })
  expect('problems' in parsed && parsed.problems.map((p) => p.path)).toEqual([
    ['streams', 0, 'posts', 0, 'path'],
    ['browser', 'scriptHosts', 0],
  ])
})

type StreamInput = ConnectorSpecInput['streams'][number]

const PAGE_STREAM = {
  name: 'invoice',
  path: '/invoices',
  primaryKey: ['id'],
  schema: {
    type: 'object',
    properties: { id: { type: 'integer' }, number: { type: 'string' }, link: { type: 'string' } },
  },
  page: {
    waitFor: 'table.invoices',
    items: 'table.invoices tbody tr',
    fields: { id: 'td.id', number: 'td.number', link: { selector: 'a', attribute: 'href' } },
    next: 'a[rel=next]',
  },
} satisfies StreamInput

function pageSpec(stream: StreamInput = PAGE_STREAM): ConnectorSpecInput {
  return { ...browserSpec(), auth: { type: 'none' }, config: [], streams: [stream] } as ConnectorSpecInput
}

function refusedPaths(input: ConnectorSpecInput) {
  const parsed = parseConnectorSpec(input)
  return 'problems' in parsed ? parsed.problems.map((p) => p.path) : []
}

test('a browser connector reads a stream from the page, a snapshot', async () => {
  const [discovered] = await build(pageSpec()).discover(ctx(), { landed: [] })
  expect(discovered).toMatchObject({ name: 'invoice', syncMode: 'snapshot', primaryKey: ['id'] })
})

test('a stream read from the page is refused on an HTTP connector', () => {
  const onHttp = { ...spec({}), streams: [PAGE_STREAM] } as ConnectorSpecInput
  expect(refusedPaths(onHttp)).toEqual([['streams', 0, 'page']])
})

test('a stream read from the page is never incremental', () => {
  const incremental = { ...PAGE_STREAM, incremental: { cursorField: 'number' } }
  expect(refusedPaths(pageSpec(incremental))).toEqual([['streams', 0, 'incremental']])
})

test('a stream read from the page pages by its next link or a page number in the URL, not both', () => {
  const { next: _, ...unlinked } = PAGE_STREAM.page
  const numbered = { ...PAGE_STREAM, page: unlinked, pagination: { type: 'page' as const, param: 'page' } }
  expect(refusedPaths(pageSpec(numbered))).toEqual([])
  const both = { ...PAGE_STREAM, pagination: { type: 'page' as const, param: 'page' } }
  expect(refusedPaths(pageSpec(both))).toEqual([['streams', 0, 'pagination']])
  const cursor = {
    ...PAGE_STREAM,
    page: unlinked,
    pagination: { type: 'cursor' as const, path: 'next', param: 'c' },
  }
  expect(refusedPaths(pageSpec(cursor))).toEqual([['streams', 0, 'pagination']])
})

test('a stream read from the page takes its records from the page, by GET', () => {
  expect(refusedPaths(pageSpec({ ...PAGE_STREAM, records: 'items' }))).toEqual([['streams', 0, 'records']])
  expect(refusedPaths(pageSpec({ ...PAGE_STREAM, method: 'POST' as const, body: {} }))).toEqual([
    ['streams', 0, 'method'],
  ])
  expect(refusedPaths(pageSpec({ ...PAGE_STREAM, page: { ...PAGE_STREAM.page, fields: {} } }))).toEqual([
    ['streams', 0, 'page', 'fields'],
  ])
})

test('a browser stream marks the columns besides its primary key that every record must have', () => {
  const marked = parseConnectorSpec(pageSpec({ ...PAGE_STREAM, required: ['number'] }))
  if ('problems' in marked) throw new Error(marked.problems.map((p) => p.message).join('\n'))
  expect(marked.spec.streams[0]?.required).toEqual(['number'])
})

test('a required column is one of the stream, not of its primary key, and only on a browser connector', () => {
  expect(refusedPaths(pageSpec({ ...PAGE_STREAM, required: ['amount'] }))).toEqual([
    ['streams', 0, 'required', 0],
  ])
  expect(refusedPaths(pageSpec({ ...PAGE_STREAM, required: ['number', 'id'] }))).toEqual([
    ['streams', 0, 'required', 1],
  ])
  const { page: _, ...requested } = PAGE_STREAM
  const onHttp = { ...spec({}), streams: [{ ...requested, required: ['number'] }] } as ConnectorSpecInput
  expect(refusedPaths(onHttp)).toEqual([['streams', 0, 'required']])
})

test('incremental streams still need a primary key', () => {
  const result = parseConnectorSpec(
    spec({
      primaryKey: [],
      incremental: { cursorField: 'updated_at', param: 'since', format: 'iso', lookbackSeconds: 0 },
    }),
  )
  expect('problems' in result && result.problems.map((p) => p.path)).toEqual([['streams', 0, 'primaryKey']])
})

test('hasPath tells a field set to null from one that is missing', () => {
  const record = { a: { b: null }, list: [{ c: 1 }, { d: 2 }] }
  expect(hasPath(record, 'a.b')).toBe(true)
  expect(hasPath(record, 'a.x')).toBe(false)
  expect(hasPath(record, 'list[*].c')).toBe(true)
  expect(hasPath(record, 'list[1].c')).toBe(false)
  expect(hasPath(record, 'list[5]')).toBe(false)
  expect(hasPath(null, 'a')).toBe(false)
})

test("auth's extra templates are checked like its credential: a key that isn't a secret setting is refused", () => {
  const extra = (headers: Record<string, string>) => ({
    ...spec({}),
    auth: { type: 'bearer' as const, token: '{{ secrets.token }}', extra: { headers } },
  })
  expect(refusedPaths(extra({ 'X-Account': '{{ secrets.token }}' }))).toEqual([])
  expect(refusedPaths(extra({ 'X-Account': '{{ secrets.account }}' }))).toEqual([
    ['auth', 'extra', 'headers', 'X-Account'],
  ])
})

test('a key header or query auth sends only when set is not one a sync needs', () => {
  const optional = {
    ...spec({}),
    config: [{ key: 'token', label: 'Token', type: 'secret' as const }],
    auth: { type: 'header' as const, name: 'Authorization', value: 'Bearer {{ secrets.token }}' },
  }
  const parsed = parseConnectorSpec(optional)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  expect([...parsed.facts.configKeys]).toEqual(['token'])
  expect([...parsed.facts.neededKeys]).toEqual([])
})

function problemsOf(input: ConnectorSpecInput) {
  const parsed = parseConnectorSpec(input)
  return 'problems' in parsed ? parsed.problems.map((p) => `${p.path.join('.')}: ${p.message}`) : []
}

test('a secret is read only in auth: anywhere else is refused, naming the site and the auth to use instead', () => {
  const read = '{{ secrets.token }}'
  expect(problemsOf(spec({ params: { api_key: read } }))).toEqual([
    `streams.0.params.api_key: "${read}" reads secrets, which a request param can't: only auth sends a credential. ` +
      'Send it with auth: { "type": "query", "name": "api_key", "value": "{{ secrets.key }}" }, or as ' +
      'auth.extra.params.api_key beside another auth type',
  ])
  expect(problemsOf(spec({ headers: { 'X-Key': read } }))).toEqual([
    `streams.0.headers.X-Key: "${read}" reads secrets, which a request header can't: only auth sends a ` +
      'credential. Send it with auth: { "type": "header", "name": "X-Key", "value": "{{ secrets.key }}" }, or as ' +
      'auth.extra.headers.X-Key beside another auth type',
  ])
  expect(problemsOf({ ...spec({}), headers: { 'X-Key': `Key ${read}` } })).toEqual([
    expect.stringMatching(
      /^headers\.X-Key: "Key {{ secrets\.token }}" reads secrets, which a request header/,
    ),
  ])
  expect(problemsOf(spec({ method: 'POST', body: { auth: { key: read } } }))).toEqual([
    expect.stringContaining(
      "which a request body can't: only auth sends a credential. Send it as a field of auth.extra.body",
    ),
  ])
  const elsewhere = {
    path: `/items/{{ $lowercase(secrets.token) }}`,
    computed: { title: `{{ secrets.token }}` },
    filter: '{{ $length(secrets.token) > 0 }}',
  }
  expect(problemsOf(spec(elsewhere))).toEqual([
    expect.stringMatching(
      /^streams\.0\.path: .* reads secrets, which a URL can't: only auth sends a credential/,
    ),
    expect.stringMatching(
      /^streams\.0\.computed\.title: .* which a computed field can't: what it returns lands in a table/,
    ),
    expect.stringMatching(/^streams\.0\.filter: .* which a filter can't/),
  ])
  expect(problemsOf({ ...spec({}), baseUrl: `${base}/{{ secrets.token }}` })).toEqual([
    expect.stringMatching(/^baseUrl: .* reads secrets, which a URL can't/),
  ])
})

test('a template outside auth that reads the whole input is refused, since it would read secrets', () => {
  for (const whole of [
    '{{ $string($) }}',
    "{{ $lookup($, 'secrets').token }}",
    '{{ $each($, function($v){$v}) }}',
  ]) {
    expect(problemsOf(spec({ params: { q: whole } }))).toEqual([
      `streams.0.params.q: "${whole}" reads the whole input with $ or $$, secrets with it, which a request param ` +
        "can't: read what it needs by name, e.g. {{ config.key }}",
    ])
  }
})

test('auth reads secrets in every part of it, its extras too', () => {
  expect(
    problemsOf({
      ...spec({}),
      config: [
        { key: 'token', label: 'Token', type: 'secret', required: true },
        { key: 'app_key', label: 'App key', type: 'secret', required: true },
      ],
      auth: {
        type: 'header',
        name: 'Authorization',
        value: 'Bearer {{ secrets.token }}',
        extra: {
          headers: { 'X-App': '{{ secrets.app_key }}' },
          params: { app: '{{ $string($) }}' },
          body: { app: '{{ secrets.app_key }}' },
        },
      },
    }),
  ).toEqual([])
})
