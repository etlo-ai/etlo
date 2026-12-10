import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import {
  connectorFromSpec,
  parseConnectorSpec,
  type ConnectorSpecInput,
  type HttpConnectorSpecInput,
} from './interpreter.ts'
import { setPath } from './paths.ts'
import { GRAPHQL_EXAMPLE_SPEC, SEARCH_EXAMPLE_STREAM } from './reference.ts'
import { testConnector } from '../testing.ts'
import { noDial, type Connector, type ConnectorContext } from '../connector.ts'

const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString()
const ISSUES = Array.from({ length: 7 }, (_, i) => ({
  id: `iss_${i + 1}`,
  title: `Issue ${i + 1}`,
  updatedAt: day(i + 1),
  state: { name: 'Todo' },
}))
const CONTACTS = Array.from({ length: 5 }, (_, i) => ({
  id: String(100 + i),
  properties: { email: `c${i}@example.com`, lastmodifieddate: day(i + 1) },
  updatedAt: day(i + 1),
}))

interface Seen {
  method: string
  path: string
  search: string
  contentType: string | null
  body: any
}
let seen: Seen[] = []

let server: ReturnType<typeof Bun.serve>
let base: string

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body: any = request.method === 'POST' ? await request.json() : null
      seen.push({
        method: request.method,
        path: url.pathname,
        search: url.search,
        contentType: request.headers.get('content-type'),
        body,
      })
      if (request.headers.get('authorization') !== 'lin_key') return new Response('nope', { status: 401 })
      switch (url.pathname) {
        case '/graphql': {
          if (body.query.includes('bogus')) {
            return Response.json({
              data: null,
              errors: [{ message: 'Cannot query field "bogus" on type "Issue".' }],
            })
          }
          const { after, filter } = body.variables ?? {}
          const items = filter?.updatedAt?.gt
            ? ISSUES.filter((i) => i.updatedAt > filter.updatedAt.gt)
            : ISSUES
          const start = after ? Number(after) : 0
          const nodes = items.slice(start, start + 3)
          const pageInfo = { hasNextPage: start + 3 < items.length, endCursor: String(start + nodes.length) }
          return Response.json({ data: { issues: { nodes, pageInfo } } })
        }
        case '/crm/v3/objects/contacts/search': {
          const filter = body.filterGroups[0].filters[0]
          if (filter.propertyName !== 'lastmodifieddate' || filter.operator !== 'GTE') {
            return new Response('bad filter', { status: 400 })
          }
          const since = Number(filter.value)
          const items = CONTACTS.filter((c) => Date.parse(c.updatedAt) >= since)
          const start = body.after ? Number(body.after) : 0
          const next =
            start + body.limit < items.length ? { next: { after: String(start + body.limit) } } : undefined
          return Response.json({
            total: items.length,
            results: items.slice(start, start + body.limit),
            paging: next,
          })
        }
        case '/offset': {
          const { skip, take } = body.page
          return Response.json({ rows: ISSUES.slice(skip, skip + take) })
        }
        case '/echo':
          return Response.json([{ id: 1 }])
        case '/rest': {
          const page = Number(url.searchParams.get('page') ?? 1)
          return Response.json({ items: ISSUES.slice((page - 1) * 3, page * 3) })
        }
        default:
          return new Response('not found', { status: 404 })
      }
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  seen = []
})

const ctx = (config: Record<string, unknown> = {}): ConnectorContext => ({
  config,
  secrets: { api_key: 'lin_key' },
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: new AbortController().signal,
})

type StreamInput = ConnectorSpecInput['streams'][number]

function spec(streams: StreamInput[], extra: Partial<HttpConnectorSpecInput> = {}): ConnectorSpecInput {
  return {
    ...GRAPHQL_EXAMPLE_SPEC,
    hosts: ['127.0.0.1'],
    baseUrl: base,
    streams,
    ...extra,
  }
}

function build(input: ConnectorSpecInput): Connector {
  const parsed = parseConnectorSpec(input)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function readAll(connector: Connector, state?: unknown, context = ctx()) {
  const [stream] = await connector.discover(context, { landed: [] })
  const records: Record<string, unknown>[] = []
  let checkpoint: unknown
  for await (const message of connector.read(context, { stream: stream!, state })) {
    if (message.type === 'records') records.push(...message.records)
    else if (message.type === 'checkpoint') checkpoint = message.state
  }
  return { records, checkpoint }
}

const linear = GRAPHQL_EXAMPLE_SPEC.streams[0]!

test('a GraphQL stream pages through the body cursor, stops on hasNextPage, and filters incrementally in the variables', async () => {
  const connector = build(spec([linear]))
  const first = await readAll(connector)
  expect(first.records.map((r) => r.id)).toEqual(ISSUES.map((i) => i.id))
  expect(first.records[0]).toMatchObject({
    title: 'Issue 1',
    state: 'Todo',
    updated_at: '2026-01-01T00:00:00.000000Z',
  })
  expect(first.checkpoint).toEqual({ partitions: { '{}': { cursor: '2026-01-07T00:00:00.000000Z' } } })

  expect(seen.map((s) => [s.method, s.path, s.search, s.contentType])).toEqual(
    Array.from({ length: 3 }, () => ['POST', '/graphql', '', 'application/json']),
  )
  expect(seen.map((s) => s.body.variables)).toEqual([{}, { after: '3' }, { after: '6' }])
  expect(seen[0]!.body.query).toBe(linear.body!.query)

  seen = []
  const changed = await readAll(connector, { partitions: { '{}': { cursor: day(5) } } })
  expect(changed.records.map((r) => r.id)).toEqual(['iss_5', 'iss_6', 'iss_7'])
  const since = new Date(Date.parse(day(5)) - 60_000).toISOString()
  expect(seen.map((s) => s.body.variables)).toEqual([{ filter: { updatedAt: { gt: since } } }])
})

test('a GraphQL error in a 200 response fails the sync with its message', async () => {
  const broken = { ...linear, body: { query: '{ issues { nodes { bogus } } }' } }
  await expect(readAll(build(spec([broken])))).rejects.toThrow(
    'streams.issue: the API returned an error: Cannot query field "bogus" on type "Issue".',
  )
  const result = await testConnector(build(spec([broken])), ctx())
  expect(result.streams[0]!.error).toContain('Cannot query field "bogus"')
  expect(result.requests[0]!.method).toBe('POST')
})

test('a HubSpot-style search stream pages via paging.next.after and replaces the filter value with the cursor', async () => {
  const connector = build(
    spec([{ ...SEARCH_EXAMPLE_STREAM, body: { ...SEARCH_EXAMPLE_STREAM.body, limit: 2 } }]),
  )
  const first = await readAll(connector)
  expect(first.records.map((r) => r.id)).toEqual(['100', '101', '102', '103', '104'])
  expect(first.records[0]).toMatchObject({
    email: 'c0@example.com',
    updated_at: '2026-01-01T00:00:00.000000Z',
  })
  expect(first.checkpoint).toEqual({ partitions: { '{}': { cursor: '2026-01-05T00:00:00.000000Z' } } })
  expect(seen.map((s) => [s.body.after, s.body.filterGroups[0].filters[0].value])).toEqual([
    [undefined, '0'],
    ['2', '0'],
    ['4', '0'],
  ])

  seen = []
  const changed = await readAll(connector, { partitions: { '{}': { cursor: day(4) } } })
  expect(changed.records.map((r) => r.id)).toEqual(['103', '104'])
  expect(seen[0]!.body.filterGroups).toEqual([
    { filters: [{ propertyName: 'lastmodifieddate', operator: 'GTE', value: Date.parse(day(4)) }] },
  ])
  expect(seen[0]!.body.sorts).toEqual(SEARCH_EXAMPLE_STREAM.body!.sorts)
})

test('offset pagination can write numbers into the body', async () => {
  const stream: StreamInput = {
    ...linear,
    path: '/offset',
    body: { page: {} },
    records: 'rows',
    pagination: { type: 'offset', in: 'body', param: 'page.skip', limitParam: 'page.take', limit: 3 },
    incremental: undefined,
  }
  const { records } = await readAll(build(spec([stream])))
  expect(records).toHaveLength(7)
  expect(seen.map((s) => s.body.page)).toEqual([
    { skip: 0, take: 3 },
    { skip: 3, take: 3 },
    { skip: 6, take: 3 },
  ])
})

test("templates render inside nested body objects and arrays, keeping the JSON structure, and auth's extra body joins it", async () => {
  const stream: StreamInput = {
    name: 'echo',
    method: 'POST',
    path: '/echo',
    partition: { type: 'list', name: 'teamId', values: ['ENG'] },
    body: {
      query: 'query($team: String!) { team(id: $team) { id } }',
      variables: {
        team: '{{ partition.teamId }}',
        first: '{{ config.page_size }}',
        filter: {
          and: [
            { name: { eq: 'team {{ config.label }}' } },
            { tags: ['{{ config.label }}', 'fixed', 3, true, null] },
          ],
        },
      },
    },
    primaryKey: ['id'],
    schema: { type: 'object', properties: { id: { type: 'integer' } } },
  }
  const config = [
    { key: 'api_key', label: 'API key', type: 'secret' as const },
    { key: 'page_size', label: 'Page size', type: 'number' as const },
    { key: 'label', label: 'Label', type: 'string' as const },
  ]
  const auth = {
    type: 'header' as const,
    name: 'Authorization',
    value: '{{ secrets.api_key }}',
    extra: { body: { token: 'Key {{ secrets.api_key }}' } },
  }
  await readAll(build(spec([stream], { config, auth })), undefined, ctx({ page_size: 50, label: 'core' }))
  expect(seen[0]!.body).toEqual({
    query: 'query($team: String!) { team(id: $team) { id } }',
    variables: {
      team: 'ENG',
      first: 50,
      filter: { and: [{ name: { eq: 'team core' } }, { tags: ['core', 'fixed', 3, true, null] }] },
    },
    token: 'Key lin_key',
  })
})

test('GET streams send the same requests as before: no method, body or content type', async () => {
  const rest: StreamInput = {
    name: 'issues',
    path: '/rest',
    params: { state: 'all' },
    records: 'items',
    primaryKey: ['id'],
    schema: {
      type: 'object',
      properties: { id: { type: 'string' }, updated_at: { type: 'string', format: 'date-time' } },
    },
    fields: { updated_at: 'updatedAt' },
    pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 3 },
    incremental: { cursorField: 'updated_at', param: 'since', format: 'unix' },
  }
  const parsed = parseConnectorSpec(spec([rest]))
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  expect(parsed.spec.streams[0]).toMatchObject({
    method: 'GET',
    pagination: { in: 'query' },
    incremental: { in: 'query' },
  })
  expect(parsed.spec.streams[0]!.body).toBeUndefined()

  const requests: RequestInit[] = []
  const recording = {
    ...ctx(),
    fetch: ((input: string, init: RequestInit) => (requests.push(init), fetch(input, init))) as typeof fetch,
  }
  const connector = connectorFromSpec(parsed.spec)
  const { records } = await readAll(connector, { partitions: { '{}': { cursor: day(1) } } }, recording)
  expect(records).toHaveLength(7)
  expect(seen.map((s) => [s.method, s.search, s.contentType, s.body])).toEqual([
    ['GET', '?state=all&since=1767225600&page=1&per_page=3', null, null],
    ['GET', '?state=all&since=1767225600&page=2&per_page=3', null, null],
    ['GET', '?state=all&since=1767225600&page=3&per_page=3', null, null],
  ])
  expect(requests.every((init) => Object.keys(init).join() === 'headers,signal')).toBe(true)
})

test('body mistakes are spec problems at the field to fix', () => {
  const paths = (input: ConnectorSpecInput) => {
    const parsed = parseConnectorSpec(input)
    return 'problems' in parsed ? parsed.problems.map((p) => p.path) : []
  }
  expect(paths(spec([{ ...linear, method: 'GET' }]))).toEqual([['streams', 0, 'method']])
  const params = [
    ['streams', 0, 'pagination', 'param'],
    ['streams', 0, 'incremental', 'param'],
  ]
  expect(paths(spec([{ ...linear, body: undefined }]))).toEqual(params)
  expect(paths(spec([{ ...linear, body: { query: '{ x }', variables: 'oops' } }]))).toEqual(params)
  expect(
    paths(
      spec([
        {
          ...SEARCH_EXAMPLE_STREAM,
          incremental: { ...SEARCH_EXAMPLE_STREAM.incremental!, param: 'filterGroups[*].value' },
        },
      ]),
    ),
  ).toEqual([['streams', 0, 'incremental', 'param']])
  expect(
    paths(
      spec([
        { ...linear, body: { query: '{{ config.missing }}', variables: { team: '{{ partition.team }}' } } },
      ]),
    ),
  ).toEqual([
    ['streams', 0, 'body', 'query'],
    ['streams', 0, 'body', 'variables', 'team'],
  ])
})

test('setPath creates missing objects and arrays and refuses to write through other values', () => {
  const body: Record<string, unknown> = { a: { keep: 1 } }
  setPath(body, 'a.b.c', 'x')
  setPath(body, 'list[1].value', 2)
  setPath(body, 'grid[0][1]', true)
  expect(body).toEqual({
    a: { keep: 1, b: { c: 'x' } },
    list: [undefined, { value: 2 }],
    grid: [[undefined, true]],
  })
  expect(() => setPath(body, 'a.keep.deeper', 1)).toThrow('a.keep in the body is a number, not an object')
  expect(() => setPath(body, 'a[0]', 1)).toThrow('a in the body is an object, not an array')
})
