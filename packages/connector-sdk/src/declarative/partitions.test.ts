import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { checkStream, partitionKey, PartitionLimitError } from './partitions.ts'
import { testConnector } from '../testing.ts'

const REPOS = ['acme/api', 'acme/web', 'acme/docs'].map((full_name, i) => ({ id: i + 1, full_name }))
const issuesOf = (repo: string) =>
  [1, 2].map((number) => ({
    number,
    title: `${repo} #${number}`,
    updated_at: new Date(Date.UTC(2026, 0, number + (repo.length % 3))).toISOString(),
  }))

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []
let failRepos = false

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/repos') {
        if (failRepos) return new Response('nope', { status: 403 })
        const page = Number(url.searchParams.get('page') ?? 1)
        return Response.json(REPOS.slice((page - 1) * 2, page * 2))
      }
      const issues = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (issues) {
        const since = url.searchParams.get('since')
        return Response.json(issuesOf(issues[1]!).filter((issue) => !since || issue.updated_at > since))
      }
      const comments = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname)
      if (comments) return Response.json([{ id: 1, body: `on ${comments[1]} #${comments[2]}` }])
      return new Response('not found', { status: 404 })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  failRepos = false
})

const ctx = (config: Record<string, unknown> = {}): ConnectorContext => ({
  config,
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: new AbortController().signal,
})

const issuesSchema = {
  type: 'object' as const,
  properties: {
    number: { type: 'integer' as const },
    title: { type: 'string' as const },
    updated_at: { type: 'string' as const, format: 'date-time' },
  },
}

function spec(
  streams: ConnectorSpecInput['streams'],
  config: ConnectorSpecInput['config'] = [],
): ConnectorSpecInput {
  return { id: 'code', name: 'Code', hosts: ['127.0.0.1'], baseUrl: base, config, streams }
}

const repositories: ConnectorSpecInput['streams'][number] = {
  name: 'repositories',
  path: '/repos',
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'integer' }, full_name: { type: 'string' } } },
  pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 2 },
}

const issues = (partition: NonNullable<ConnectorSpecInput['streams'][number]['partition']>, extra = {}) => ({
  name: 'issues',
  path: '/repos/{{ partition.repository }}/issues',
  partition,
  primaryKey: ['number'],
  schema: issuesSchema,
  incremental: { cursorField: 'updated_at', param: 'since' },
  ...extra,
})

const comments = {
  name: 'comments',
  path: '/repos/{{ partition.repository }}/issues/{{ partition.issue_number }}/comments',
  partition: { type: 'parent' as const, stream: 'issues', values: { issue_number: 'number' } },
  primaryKey: ['id'],
  schema: {
    type: 'object' as const,
    properties: {
      issue_number: { type: 'integer' as const },
      id: { type: 'integer' as const },
      body: { type: 'string' as const },
    },
  },
}

function build(input: ConnectorSpecInput): Connector {
  const parsed = parseConnectorSpec(input)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function sync(connector: Connector, context: ConnectorContext, states: Record<string, unknown> = {}) {
  const out: Record<string, { records: Record<string, unknown>[]; checkpoints: unknown[] }> = {}
  for (const stream of await connector.discover(context, { landed: [] })) {
    const result = { records: [] as Record<string, unknown>[], checkpoints: [] as unknown[] }
    for await (const message of connector.read(context, {
      stream,
      state: states[stream.name],
    }) as AsyncIterable<ReadMessage>) {
      if (message.type === 'records') result.records.push(...message.records)
      else if (message.type === 'checkpoint') result.checkpoints.push(message.state)
    }
    out[stream.name] = result
  }
  return out
}

const listConfig: ConnectorSpecInput['config'] = [
  { key: 'repositories', label: 'Repositories', type: 'list', required: true },
]

test('a list setting runs the stream once per value, with the value in each row and in the key', async () => {
  const connector = build(
    spec([issues({ type: 'list', name: 'repository', config: 'repositories' })], listConfig),
  )
  const [stream] = await connector.discover(ctx(), { landed: [] })
  expect(stream!.primaryKey).toEqual(['repository', 'number'])
  expect(Object.keys(stream!.columns)).toEqual(['repository', 'number', 'title', 'updated_at'])
  expect(stream!.jsonSchema!.properties.repository).toEqual({
    type: 'string',
    description: 'Partition value',
  })

  const { issues: read } = await sync(connector, ctx({ repositories: ['acme/api', 'acme/web'] }))
  expect(read!.records.map((r) => `${r.repository}#${r.number}`)).toEqual([
    'acme/api#1',
    'acme/api#2',
    'acme/web#1',
    'acme/web#2',
  ])
  expect(requests).toEqual(['/repos/acme/api/issues', '/repos/acme/web/issues'])

  await expect(sync(connector, ctx({ repositories: [] }))).rejects.toThrow('Missing config.repositories')
})

test('incremental state is kept per partition', async () => {
  const connector = build(
    spec([issues({ type: 'list', name: 'repository', config: 'repositories' })], listConfig),
  )
  const config = { repositories: ['acme/api', 'acme/web'] }
  const first = (await sync(connector, ctx(config))).issues!
  const final = first.checkpoints.at(-1) as { partitions: Record<string, { cursor: string }> }
  expect(final).toEqual({
    partitions: {
      '{"repository":"acme/api"}': { cursor: '2026-01-04T00:00:00.000000Z' },
      '{"repository":"acme/web"}': { cursor: '2026-01-04T00:00:00.000000Z' },
    },
  })
  expect(first.checkpoints[0]).toEqual({
    partitions: { '{"repository":"acme/api"}': final.partitions['{"repository":"acme/api"}'] },
  })

  requests = []
  const resumed = (
    await sync(connector, ctx({ repositories: ['acme/api', 'acme/web', 'acme/docs'] }), { issues: final })
  ).issues!
  expect(requests).toEqual([
    '/repos/acme/api/issues?since=2026-01-04T00%3A00%3A00.000Z',
    '/repos/acme/web/issues?since=2026-01-04T00%3A00%3A00.000Z',
    '/repos/acme/docs/issues',
  ])
  expect(resumed.records.map((r) => r.repository)).toEqual(['acme/docs', 'acme/docs'])

  const pruned = (
    await sync(connector, ctx({ repositories: ['acme/docs'] }), { issues: resumed.checkpoints.at(-1) })
  ).issues!
  expect(Object.keys((pruned.checkpoints.at(-1) as { partitions: object }).partitions)).toEqual([
    '{"repository":"acme/docs"}',
  ])
})

test('a parent is read once per sync, its rows feed children, and grandchildren inherit its partition', async () => {
  const connector = build(
    spec([
      comments,
      issues({ type: 'parent', stream: 'repositories', values: { repository: 'full_name' } }),
      { ...comments, name: 'comments_again' },
      repositories,
    ]),
  )
  expect((await connector.discover(ctx(), { landed: [] })).map((s) => s.name)).toEqual([
    'repositories',
    'issues',
    'comments',
    'comments_again',
  ])
  const comment = (await connector.discover(ctx(), { landed: [] })).find((s) => s.name === 'comments')!
  expect(comment.primaryKey).toEqual(['repository', 'issue_number', 'id'])
  expect(comment.columns).toMatchObject({ repository: 'VARCHAR', issue_number: 'BIGINT' })

  const out = await sync(connector, ctx())
  expect(out.issues!.records).toHaveLength(6)
  expect(out.comments!.records[0]).toEqual({
    repository: 'acme/api',
    issue_number: 1,
    id: 1,
    body: 'on acme/api #1',
  })
  expect(out.comments!.records).toHaveLength(6)
  expect(requests.filter((r) => r.startsWith('/repos?'))).toHaveLength(2)
  expect(requests.filter((r) => r.endsWith('/issues'))).toHaveLength(3)

  requests = []
  const context = ctx()
  const [, , first, second] = await connector.discover(context, { landed: [] })
  for (const stream of [first!, second!]) {
    for await (const _ of connector.read(context, { stream, state: undefined }));
  }
  expect(requests.filter((r) => r.startsWith('/repos?'))).toHaveLength(2)
  expect(requests.filter((r) => r.endsWith('/issues'))).toHaveLength(3)
  expect(requests.filter((r) => r.endsWith('/comments'))).toHaveLength(12)
})

test.each([
  ['without step', {}],
  ['with step', { step: 'P3650D' }],
])(
  "a parent's first sync bounded by incremental.start isn't kept as every parent: its child reads it again (%s)",
  async (_, windowing) => {
    const start = '2026-01-03T12:00:00Z'
    const incremental = { cursorField: 'updated_at', param: 'since', start, ...windowing }
    const connector = build(
      spec([issues({ type: 'list', name: 'repository', values: ['acme/api'] }, { incremental }), comments]),
    )
    const out = await sync(connector, ctx())
    expect(out.issues).toBeDefined()
    expect(out.comments).toBeDefined()
    expect(out.issues!.records.map((r) => r.number)).toEqual([2])
    expect(out.comments!.records.map((r) => r.issue_number)).toEqual([1, 2])
    expect(requests.filter((r) => r.includes('/issues?') || r.endsWith('/issues'))).toEqual([
      '/repos/acme/api/issues?since=2026-01-03T12%3A00%3A00.000Z',
      '/repos/acme/api/issues',
    ])
  },
)

test('streams under a list setting, however deep, name its values as their partitions', async () => {
  const listed = async (input: ConnectorSpecInput, config: Record<string, unknown> = {}) => {
    const connector = build(input)
    const context = ctx(config)
    const out: Record<string, unknown[]> = {}
    for (const stream of await connector.discover(context, { landed: [] })) {
      for await (const message of connector.read(context, { stream, state: undefined })) {
        if (message.type === 'partitions') out[stream.name] = message.partitions
      }
    }
    return out
  }
  const underList = spec(
    [issues({ type: 'list', name: 'repository', config: 'repositories' }), comments],
    listConfig,
  )
  const values = [{ repository: 'acme/api' }, { repository: 'acme/web' }]
  expect(await listed(underList, { repositories: ['acme/api', 'acme/web'] })).toEqual({
    issues: values,
    comments: values,
  })

  const underParent = spec([
    repositories,
    issues({ type: 'parent', stream: 'repositories', values: { repository: 'full_name' } }),
    comments,
  ])
  expect(await listed(underParent)).toEqual({})
})

test("a child under a list names the list's values when its parent reads only what changed, so the unchanged parents' child rows stay", async () => {
  const changedComments = {
    ...comments,
    partition: { ...comments.partition, changedOnly: true },
    incremental: { cursorField: 'id' },
  }
  const connector = build(
    spec([issues({ type: 'list', name: 'repository', config: 'repositories' }), changedComments], listConfig),
  )
  const context = ctx({ repositories: ['acme/api'] })
  const commentsRead = async (state: unknown) => {
    const [, stream] = await connector.discover(context, { landed: [] })
    const listed: unknown[] = []
    const checkpoints: unknown[] = []
    for await (const message of connector.read(context, { stream: stream!, state })) {
      if (message.type === 'partitions') listed.push(message.partitions)
      if (message.type === 'checkpoint') checkpoints.push(message.state)
    }
    return { listed, final: checkpoints.at(-1) }
  }

  const first = await commentsRead(undefined)
  expect(requests.filter((r) => r.endsWith('/comments'))).toHaveLength(2)
  requests = []
  const second = await commentsRead(first.final)
  expect(requests.filter((r) => r.endsWith('/comments'))).toEqual([])
  expect(second.listed).toEqual([[{ repository: 'acme/api' }]])
  expect(first.listed).toEqual(second.listed)
})

test('children of a failing parent fail, naming it', async () => {
  const connector = build(
    spec([
      repositories,
      issues({ type: 'parent', stream: 'repositories', values: { repository: 'full_name' } }),
    ]),
  )
  failRepos = true
  const [, child] = await connector.discover(ctx(), { landed: [] })
  const run = (async () => {
    for await (const _ of connector.read(ctx(), { stream: child!, state: undefined }));
  })()
  await expect(run).rejects.toThrow(
    'streams.issues: couldn\'t read its parent stream "repositories": HTTP 403',
  )
})

test('a parent whose own read failed in the sync is not asked again: the streams under it are skipped at once', async () => {
  const connector = build(
    spec([
      repositories,
      issues({ type: 'parent', stream: 'repositories', values: { repository: 'full_name' } }),
      comments,
    ]),
  )
  failRepos = true
  const context = ctx()
  const errors: Record<string, unknown> = {}
  for (const stream of await connector.discover(context, { landed: [] })) {
    try {
      for await (const _ of connector.read(context, { stream, state: undefined }));
    } catch (error) {
      errors[stream.name] = error
    }
  }
  expect(requests).toEqual(['/repos?page=1&per_page=2'])
  expect(Object.values(errors).map((error) => (error as Error).name)).toEqual([
    'Error',
    'ParentFailed',
    'ParentFailed',
  ])
  expect((errors.comments as Error).message).toStartWith(
    'streams.comments: couldn\'t read its parent stream "issues": streams.issues: couldn\'t read its parent stream "repositories": HTTP 403',
  )
})

test('a parent the sync failed in an earlier session is not asked for either: the read is told, and skips', async () => {
  const connector = build(
    spec([
      repositories,
      issues({ type: 'parent', stream: 'repositories', values: { repository: 'full_name' } }),
    ]),
  )
  const [, child] = await connector.discover(ctx(), { landed: [] })
  const failedParents = [{ parent: 'repositories', error: 'no progress for 10 minutes' }]
  const run = (async () => {
    for await (const _ of connector.read(ctx(), { stream: child!, state: undefined, failedParents }));
  })()
  await expect(run).rejects.toMatchObject({
    name: 'ParentFailed',
    message: 'streams.issues: couldn\'t read its parent stream "repositories": no progress for 10 minutes',
    parentFailure: failedParents[0],
  })
  expect(requests).toEqual([])
})

test('fan-out is bounded per sync, and pagination per partition', async () => {
  const capped = build(
    spec([
      repositories,
      issues(
        { type: 'parent', stream: 'repositories', values: { repository: 'full_name' } },
        { maxPartitions: 2 },
      ),
    ]),
  )
  const out = sync(capped, ctx())
  await expect(out).rejects.toBeInstanceOf(PartitionLimitError)
  await expect(sync(capped, ctx())).rejects.toThrow(
    'streams.issues: 3 partitions from parent stream "repositories", more than maxPartitions (2). Narrow down parent stream "repositories", or raise the stream\'s maxPartitions',
  )
  expect(requests.some((r) => r.includes('/issues'))).toBe(false)

  const paged = build(
    spec([
      issues(
        { type: 'list', name: 'repository', values: ['acme/api'] },
        { maxPages: 1, pagination: { type: 'page', param: 'page' } },
      ),
    ]),
  )
  await expect(sync(paged, ctx())).rejects.toThrow(
    'streams.issues (repository acme/api): still more pages after 1',
  )
})

test('the test harness tries a child against a few parent records and says so', async () => {
  const connector = build(
    spec([
      repositories,
      issues({ type: 'parent', stream: 'repositories', values: { repository: 'full_name' } }),
      comments,
    ]),
  )
  const result = await testConnector(connector, ctx(), { maxPages: 1 })
  expect(result.ok).toBe(true)
  const [repos, issueResult, commentResult] = result.streams
  expect(repos!.partitions).toBeNull()
  expect(issueResult!.partitions).toEqual({
    from: 'parent stream "repositories"',
    read: [{ repository: 'acme/api' }, { repository: 'acme/web' }, { repository: 'acme/docs' }],
    total: null,
    note: 'Tested the first 3 partitions from parent stream "repositories"; a sync reads all of them.',
  })
  expect(issueResult!.pages).toBe(3)
  expect(commentResult!.partitions!.read).toHaveLength(3)
  expect(commentResult!.records).toBe(3)
})

test("a partition's key is the same whatever order its values are built in, so it resumes from its cursor", () => {
  const key = partitionKey({ repository: 'acme/api', issue_number: 1 })
  expect(partitionKey({ issue_number: 1, repository: 'acme/api' })).toBe(key)
})

test('the connection check reads a stream that needs no parent read: one without a partition, else one under a list setting, else none', () => {
  const checked = (streams: ConnectorSpecInput['streams']) => {
    const parsed = parseConnectorSpec(spec(streams, listConfig))
    if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
    return checkStream(parsed.spec)?.name
  }
  const underParent = issues({ type: 'parent', stream: 'repositories', values: { repository: 'full_name' } })
  const underList = issues({ type: 'list', name: 'repository', config: 'repositories' })
  const repositoriesUnion = {
    ...repositories,
    partition: {
      type: 'union' as const,
      name: 'owner',
      from: [
        { type: 'list' as const, config: 'repositories' },
        { type: 'list' as const, values: ['acme'] },
      ],
    },
  }
  expect(checked([underParent, repositories])).toBe('repositories')
  expect(checked([comments, underList])).toBe('issues')
  expect(checked([underParent, repositoriesUnion])).toBeUndefined()
})

test('partition mistakes are spec problems at the field to fix', () => {
  const paths = (input: ConnectorSpecInput) => {
    const result = parseConnectorSpec(input)
    return 'problems' in result ? result.problems.map((p) => p.path) : []
  }
  expect(
    paths(spec([issues({ type: 'parent', stream: 'repos', values: { repository: 'full_name' } })])),
  ).toEqual([['streams', 0, 'partition', 'stream']])

  const loop = spec([
    { ...repositories, partition: { type: 'parent', stream: 'issues', values: { owner: 'owner' } } },
    issues({ type: 'parent', stream: 'repositories', values: { repository: 'full_name' } }),
  ])
  expect(paths(loop)).toContainEqual(['streams', 0, 'partition'])

  expect(paths(spec([{ ...repositories, path: '/repos/{{ partition.owner }}' }]))).toEqual([
    ['streams', 0, 'path'],
  ])
  expect(paths({ ...spec([repositories]), baseUrl: `${base}/{{ partition.owner }}` })).toEqual([['baseUrl']])
  expect(
    paths(
      spec(
        [issues({ type: 'list', name: 'repository', config: 'repositories' })],
        [{ key: 'repositories', label: 'R', type: 'string' }],
      ),
    ),
  ).toEqual([['streams', 0, 'partition', 'config']])
  expect(paths(spec([{ ...repositories, path: '/orgs/{{ config.repositories }}' }], listConfig))).toEqual([
    ['streams', 0, 'path'],
  ])
  expect(paths(spec([issues({ type: 'list', name: 'repository' })]))).toEqual([['streams', 0, 'partition']])
  expect(
    paths(
      spec([
        repositories,
        issues(
          { type: 'parent', stream: 'repositories', values: { repository: 'full_name' } },
          { fields: { repository: 'repo' } },
        ),
      ]),
    ),
  ).toEqual([['streams', 1, 'fields', 'repository']])
})
