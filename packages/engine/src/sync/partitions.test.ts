import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import type { Engine } from '../engine.ts'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString()
const landed = (n: number) => `${day(n).slice(0, -1)}000Z`
const REPOS: Record<string, string[]> = { acme: ['acme/api', 'acme/web'], globex: ['globex/app'] }
let issues: Record<string, { number: number; title: string; updated_at: string }[]>
let requests: string[] = []
let brokenOrg: string | undefined

let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/oauth/token') {
        return Response.json({ access_token: `access-${requests.length}`, expires_in: 3600 })
      }
      const repos = /^\/orgs\/([^/]+)\/repos$/.exec(url.pathname)
      if (repos && repos[1] === brokenOrg) return new Response('bad request', { status: 400 })
      if (repos) {
        return Response.json(
          (REPOS[repos[1]!] ?? []).map((full_name, i) => ({ id: full_name.length * 10 + i, full_name })),
        )
      }
      const list = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (list) {
        const since = url.searchParams.get('since') ?? ''
        return Response.json((issues[list[1]!] ?? []).filter((issue) => issue.updated_at > since))
      }
      if (/^\/repos\/[^/]+\/[^/]+\/labels$/.test(url.pathname)) return Response.json([{ name: 'bug' }])
      return new Response('not found', { status: 404 })
    },
  })
})
afterAll(() => api.stop(true))
afterEach(async () => {
  brokenOrg = undefined
  await cleanup()
})

const spec = () => ({
  id: 'code',
  name: 'Code',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [{ key: 'orgs', label: 'Organizations', type: 'list', required: true }],
  streams: [
    {
      name: 'issues',
      path: '/repos/{{ partition.repository }}/issues',
      partition: { type: 'parent', stream: 'repositories', values: { repository: 'full_name' } },
      primaryKey: ['number'],
      schema: {
        type: 'object',
        properties: {
          number: { type: 'integer' },
          title: { type: 'string' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      incremental: { cursorField: 'updated_at', param: 'since' },
    },
    {
      name: 'repositories',
      path: '/orgs/{{ partition.org }}/repos',
      partition: { type: 'list', name: 'org', config: 'orgs' },
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' }, full_name: { type: 'string' } } },
    },
  ],
})

const rows = <T = Record<string, unknown>>(engine: Engine, sql: string) => duckdbOf(engine).rows<T>(sql)
const issueRequests = () => requests.filter((r) => r.includes('/issues'))
async function savedState(engine: Engine) {
  const [row] = await rows<{ state: string }>(
    engine,
    `select state from _sync.stream_state where source_id = 'code' and stream = 'issues'`,
  )
  return JSON.parse(row!.state) as { partitions: Record<string, { cursor: string }> }
}

test('a list setting feeds a parent, the parent feeds a child, and each partition resumes on its own', async () => {
  issues = {
    'acme/api': [
      { number: 1, title: 'api 1', updated_at: day(1) },
      { number: 2, title: 'api 2', updated_at: day(10) },
    ],
    'acme/web': [
      { number: 1, title: 'web 1', updated_at: day(2) },
      { number: 2, title: 'web 2', updated_at: day(3) },
    ],
    'globex/app': [{ number: 1, title: 'app 1', updated_at: day(4) }],
  }
  const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
  const saved = await engine.saveConnector(owner, spec())
  expect(saved.result).toMatchObject({ saved: true })
  requests = []
  const { result: source } = await engine.createSource(owner, {
    name: 'Code',
    connector: 'code',
    config: { orgs: ['acme', 'globex'] },
  })
  expect(await engine.sync(owner, source.id)).toMatchObject({
    status: 'succeeded',
    records: 8,
    changedTables: ['code.repositories', 'code.issues'],
  })

  expect(requests.filter((r) => r.startsWith('/orgs/'))).toEqual([
    '/orgs/acme/repos',
    '/orgs/acme/repos',
    '/orgs/globex/repos',
  ])
  expect(issueRequests()).toEqual([
    '/repos/acme/api/issues',
    '/repos/acme/web/issues',
    '/repos/globex/app/issues',
  ])
  expect(
    await rows(
      engine,
      `select org, repository, number::int as number, title from code.issues order by repository, number`,
    ),
  ).toEqual([
    { org: 'acme', repository: 'acme/api', number: 1, title: 'api 1' },
    { org: 'acme', repository: 'acme/api', number: 2, title: 'api 2' },
    { org: 'acme', repository: 'acme/web', number: 1, title: 'web 1' },
    { org: 'acme', repository: 'acme/web', number: 2, title: 'web 2' },
    { org: 'globex', repository: 'globex/app', number: 1, title: 'app 1' },
  ])
  const key = (org: string, repository: string) => JSON.stringify({ org, repository })
  expect((await savedState(engine)).partitions).toEqual({
    [key('acme', 'acme/api')]: { cursor: landed(10) },
    [key('acme', 'acme/web')]: { cursor: landed(3) },
    [key('globex', 'globex/app')]: { cursor: landed(4) },
  })

  issues['acme/web']!.push({ number: 3, title: 'web 3', updated_at: day(6) })
  issues['acme/api']![1] = { number: 2, title: 'api 2, edited', updated_at: day(11) }
  requests = []
  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded' })
  expect(issueRequests()).toEqual([
    `/repos/acme/api/issues?since=${encodeURIComponent(day(10))}`,
    `/repos/acme/web/issues?since=${encodeURIComponent(day(3))}`,
    `/repos/globex/app/issues?since=${encodeURIComponent(day(4))}`,
  ])
  expect(
    await rows(
      engine,
      `select repository, number::int as number, title from code.issues where title like '%3' or title like '%edited'`,
    ),
  ).toEqual([
    { repository: 'acme/api', number: 2, title: 'api 2, edited' },
    { repository: 'acme/web', number: 3, title: 'web 3' },
  ])
  expect((await rows<{ n: number }>(engine, 'select count(*)::int as n from code.issues'))[0]!.n).toBe(6)
  expect((await savedState(engine)).partitions[key('acme', 'acme/web')]).toEqual({ cursor: landed(6) })
})

test('state saved before the stream was partitioned still loads: every partition reads in full once, and merges', async () => {
  issues = {
    'acme/api': [{ number: 1, title: 'api 1', updated_at: day(1) }],
    'acme/web': [{ number: 1, title: 'web 1', updated_at: day(2) }],
    'globex/app': [{ number: 1, title: 'app 1', updated_at: day(4) }],
  }
  const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
  expect((await engine.saveConnector(owner, spec())).result).toMatchObject({ saved: true })
  const { result: source } = await engine.createSource(owner, {
    name: 'Code',
    connector: 'code',
    config: { orgs: ['acme', 'globex'] },
  })
  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded' })

  await duckdbOf(engine).write((conn) =>
    conn.run(`update _sync.stream_state set state = $state where source_id = 'code' and stream = 'issues'`, {
      state: JSON.stringify({ cursor: day(11) }),
    }),
  )
  requests = []
  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded' })
  expect(issueRequests()).toEqual([
    '/repos/acme/api/issues',
    '/repos/acme/web/issues',
    '/repos/globex/app/issues',
  ])
  expect((await rows<{ n: number }>(engine, 'select count(*)::int as n from code.issues'))[0]!.n).toBe(3)
  expect(Object.keys((await savedState(engine)).partitions)).toHaveLength(3)
})

test('a value removed from a list setting marks its rows deleted in every stream partitioned under it', async () => {
  issues = {
    'acme/api': [{ number: 1, title: 'api 1', updated_at: day(1) }],
    'globex/app': [{ number: 1, title: 'app 1', updated_at: day(2) }],
  }
  const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
  const labels = {
    name: 'labels',
    path: '/repos/{{ partition.repository }}/labels',
    partition: { type: 'parent', stream: 'repositories', values: { repository: 'full_name' } },
    primaryKey: ['name'],
    schema: { type: 'object', properties: { name: { type: 'string' } } },
  }
  const withLabels = { ...spec(), streams: [...spec().streams, labels] }
  expect((await engine.saveConnector(owner, withLabels)).result).toMatchObject({ saved: true })
  const configure = (orgs: string[]) =>
    workspaceOf(engine).saveSource({ id: 'code', name: 'Code', connector: 'code', config: { orgs } })
  await configure(['acme', 'globex'])
  expect(await engine.sync(owner, 'code')).toMatchObject({ status: 'succeeded' })

  await configure(['acme'])
  expect(await engine.sync(owner, 'code')).toMatchObject({ status: 'succeeded' })

  const live = (table: string) =>
    rows<{ repository: string }>(
      engine,
      `select distinct repository from code.${table} where not _deleted order by repository`,
    )
  expect(await live('issues')).toEqual([{ repository: 'acme/api' }])
  expect(await live('labels')).toEqual([{ repository: 'acme/api' }, { repository: 'acme/web' }])
})

test('a stream stops before fanning out past maxPartitions, and the others still sync', async () => {
  issues = {}
  const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
  const capped = spec()
  const saved = await engine.saveConnector(owner, {
    ...capped,
    streams: [{ ...capped.streams[0]!, maxPartitions: 2 }, capped.streams[1]!],
  })
  expect(saved.result).toMatchObject({ saved: true })
  requests = []
  const { result: source } = await engine.createSource(owner, {
    name: 'Code',
    connector: 'code',
    config: { orgs: ['acme', 'globex'] },
  })
  const outcome = await engine.sync(owner, source.id)
  expect(outcome).toMatchObject({
    status: 'partial',
    error: expect.stringContaining(
      '3 partitions from parent stream "repositories", more than maxPartitions (2)',
    ),
    changedTables: ['code.repositories'],
  })
  expect(issueRequests()).toEqual([])
})

test('a child whose parent stream fails is skipped, keeping its rows, and never reads its own API', async () => {
  issues = { 'acme/api': [{ number: 1, title: 'api 1', updated_at: day(1) }] }
  const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
  expect((await engine.saveConnector(owner, spec())).result).toMatchObject({ saved: true })
  const { result: source } = await engine.createSource(owner, {
    name: 'Code',
    connector: 'code',
    config: { orgs: ['acme', 'globex'] },
  })
  expect((await engine.sync(owner, source.id)).status).toBe('succeeded')

  brokenOrg = 'globex'
  requests = []
  const outcome = await engine.sync(owner, source.id)

  expect(outcome).toMatchObject({
    status: 'failed',
    error: expect.stringMatching(
      /^repositories failed \(org globex\): HTTP 400 .*; issues skipped \(its parent repositories failed\)$/,
    ),
  })
  const status = (await engine.sourceStatuses(owner)).find((s) => s.id === source.id)
  expect(status!.lastRun!.streams).toMatchObject([
    { stream: 'repositories', status: 'failed', error: expect.stringContaining('HTTP 400') },
    {
      stream: 'issues',
      status: 'skipped',
      error: expect.stringContaining(`streams.issues: couldn't read its parent stream "repositories"`),
    },
  ])
  expect(requests).toEqual(['/orgs/acme/repos', '/orgs/globex/repos'])
  expect((await rows<{ n: number }>(engine, 'select count(*)::int as n from code.issues'))[0]!.n).toBe(1)
})

test('a sync exchanges its token once and reads the parent once, across its streams', async () => {
  issues = { 'acme/api': [{ number: 1, title: 'api 1', updated_at: day(1) }] }
  const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
  const withToken = {
    ...spec(),
    config: [
      ...spec().config,
      { key: 'client_id', label: 'Client id', type: 'string' },
      { key: 'client_secret', label: 'Client secret', type: 'secret' },
    ],
    auth: {
      type: 'token_exchange',
      url: `http://127.0.0.1:${api.port}/oauth/token`,
      credentials: {
        type: 'client_credentials',
        clientId: '{{ config.client_id }}',
        clientSecret: '{{ secrets.client_secret }}',
      },
    },
  }
  expect((await engine.saveConnector(owner, withToken)).result).toMatchObject({ saved: true })
  const { result: source } = await engine.createSource(owner, {
    name: 'Code',
    connector: 'code',
    config: { orgs: ['acme', 'globex'], client_id: 'app-1', client_secret: 'shh' },
  })
  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded', records: 4 })
  requests = []

  expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded', records: 3 })

  expect(requests).toEqual([
    '/oauth/token',
    '/orgs/acme/repos',
    '/orgs/globex/repos',
    `/repos/acme/api/issues?since=${encodeURIComponent(day(1))}`,
    '/repos/acme/web/issues',
    '/repos/globex/app/issues',
  ])
})
