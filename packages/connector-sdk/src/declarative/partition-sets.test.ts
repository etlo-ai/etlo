import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { testConnector } from '../testing.ts'

const ORGS: Record<string, string[]> = {
  acme: ['acme/api', 'acme/web'],
  globex: ['globex/app', 'globex/site'],
}

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(url.pathname)
      const org = /^\/orgs\/([^/]+)\/repos$/.exec(url.pathname)
      const repos = org ? ORGS[org[1]!] : undefined
      if (repos) return Response.json(repos.map((full_name) => ({ full_name })))
      const issues = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (issues) return Response.json([{ number: 1, title: `${issues[1]} #1` }])
      return new Response('not found', { status: 404 })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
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

const config: ConnectorSpecInput['config'] = [
  { key: 'repositories', label: 'Repositories', type: 'list' },
  { key: 'organizations', label: 'Organizations', type: 'list' },
]

function spec(streams: ConnectorSpecInput['streams']): ConnectorSpecInput {
  return { id: 'code', name: 'Code', hosts: ['127.0.0.1'], baseUrl: base, config, streams }
}

const organizationRepositories: ConnectorSpecInput['streams'][number] = {
  name: 'organization_repositories',
  hidden: true,
  path: '/orgs/{{ partition.organization }}/repos',
  partition: { type: 'list', name: 'organization', config: 'organizations' },
  schema: { type: 'object', properties: { full_name: { type: 'string' } } },
}

const issues: ConnectorSpecInput['streams'][number] = {
  name: 'issues',
  path: '/repos/{{ partition.repository }}/issues',
  partition: {
    type: 'union',
    name: 'repository',
    from: [
      { type: 'list', config: 'repositories' },
      { type: 'parent', stream: 'organization_repositories', path: 'full_name' },
    ],
  },
  primaryKey: ['number'],
  schema: { type: 'object', properties: { number: { type: 'integer' }, title: { type: 'string' } } },
}

function build(input: ConnectorSpecInput): Connector {
  const parsed = parseConnectorSpec(input)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function records(connector: Connector, context: ConnectorContext, name: string) {
  const stream = (await connector.discover(context, { landed: [] })).find((s) => s.name === name)!
  const out: Record<string, unknown>[] = []
  const messages = connector.read(context, { stream, state: undefined }) as AsyncIterable<ReadMessage>
  for await (const message of messages) {
    if (message.type === 'records') out.push(...message.records)
  }
  return out
}

test('a union reads each repository once, whether named or found through its organization', async () => {
  const connector = build(spec([organizationRepositories, issues]))
  const context = ctx({ repositories: ['acme/api', 'initech/tools'], organizations: ['acme', 'globex'] })
  const rows = await records(connector, context, 'issues')
  expect(rows.map((r) => r.repository)).toEqual([
    'acme/api',
    'initech/tools',
    'acme/web',
    'globex/app',
    'globex/site',
  ])
  expect(requests.filter((path) => path === '/repos/acme/api/issues')).toHaveLength(1)
  expect(requests.filter((path) => path.startsWith('/orgs/'))).toEqual([
    '/orgs/acme/repos',
    '/orgs/globex/repos',
  ])
})

test('a union works with any one of its sources left empty', async () => {
  const connector = build(spec([organizationRepositories, issues]))
  const named = await records(connector, ctx({ repositories: ['acme/api'] }), 'issues')
  expect(named.map((r) => r.repository)).toEqual(['acme/api'])
  const listed = await records(connector, ctx({ organizations: ['globex'] }), 'issues')
  expect(listed.map((r) => r.repository)).toEqual(['globex/app', 'globex/site'])
})

test('a hidden stream is neither discovered nor read on its own', async () => {
  const connector = build(spec([organizationRepositories, issues]))
  const discovered = await connector.discover(ctx(), { landed: [] })
  expect(discovered.map((s) => s.name)).toEqual(['issues'])
  expect(discovered[0]!.primaryKey).toEqual(['repository', 'number'])
  const hidden = { ...discovered[0]!, name: 'organization_repositories' }
  expect(() => connector.read(ctx(), { stream: hidden, state: undefined })).toThrow(/is hidden/)
})

test('the test harness reads a hidden parent through the stream that uses it', async () => {
  const connector = build(spec([organizationRepositories, issues]))
  const result = await testConnector(connector, ctx({ organizations: ['globex'] }))
  expect(result.streams.map((s) => s.stream)).toEqual(['issues'])
  expect(result.streams[0]!.error).toBeNull()
  expect(result.streams[0]!.records).toBe(2)
  expect(result.streams[0]!.partitions!.from).toBe(
    'config.repositories and parent stream "organization_repositories"',
  )
  expect(result.streams[0]!.parentPartitions).toEqual([
    {
      stream: 'organization_repositories',
      from: 'config.organizations',
      read: [{ organization: 'globex' }],
      total: 1,
      note: 'Tested 1 of 1 partition from config.organizations; a sync reads all of them.',
    },
  ])
  expect(requests).toContain('/orgs/globex/repos')
})

test('partition set mistakes are spec problems at the field to fix', () => {
  const paths = (streams: ConnectorSpecInput['streams']) => {
    const parsed = parseConnectorSpec(spec(streams))
    return 'problems' in parsed ? parsed.problems.map((p) => p.path) : []
  }
  const plain = {
    name: 'plain',
    path: '/x',
    schema: { type: 'object' as const, properties: { id: { type: 'integer' as const } } },
  }
  expect(paths([plain, { ...organizationRepositories, name: 'orphan' }])).toEqual([['streams', 1, 'hidden']])
  expect(paths([{ ...plain, hidden: true }])).toEqual([['streams', 0, 'hidden'], ['streams']])
  const incremental = {
    ...organizationRepositories,
    primaryKey: ['updated_at'],
    schema: {
      type: 'object' as const,
      properties: { updated_at: { type: 'string' as const, format: 'date-time' } },
    },
    incremental: { cursorField: 'updated_at' },
  }
  expect(paths([incremental, issues])).toEqual([['streams', 0, 'incremental']])
  const union = (from: unknown[]) => ({ ...issues, partition: { type: 'union', name: 'repository', from } })
  expect(
    paths([
      union([
        { type: 'list' },
        { type: 'list', config: 'missing' },
        { type: 'parent', stream: 'nowhere', path: 'full_name' },
        { type: 'parent', stream: 'issues', path: 'full_name' },
      ]) as ConnectorSpecInput['streams'][number],
    ]),
  ).toEqual([
    ['streams', 0, 'partition', 'from', 0],
    ['streams', 0, 'partition', 'from', 1, 'config'],
    ['streams', 0, 'partition', 'from', 2, 'stream'],
    ['streams', 0, 'partition', 'from', 3, 'stream'],
  ])
  const loop = {
    ...organizationRepositories,
    hidden: false,
    partition: { type: 'parent' as const, stream: 'issues', values: { organization: 'number' } },
  }
  expect(paths([loop, issues])).toContainEqual(['streams', 1, 'partition'])
})

test('an organization a skip rule matches leaves the union with the other sources', async () => {
  const connector = build({
    ...spec([organizationRepositories, issues]),
    responseRules: [{ status: [404], action: 'skip' }],
  })
  const context = ctx({ repositories: ['initech/tools'], organizations: ['ghost', 'globex'] })
  const rows = await records(connector, context, 'issues')
  expect(rows.map((r) => r.repository)).toEqual(['initech/tools', 'globex/app', 'globex/site'])

  const stream = (await connector.discover(context, { landed: [] })).find((s) => s.name === 'issues')!
  const skips: ReadMessage[] = []
  for await (const message of connector.read(context, { stream, state: undefined })) {
    if (message.type === 'skipped') skips.push(message)
  }
  expect(skips).toEqual([{ type: 'skipped' }])
})

test('without a skip rule, a failing hidden parent fails the stream that reads it, naming both', async () => {
  const connector = build(spec([organizationRepositories, issues]))
  const context = ctx({ organizations: ['ghost'] })
  await expect(records(connector, context, 'issues')).rejects.toThrow(
    /streams\.issues: couldn't read its parent stream "organization_repositories"/,
  )
})
