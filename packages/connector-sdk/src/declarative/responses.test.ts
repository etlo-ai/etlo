import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import {
  noDial,
  errorMessage,
  type Connector,
  type ConnectorContext,
  type ReadMessage,
} from '../connector.ts'
import { partitionKey } from './partitions.ts'

const REPOS = ['acme/api', 'acme/empty', 'acme/gone', 'acme/web']
const issuesOf = () =>
  [1, 2].map((number) => ({ number, updated_at: new Date(Date.UTC(2026, 0, number)).toISOString() }))

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []
let reposStatus = 200

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(url.pathname)
      if (url.pathname === '/repos') {
        if (reposStatus !== 200) return Response.json({ message: 'Not Found' }, { status: reposStatus })
        return Response.json(REPOS.map((full_name) => ({ full_name })))
      }
      const issues = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (issues?.[1] === 'acme/empty') {
        return Response.json({ message: 'Git Repository is empty.' }, { status: 409 })
      }
      if (issues?.[1] === 'acme/gone') return Response.json({ message: 'Not Found' }, { status: 404 })
      if (issues) return Response.json(issuesOf())
      if (url.pathname.startsWith('/flaky/')) {
        if (url.searchParams.get('page') !== '1') {
          return Response.json({ message: 'Not Found' }, { status: 404 })
        }
        if (url.pathname === '/flaky/repos') return Response.json([{ full_name: 'acme/api' }])
        return Response.json(issuesOf())
      }
      const comments = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname)
      if (comments) return Response.json([{ id: Number(comments[2]) }])
      if (url.pathname.startsWith('/denied/')) {
        return Response.json({ message: 'Forbidden' }, { status: 403 })
      }
      const late = /^\/late\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (late?.[1] === 'acme/api') return Response.json(issuesOf())
      if (late) return Response.json({ message: 'Forbidden' }, { status: 403 })
      const archived = /^\/archived\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (archived && url.searchParams.get('archived') === 'true') return Response.json(issuesOf())
      if (archived?.[1] === 'acme/gone') return Response.json({ message: 'Not Found' }, { status: 404 })
      if (archived) return Response.json({ message: 'Forbidden' }, { status: 403 })
      if (url.pathname === '/graphql') {
        const key = request.headers.get('authorization')
        return Response.json({ data: null, errors: [{ message: `invalid api key ${key}` }] })
      }
      return new Response('not found', { status: 404 })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  reposStatus = 200
})

function context(config: Record<string, unknown> = {}) {
  const logs: string[] = []
  const ctx: ConnectorContext = {
    config,
    secrets: {},
    fetch: globalThis.fetch,
    dial: noDial,
    log: (message) => logs.push(message),
    debug: () => {},
    signal: new AbortController().signal,
  }
  return { ctx, logs }
}

const skipEmptyAndGone: ConnectorSpecInput['responseRules'] = [
  { status: [409], action: 'skip', message: 'the repository is empty' },
  { status: [404], action: 'skip', message: 'the repository was deleted or renamed' },
]

const issues = (extra: Partial<ConnectorSpecInput['streams'][number]> = {}) => ({
  name: 'issues',
  path: '/repos/{{ partition.repository }}/issues',
  partition: { type: 'list' as const, name: 'repository', values: REPOS },
  primaryKey: ['number'],
  schema: {
    type: 'object' as const,
    properties: {
      number: { type: 'integer' as const },
      updated_at: { type: 'string' as const, format: 'date-time' },
    },
  },
  incremental: { cursorField: 'updated_at', param: 'since' },
  ...extra,
})

function build(input: Omit<ConnectorSpecInput, 'id' | 'name' | 'hosts' | 'baseUrl'>): Connector {
  const parsed = parseConnectorSpec({
    id: 'code',
    name: 'Code',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    ...input,
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function sync(connector: Connector, ctx: ConnectorContext, states: Record<string, unknown> = {}) {
  const out: Record<
    string,
    { records: Record<string, unknown>[]; checkpoints: unknown[]; skipped: unknown[] }
  > = {}
  for (const stream of await connector.discover(ctx, { landed: [] })) {
    const result = {
      records: [] as Record<string, unknown>[],
      checkpoints: [] as unknown[],
      skipped: [] as unknown[],
    }
    const messages = connector.read(ctx, { stream, state: states[stream.name] }) as AsyncIterable<ReadMessage>
    for await (const message of messages) {
      if (message.type === 'records') result.records.push(...message.records)
      else if (message.type === 'checkpoint') result.checkpoints.push(message.state)
      else if (message.type === 'skipped') result.skipped.push(message.partition ?? 'all')
    }
    out[stream.name] = result
  }
  return out
}

test('a skipped partition is logged, the others are read, and its saved cursor stays as it was', async () => {
  const connector = build({ responseRules: skipEmptyAndGone, streams: [issues()] })
  const { ctx, logs } = context()
  const saved = { cursor: '2025-06-01T00:00:00.000Z' }
  const state = { partitions: { '{"repository":"acme/empty"}': saved } }
  const { issues: read } = await sync(connector, ctx, { issues: state })

  expect(read!.records.map((r) => r.repository)).toEqual(['acme/api', 'acme/api', 'acme/web', 'acme/web'])
  expect(logs).toContain(
    `streams.issues (repository acme/empty): skipped: HTTP 409 from ${base}/repos/acme/empty/issues: the repository is empty`,
  )
  expect(logs.some((line) => line.includes('acme/gone') && line.includes('deleted or renamed'))).toBe(true)
  expect(read!.skipped).toEqual([{ repository: 'acme/empty' }, { repository: 'acme/gone' }])
  const final = read!.checkpoints.at(-1) as { partitions: Record<string, unknown> }
  expect(final.partitions['{"repository":"acme/empty"}']).toEqual(saved)
  expect(final.partitions['{"repository":"acme/gone"}']).toBeUndefined()
  expect(final.partitions['{"repository":"acme/web"}']).toEqual({ cursor: '2026-01-02T00:00:00.000000Z' })
})

const lacksScope: ConnectorSpecInput['responseRules'] = [
  {
    status: [403],
    action: 'skipStream',
    message: 'the token lacks the issues scope; grant it and sync again',
  },
]

test('a skipStream rule on a partitioned stream refused everywhere sends one request, logs once and commits nothing', async () => {
  const connector = build({
    responseRules: lacksScope,
    streams: [issues({ path: '/denied/repos/{{ partition.repository }}/issues' })],
  })
  const { ctx, logs } = context()
  const state = { partitions: { '{"repository":"acme/web"}': { cursor: '2025-06-01T00:00:00.000Z' } } }
  const { issues: read } = await sync(connector, ctx, { issues: state })

  expect(requests).toEqual(['/denied/repos/acme/api/issues'])
  expect(logs).toEqual([
    `streams.issues: skipped: HTTP 403 from ${base}/denied/repos/acme/api/issues: the token lacks the issues scope; grant it and sync again`,
  ])
  expect(read).toEqual({ records: [], checkpoints: [], skipped: ['all'] })
})

test('a skipStream rule matching after a page of the stream was stored fails the sync, naming the stream', async () => {
  const connector = build({
    responseRules: lacksScope,
    streams: [
      issues({
        path: '/late/repos/{{ partition.repository }}/issues',
        partition: { type: 'list', name: 'repository', values: ['acme/api', 'acme/web'] },
      }),
    ],
  })
  const read = sync(connector, context().ctx)
  await expect(read).rejects.toThrow('streams.issues (repository acme/web): HTTP 403 from')
  await expect(read).rejects.toThrow('after 1 page(s) were read')
})

test('a skipStream rule matching after only tombstones of the stream were stored fails the sync too', async () => {
  const connector = build({
    responseRules: [...skipEmptyAndGone, ...lacksScope],
    streams: [
      issues({
        path: '/archived/repos/{{ partition.repository }}/issues',
        partition: { type: 'list', name: 'repository', values: ['acme/gone', 'acme/web'] },
        tombstones: { params: { archived: 'true' } },
      }),
    ],
  })
  const read = sync(connector, context().ctx)
  await expect(read).rejects.toThrow('streams.issues (repository acme/web): HTTP 403 from')
  await expect(read).rejects.toThrow('after 1 page(s) were read')
})

test('a skipStream rule on a parent read for its children ends the parent after one request', async () => {
  const connector = build({
    responseRules: lacksScope,
    streams: [
      issues({ path: '/denied/repos/{{ partition.repository }}/issues' }),
      {
        name: 'comments',
        path: '/repos/{{ partition.repository }}/issues/{{ partition.issue_number }}/comments',
        partition: { type: 'parent', stream: 'issues', values: { issue_number: 'number' } },
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  const { ctx, logs } = context()
  const [, commentsStream] = await connector.discover(ctx, { landed: [] })
  const messages: ReadMessage[] = []
  for await (const message of connector.read(ctx, { stream: commentsStream!, state: undefined })) {
    messages.push(message)
  }
  expect(requests).toEqual(['/denied/repos/acme/api/issues'])
  expect(logs.filter((line) => line.includes('skipped'))).toHaveLength(1)
  expect(messages).toEqual([{ type: 'skipped' }])
})

test('without a skip rule the same 409 fails the sync, naming the partition', async () => {
  const connector = build({ streams: [issues()] })
  await expect(sync(connector, context().ctx)).rejects.toThrow(
    'streams.issues (repository acme/empty): HTTP 409 from',
  )
})

test('a POST response reporting errors fails the sync with the secret the API quotes back masked', async () => {
  const secret = 'REVOKEDKEY456'
  const connector = build({
    config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
    auth: { type: 'header', name: 'Authorization', value: '{{ secrets.api_key }}' },
    streams: [
      {
        name: 'issues',
        method: 'POST',
        path: '/graphql',
        body: { query: '{ issues { id } }' },
        records: 'data.issues',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  const ctx = { ...context().ctx, secrets: { api_key: secret } }
  const failure = await sync(connector, ctx).catch((error: unknown) => errorMessage(error))
  expect(failure).toBe('streams.issues: the API returned an error: invalid api key ***')
})

test("a stream's rules are checked before the connector's", async () => {
  const connector = build({
    responseRules: [
      { status: [404, 409], action: 'fail', message: 'check the repository list in the settings.' },
    ],
    streams: [issues({ responseRules: skipEmptyAndGone })],
  })
  const { issues: read } = await sync(connector, context().ctx)
  expect(read!.records).toHaveLength(4)
})

test('a skipped stream without partitions yields nothing and commits no cursor', async () => {
  reposStatus = 404
  const connector = build({
    responseRules: skipEmptyAndGone,
    streams: [
      {
        name: 'repositories',
        path: '/repos',
        primaryKey: ['full_name'],
        schema: { type: 'object', properties: { full_name: { type: 'string' } } },
      },
    ],
  })
  const { ctx, logs } = context()
  const { repositories: read } = await sync(connector, ctx)
  expect(read).toEqual({ records: [], checkpoints: [], skipped: ['all'] })
  expect(logs.some((line) => line.startsWith('streams.repositories: skipped: HTTP 404'))).toBe(true)
})

test('a parent partition that is skipped gives its children no partitions, and the rest still run', async () => {
  const connector = build({
    responseRules: skipEmptyAndGone,
    streams: [
      issues(),
      {
        name: 'comments',
        path: '/repos/{{ partition.repository }}/issues/{{ partition.issue_number }}/comments',
        partition: { type: 'parent', stream: 'issues', values: { issue_number: 'number' } },
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: { issue_number: { type: 'integer' }, id: { type: 'integer' } },
        },
      },
    ],
  })
  const { ctx } = context()
  const [, commentsStream] = await connector.discover(ctx, { landed: [] })
  const records: Record<string, unknown>[] = []
  const skipped: ReadMessage[] = []
  for await (const message of connector.read(ctx, { stream: commentsStream!, state: undefined })) {
    if (message.type === 'records') records.push(...message.records)
    if (message.type === 'skipped') skipped.push(message)
  }
  expect(skipped).toEqual([{ type: 'skipped' }])
  expect(records.map((r) => `${r.repository}#${r.issue_number}`)).toEqual([
    'acme/api#1',
    'acme/api#2',
    'acme/web#1',
    'acme/web#2',
  ])
})

test("after a skipped parent read, the child's final state keeps every cursor, since its partitions aren't all known", async () => {
  const connector = build({
    responseRules: skipEmptyAndGone,
    streams: [
      issues(),
      {
        name: 'comments',
        path: '/repos/{{ partition.repository }}/issues/{{ partition.issue_number }}/comments',
        partition: { type: 'parent', stream: 'issues', values: { issue_number: 'number' } },
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
        },
        incremental: { cursorField: 'updated_at', param: 'since' },
      },
    ],
  })
  const unfound = partitionKey({ repository: 'acme/empty', issue_number: 1 })
  const found = partitionKey({ repository: 'acme/api', issue_number: 1 })
  const saved = { cursor: '2025-06-01T00:00:00.000Z' }
  const state = { partitions: { [unfound]: saved, [found]: saved } }
  const { ctx } = context()
  const [, commentsStream] = await connector.discover(ctx, { landed: [] })
  const checkpoints: unknown[] = []
  for await (const message of connector.read(ctx, { stream: commentsStream!, state })) {
    if (message.type === 'checkpoint') checkpoints.push(message.state)
  }
  expect(checkpoints.at(-1)).toEqual(state)
})

test('a skip rule matching after the first page fails the read rather than keep part of it', async () => {
  const connector = build({
    responseRules: skipEmptyAndGone,
    streams: [
      {
        name: 'issues',
        path: '/flaky/issues',
        partition: { type: 'list', name: 'repository', values: ['acme/api'] },
        pagination: { type: 'page', param: 'page' },
        primaryKey: ['number'],
        schema: { type: 'object', properties: { number: { type: 'integer' } } },
      },
    ],
  })
  const read = sync(connector, context().ctx)
  await expect(read).rejects.toThrow('streams.issues (repository acme/api): HTTP 404 from')
  await expect(read).rejects.toThrow('after 1 page(s) were read')
})

test("a parent cut short by a skip isn't cached, so its children don't run on part of it", async () => {
  const connector = build({
    responseRules: skipEmptyAndGone,
    streams: [
      {
        name: 'repositories',
        path: '/flaky/repos',
        pagination: { type: 'page', param: 'page' },
        primaryKey: ['full_name'],
        schema: { type: 'object', properties: { full_name: { type: 'string' } } },
      },
      issues({ partition: { type: 'parent', stream: 'repositories', values: { repository: 'full_name' } } }),
    ],
  })
  const { ctx } = context()
  const [repositories, issuesStream] = await connector.discover(ctx, { landed: [] })
  const parentRead = async () => {
    for await (const _ of connector.read(ctx, { stream: repositories!, state: undefined })) continue
  }
  await expect(parentRead()).rejects.toThrow('after 1 page(s) were read')
  requests = []
  const childRead = async () => {
    for await (const _ of connector.read(ctx, { stream: issuesStream!, state: undefined })) continue
  }
  await expect(childRead()).rejects.toThrow('couldn\'t read its parent stream "repositories"')
  expect(requests).toEqual([])
})

test('the spec refuses rules that could not work', () => {
  const paths = (rules: unknown) => {
    const parsed = parseConnectorSpec({
      id: 'code',
      name: 'Code',
      hosts: ['127.0.0.1'],
      baseUrl: 'http://127.0.0.1',
      responseRules: rules,
      streams: [
        { name: 's', path: '/s', schema: { type: 'object', properties: { id: { type: 'string' } } } },
      ],
    })
    return 'problems' in parsed ? parsed.problems.map((p) => p.path) : []
  }
  expect(paths([{ body: '(unclosed', action: 'retry' }])).toEqual([['responseRules', 0, 'body']])
  expect(paths([{ status: [404], action: 'skip', resetHeader: 'X-RateLimit-Reset' }])).toEqual([
    ['responseRules', 0],
  ])
  expect(paths([{ status: [401], action: 'fail' }])).toEqual([['responseRules', 0]])
  expect(paths([{ status: [404], action: 'skip' }])).toEqual([])
})

test("a stream's own rateLimit paces its requests, and the connector's paces the rest", async () => {
  const twoRepos = { type: 'list' as const, name: 'repository', values: ['acme/api', 'acme/web'] }
  const connector = build({
    rateLimit: { requestsPerSecond: 1000 },
    streams: [
      issues({ name: 'fast', partition: twoRepos }),
      issues({ name: 'slow', partition: twoRepos, rateLimit: { requestsPerSecond: 20 } }),
    ],
  })
  const { ctx } = context()
  const waits = { fast: [] as number[], slow: [] as number[] }
  let reading = waits.fast
  ctx.waitingUntil = (until) => reading.push(until - Date.now())
  for (const stream of await connector.discover(ctx, { landed: [] })) {
    reading = stream.name === 'slow' ? waits.slow : waits.fast
    for await (const _ of connector.read(ctx, { stream, state: undefined })) {
    }
  }
  expect(waits.fast.every((ms) => ms <= 1)).toBe(true)
  expect(waits.slow).toHaveLength(2)
  expect(waits.slow.every((ms) => ms > 35)).toBe(true)
})
