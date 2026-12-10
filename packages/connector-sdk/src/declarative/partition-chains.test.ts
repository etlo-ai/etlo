import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext } from '../connector.ts'

const day = (n: number) => `2026-01-${String(n).padStart(2, '0')}T00:00:00.000000Z`
const sent = (n: number) => encodeURIComponent(`2026-01-${String(n).padStart(2, '0')}T00:00:00.000Z`)

interface Row {
  id: number
  at: string
}
let projects: Record<string, Row[]> = {}
let tasks: Record<number, Row[]> = {}
let comments: Record<number, Row[]> = {}
let members: Record<number, (Row & { role: string })[]> = {}
let config: Record<string, unknown> = {}

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []

function since(url: URL, rows: Row[] = []) {
  const after = url.searchParams.get('since')
  return Response.json(after ? rows.filter((row) => row.at > after) : rows)
}

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(`${url.pathname}${url.search}`)
      const parts = url.pathname.split('/').slice(1)
      if (url.pathname === '/orgs') return Response.json(Object.keys(projects).map((slug) => ({ slug })))
      if (parts.length === 3 && parts[2] === 'projects') return since(url, projects[parts[1]!])
      if (parts.length === 5 && parts[4] === 'tasks') return since(url, tasks[Number(parts[3])])
      if (parts.length === 7 && parts[6] === 'comments') return since(url, comments[Number(parts[5])])
      if (parts.length === 5 && parts[4] === 'members') {
        const role = url.searchParams.get('role')
        return since(
          url,
          members[Number(parts[3])]?.filter((row) => row.role === role),
        )
      }
      if (parts.length === 3 && parts[0] === 'reports') return since(url, [{ id: 1, at: day(1) }])
      return new Response('not found', { status: 404 })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  projects = {
    acme: [
      { id: 1, at: day(1) },
      { id: 2, at: day(2) },
    ],
    globex: [{ id: 3, at: day(3) }],
  }
  config = {}
  tasks = {}
  comments = {}
  members = {}
  for (const project of [1, 2, 3]) {
    tasks[project] = [1, 2].map((n) => ({ id: project * 10 + n, at: day(project + n) }))
    for (const task of tasks[project]!) comments[task.id] = [{ id: task.id * 10 + 1, at: task.at }]
    members[project] = [
      { id: project * 100 + 1, role: 'admin', at: day(project) },
      { id: project * 100 + 2, role: 'guest', at: day(project + 1) },
    ]
  }
})

function change() {
  for (const [project, task] of [
    [1, 11],
    [3, 31],
  ] as const) {
    Object.values(projects)
      .flat()
      .find((row) => row.id === project)!.at = day(9)
    tasks[project]!.find((row) => row.id === task)!.at = day(9)
    comments[task]!.push({ id: task * 10 + 2, at: day(9) })
  }
  members[1]!.push({ id: 103, role: 'admin', at: day(9) })
  members[3]!.push({ id: 303, role: 'guest', at: day(9) })
}

const ctx = (): ConnectorContext => ({
  config,
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: new AbortController().signal,
})

type StreamInput = ConnectorSpecInput['streams'][number]
const rowSchema = (key: string) => ({
  type: 'object' as const,
  properties: { [key]: { type: 'integer' as const }, at: { type: 'string' as const, format: 'date-time' } },
})
const incremental = { cursorField: 'at', param: 'since' }

const ORGS: StreamInput = {
  name: 'organizations',
  path: '/orgs',
  primaryKey: ['slug'],
  schema: { type: 'object', properties: { slug: { type: 'string' } } },
}
const PROJECTS: StreamInput = {
  name: 'projects',
  path: '/orgs/{{ partition.org }}/projects',
  partition: { type: 'parent', stream: 'organizations', values: { org: 'slug' } },
  primaryKey: ['id'],
  schema: rowSchema('id'),
  incremental,
}
const TASKS: StreamInput = {
  name: 'tasks',
  path: '/orgs/{{ partition.org }}/projects/{{ partition.project }}/tasks',
  partition: { type: 'parent', stream: 'projects', values: { project: 'id' } },
  primaryKey: ['id'],
  schema: rowSchema('id'),
  incremental,
}
const COMMENTS: StreamInput = {
  name: 'comments',
  path: '/orgs/{{ partition.org }}/projects/{{ partition.project }}/tasks/{{ partition.task }}/comments',
  partition: { type: 'parent', stream: 'tasks', values: { task: 'id' } },
  primaryKey: ['id'],
  schema: rowSchema('id'),
  incremental,
}
const changedOnly = (stream: StreamInput): StreamInput => ({
  ...stream,
  partition: {
    ...(stream.partition as { type: 'parent'; stream: string; values: Record<string, string> }),
    changedOnly: true,
  },
})
const CHAIN = [ORGS, PROJECTS, TASKS, COMMENTS]
const CHANGED_CHAIN = [ORGS, PROJECTS, changedOnly(TASKS), changedOnly(COMMENTS)]

const MEMBERS: StreamInput = {
  name: 'members',
  path: '/orgs/{{ partition.org }}/projects/{{ partition.project }}/members',
  params: { role: '{{ partition.role }}' },
  partition: {
    type: 'product',
    of: [
      { type: 'parent', stream: 'projects', values: { project: 'id' } },
      { type: 'list', name: 'role', values: ['admin', 'guest'] },
    ],
  },
  primaryKey: ['id'],
  schema: rowSchema('id'),
  incremental,
}
const MEMBER_PRODUCT = [ORGS, PROJECTS, MEMBERS]

const REPORTS: StreamInput = {
  name: 'reports',
  path: '/reports/{{ partition.org }}/{{ partition.kind }}',
  partition: {
    type: 'product',
    of: [
      { type: 'list', name: 'org', config: 'organizations' },
      { type: 'list', name: 'kind', values: ['daily', 'weekly'] },
    ],
  },
  primaryKey: ['id'],
  schema: rowSchema('id'),
  incremental,
}

const spec = (streams: StreamInput[]): ConnectorSpecInput => ({
  id: 'tracker',
  name: 'Tracker',
  hosts: ['127.0.0.1'],
  baseUrl: base,
  config: [{ key: 'organizations', label: 'Organizations', type: 'list' }],
  streams,
})

function build(streams: StreamInput[]): Connector {
  const parsed = parseConnectorSpec(spec(streams))
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

interface Saved {
  partitions: Record<string, { cursor?: unknown }>
  parent?: unknown
}

async function read(connector: Connector, name: string, state?: unknown, killAfter?: number) {
  const stream = (await connector.discover(ctx(), { landed: [] })).find((s) => s.name === name)!
  const records: Record<string, unknown>[] = []
  const checkpoints: Saved[] = []
  for await (const message of connector.read(ctx(), { stream, state })) {
    if (message.type === 'records') records.push(...message.records)
    if (message.type !== 'checkpoint') continue
    checkpoints.push(message.state as Saved)
    if (checkpoints.length === killAfter) break
  }
  const ids = records.map((record) => record.id)
  return { records, ids, checkpoints, saved: (checkpoints.at(-1) ?? state) as Saved }
}

test("a stream three levels down carries every ancestor's value and keeps one cursor per combination", async () => {
  const connector = build(CHAIN)
  const stream = (await connector.discover(ctx(), { landed: [] })).find((s) => s.name === 'comments')!
  expect(stream.primaryKey).toEqual(['org', 'project', 'task', 'id'])

  const { records, saved } = await read(connector, 'comments')
  expect(records[0]).toEqual({ org: 'acme', project: '1', task: '11', id: 111, at: day(2) })
  expect(records.map((r) => r.id)).toEqual([111, 121, 211, 221, 311, 321])
  expect(saved).toEqual({
    partitions: {
      '{"org":"acme","project":1,"task":11}': { cursor: day(2) },
      '{"org":"acme","project":1,"task":12}': { cursor: day(3) },
      '{"org":"acme","project":2,"task":21}': { cursor: day(3) },
      '{"org":"acme","project":2,"task":22}': { cursor: day(4) },
      '{"org":"globex","project":3,"task":31}': { cursor: day(4) },
      '{"org":"globex","project":3,"task":32}': { cursor: day(5) },
    },
  })
})

test('changedOnly at two levels nests each parent state in its child, and reads only what changed', async () => {
  const connector = build(CHANGED_CHAIN)
  const first = await read(connector, 'comments')
  const projectsState = {
    partitions: { '{"org":"acme"}': { cursor: day(2) }, '{"org":"globex"}': { cursor: day(3) } },
  }
  expect(first.saved.parent).toEqual({
    partitions: {
      '{"org":"acme","project":1}': { cursor: day(3) },
      '{"org":"acme","project":2}': { cursor: day(4) },
      '{"org":"globex","project":3}': { cursor: day(5) },
    },
    parent: projectsState,
  })

  change()
  requests = []
  const second = await read(connector, 'comments', first.saved)
  expect(requests).toEqual([
    '/orgs',
    `/orgs/acme/projects?since=${sent(2)}`,
    `/orgs/globex/projects?since=${sent(3)}`,
    `/orgs/acme/projects/1/tasks?since=${sent(3)}`,
    `/orgs/globex/projects/3/tasks?since=${sent(5)}`,
    `/orgs/acme/projects/1/tasks/11/comments?since=${sent(2)}`,
    `/orgs/globex/projects/3/tasks/31/comments?since=${sent(4)}`,
  ])
  expect(second.ids).toEqual([112, 312])
  expect(second.saved.parent).toEqual({
    partitions: {
      '{"org":"acme","project":1}': { cursor: day(9) },
      '{"org":"acme","project":2}': { cursor: day(4) },
      '{"org":"globex","project":3}': { cursor: day(9) },
    },
    parent: { partitions: { '{"org":"acme"}': { cursor: day(9) }, '{"org":"globex"}': { cursor: day(9) } } },
  })
  expect(Object.keys(second.saved.partitions)).toHaveLength(6)
})

const levels = [
  ...['projects', 'tasks', 'comments'].map((name) => ({ shape: 'a chain', streams: CHAIN, name })),
  ...['tasks', 'comments'].map((name) => ({ shape: 'a changedOnly chain', streams: CHANGED_CHAIN, name })),
  { shape: 'a product', streams: MEMBER_PRODUCT, name: 'members' },
]

test.each(levels)('$name in $shape resumes after a kill from what it saved', async ({ streams, name }) => {
  const connector = build(streams)
  const first = await read(connector, name)
  change()
  const whole = await read(connector, name, first.saved)
  const killed = await read(connector, name, first.saved, 1)
  expect(whole.checkpoints.length).toBeGreaterThan(1)
  expect(killed.saved).not.toEqual(whole.saved)
  if (first.saved.parent !== undefined) expect(killed.saved.parent).toEqual(first.saved.parent)

  const resumed = await read(connector, name, killed.saved)
  expect([...killed.ids, ...resumed.ids]).toEqual(whole.ids)
  expect(resumed.saved).toEqual(whole.saved)
})

test('a product reads every combination of a parent and a list, and keeps one cursor per combination', async () => {
  const connector = build(MEMBER_PRODUCT)
  const stream = (await connector.discover(ctx(), { landed: [] })).find((s) => s.name === 'members')!
  expect(stream.primaryKey).toEqual(['org', 'project', 'role', 'id'])

  const { ids, saved } = await read(connector, 'members')
  expect(requests.filter((request) => request.includes('/members'))).toEqual([
    '/orgs/acme/projects/1/members?role=admin',
    '/orgs/acme/projects/1/members?role=guest',
    '/orgs/acme/projects/2/members?role=admin',
    '/orgs/acme/projects/2/members?role=guest',
    '/orgs/globex/projects/3/members?role=admin',
    '/orgs/globex/projects/3/members?role=guest',
  ])
  expect(ids).toEqual([101, 102, 201, 202, 301, 302])
  expect(saved).toEqual({
    partitions: {
      '{"org":"acme","project":1,"role":"admin"}': { cursor: day(1) },
      '{"org":"acme","project":1,"role":"guest"}': { cursor: day(2) },
      '{"org":"acme","project":2,"role":"admin"}': { cursor: day(2) },
      '{"org":"acme","project":2,"role":"guest"}': { cursor: day(3) },
      '{"org":"globex","project":3,"role":"admin"}': { cursor: day(3) },
      '{"org":"globex","project":3,"role":"guest"}': { cursor: day(4) },
    },
  })
})

test('a product of two lists reads each pair, and drops the cursors of pairs no longer listed', async () => {
  config = { organizations: ['acme', 'globex'] }
  const connector = build([REPORTS])
  const first = await read(connector, 'reports')
  expect(requests).toEqual([
    '/reports/acme/daily',
    '/reports/acme/weekly',
    '/reports/globex/daily',
    '/reports/globex/weekly',
  ])
  config = { organizations: ['globex'] }
  const second = await read(connector, 'reports', first.saved)
  expect(Object.keys(second.saved.partitions)).toEqual([
    '{"kind":"daily","org":"globex"}',
    '{"kind":"weekly","org":"globex"}',
  ])
})

test('maxPartitions bounds the combinations, before any is read', async () => {
  const connector = build([ORGS, PROJECTS, { ...MEMBERS, maxPartitions: 5 }])
  await expect(read(connector, 'members')).rejects.toThrow(
    'streams.members: 6 partitions from parent stream "projects" × fixed values, more than maxPartitions (5).',
  )
  expect(requests.some((request) => request.includes('/members'))).toBe(false)
})

test("a product's child sees every value of the product, and its own", async () => {
  const activity: StreamInput = {
    name: 'activity',
    path: '/orgs/{{ partition.org }}/members/{{ partition.member }}/activity',
    params: { role: '{{ partition.role }}', project: '{{ partition.project }}' },
    partition: { type: 'parent', stream: 'members', values: { member: 'id' } },
    primaryKey: ['id'],
    schema: rowSchema('id'),
  }
  const connector = build([...MEMBER_PRODUCT, activity])
  const stream = (await connector.discover(ctx(), { landed: [] })).find((s) => s.name === 'activity')!
  expect(stream.primaryKey).toEqual(['org', 'project', 'role', 'member', 'id'])
})

test('product mistakes are spec problems at the member to fix', () => {
  type Partition = NonNullable<StreamInput['partition']>
  const paths = (partition: unknown) => {
    const members = { ...MEMBERS, path: '/members', params: {}, partition: partition as Partition }
    const parsed = parseConnectorSpec(spec([ORGS, PROJECTS, members]))
    return 'problems' in parsed ? parsed.problems.map((p) => p.path) : []
  }
  const projects = { type: 'parent', stream: 'projects', values: { project: 'id' } }
  const roles = { type: 'list', name: 'role', values: ['admin'] }
  const at = (...path: (string | number)[]) => ['streams', 2, 'partition', ...path]

  expect(paths({ type: 'product', of: [projects, roles] })).toEqual([])
  expect(paths({ type: 'product', of: [projects] })).toEqual([at('of')])
  expect(paths({ type: 'product', of: [projects, { ...roles, name: 'org' }] })).toEqual([at('of', 1, 'name')])
  const orgs = { type: 'parent', stream: 'organizations', values: { org: 'slug' } }
  expect(paths({ type: 'product', of: [projects, orgs] })).toEqual([at('of', 1, 'values', 'org')])
  expect(paths({ type: 'product', of: [orgs, projects] })).toEqual([at('of', 1)])
  expect(paths({ type: 'product', of: [projects, { ...projects, values: { org: 'id' } }] })).toEqual([
    at('of', 1, 'values', 'org'),
  ])
  expect(paths({ type: 'product', of: [{ ...projects, stream: 'nowhere' }, roles] })).toEqual([
    at('of', 0, 'stream'),
  ])
  expect(paths({ type: 'product', of: [{ ...projects, stream: 'members' }, roles] })).toEqual([
    at('of', 0, 'stream'),
  ])
  expect(paths({ type: 'product', of: [projects, { type: 'list', name: 'role' }] })).toEqual([at('of', 1)])
  expect(paths({ type: 'product', of: [projects, { ...roles, values: undefined, config: 'nope' }] })).toEqual(
    [at('of', 1, 'config')],
  )
})
