import { afterEach, expect, test } from 'bun:test'
import type { CallContext, ConnectorSpecInput, TraceEvent } from '@etlo/connector-sdk'
import {
  cleanup,
  connectorContext,
  onCleanup,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { TraceRecorder } from './trace.ts'

afterEach(cleanup)

// oxlint-disable-next-line etlo/no-sleep-in-tests -- the fake API's response times
const sleep = (ms: number) => Bun.sleep(ms)

function slowApi() {
  let betaCalls = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/projects/alpha/tasks') {
        await sleep(150)
        return Response.json([{ id: 1 }])
      }
      if (url.pathname === '/projects/beta/tasks') {
        betaCalls++
        const limited = { status: 429, headers: { 'retry-after': '0.4' } }
        return betaCalls === 1 ? new Response('slow down', limited) : Response.json([{ id: 2 }])
      }
      if (url.pathname === '/users') return Response.json([{ id: 3 }])
      return new Response('not found', { status: 404 })
    },
  })
  onCleanup(() => server.stop(true))
  return server
}

const idSchema = { type: 'object' as const, properties: { id: { type: 'integer' as const } } }

function trackerSpec(base: string): ConnectorSpecInput {
  return {
    id: 'tracker',
    name: 'Tracker',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    streams: [
      {
        name: 'task',
        path: '/projects/{{ partition.project }}/tasks',
        params: { per_page: '100' },
        partition: { type: 'list', name: 'project', values: ['alpha', 'beta'] },
        primaryKey: ['id'],
        schema: idSchema,
      },
      { name: 'user', path: '/users', primaryKey: ['id'], schema: idSchema },
    ],
  }
}

async function trackerEngine() {
  const server = slowApi()
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  await engine.saveConnector(owner, trackerSpec(`http://127.0.0.1:${server.port}`))
  await workspaceOf(engine).saveSource({ id: 'tracker', name: 'Tracker', connector: 'tracker', config: {} })
  return { engine, base: `http://127.0.0.1:${server.port}` }
}

test("a slow sync's trace shows where its time went: requests and waits, per stream and partition", async () => {
  const { engine, base } = await trackerEngine()
  expect(await engine.syncTrace(owner, 'tracker')).toBeNull()
  expect((await engine.sync(owner, 'tracker')).status).toBe('succeeded')

  const trace = (await engine.syncTrace(owner, 'tracker'))!
  expect(trace.streams.map((stream) => stream.stream)).toEqual(['task', 'user'])
  const [task, user] = trace.streams
  expect(task).toMatchObject({ records: 2, pages: 2, requests: 3, retries: 1, waits: 1 })
  expect(task!.waitMs).toBe(400)
  expect(task!.requestMs).toBeGreaterThanOrEqual(150)
  expect(task!.partitions.map((partition) => partition.partition)).toEqual(['project=beta', 'project=alpha'])
  expect(task!.partitions[0]).toMatchObject({ requests: 2, retries: 1, waits: 1, waitMs: 400 })
  expect(task!.partitions[1]).toMatchObject({ requests: 1, retries: 0, waits: 0, waitMs: 0 })
  expect(task!.partitions[1]!.requestMs).toBeGreaterThanOrEqual(150)
  expect(user).toMatchObject({ records: 1, requests: 1, waitMs: 0, partitions: [] })

  const betaEntries = trace.entries
    .filter((entry) => entry.stream === 'task' && entry.partition === 'project=beta')
    .map((entry) =>
      entry.type === 'request' ? { type: entry.type, url: entry.url, status: entry.status } : entry,
    )
  expect(betaEntries).toEqual([
    { type: 'position', stream: 'task', partition: 'project=beta', atMs: expect.any(Number) },
    { type: 'request', url: `${base}/projects/beta/tasks`, status: 429 },
    {
      type: 'retry',
      stream: 'task',
      partition: 'project=beta',
      atMs: expect.any(Number),
      attempt: 1,
      reason: `HTTP 429 from ${base}/projects/beta/tasks`,
    },
    {
      type: 'wait',
      stream: 'task',
      partition: 'project=beta',
      atMs: expect.any(Number),
      reason: 'Retry-After',
      ms: 400,
    },
    { type: 'request', url: `${base}/projects/beta/tasks`, status: 200 },
  ])
  expect(trace.omitted).toBe(0)

  expect(trace.throughput.at(-1)).toMatchObject({ stream: 'user', records: 1, pages: 1 })
  expect(trace.seconds).toBeGreaterThanOrEqual(0.5)
})

test('a trace lists the unknown fields and drifted columns a run met, and when it first met them', async () => {
  const pages: Record<string, unknown[]> = {
    '1': [{ id: 1, points: 3 }],
    '2': [{ id: 2, points: 'lots', priority: 'high' }],
  }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => Response.json(pages[new URL(request.url).searchParams.get('page') ?? '1'] ?? []),
  })
  onCleanup(() => server.stop(true))
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  await engine.saveConnector(owner, {
    id: 'drifting',
    name: 'Drifting',
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${server.port}`,
    streams: [
      {
        name: 'ticket',
        path: '/tickets',
        pagination: { type: 'page', param: 'page' },
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' }, points: { type: 'integer' } } },
        schemaDrift: 'keep',
      },
    ],
  })
  await workspaceOf(engine).saveSource({
    id: 'drifting',
    name: 'Drifting',
    connector: 'drifting',
    config: {},
  })
  expect((await engine.sync(owner, 'drifting')).status).toBe('succeeded')

  const trace = (await engine.syncTrace(owner, 'drifting'))!
  const [ticket] = trace.streams
  expect(ticket!.unknownFields).toEqual(['priority'])
  expect(ticket!.driftedColumns).toEqual([{ column: 'points', type: 'BIGINT', sent: 'string' }])
  const entries = trace.entries.map((entry) => (entry.type === 'request' ? { type: 'request' } : entry))
  expect(entries.slice(2, 5)).toEqual([
    { type: 'request' },
    { type: 'unknown_field', stream: 'ticket', partition: null, atMs: expect.any(Number), field: 'priority' },
    {
      type: 'type_drift',
      stream: 'ticket',
      partition: null,
      atMs: expect.any(Number),
      column: 'points',
      columnType: 'BIGINT',
      sent: 'string',
    },
  ])

  const { rows } = await engine.query(owner, 'select id, points, extra from drifting.ticket order by id')
  expect(rows).toEqual([
    { id: 1, points: 3, extra: null },
    { id: 2, points: null, extra: '{"priority":"high","points":"lots"}' },
  ])
})

test('a trace keeps the first and last entries and the first hundred partitions, adding up the rest', () => {
  const recorder = new TraceRecorder()
  const ctx = recorder.attach(connectorContext())
  recorder.streamStarted('task')
  for (let i = 0; i < 600; i++) {
    ctx.trace?.({ type: 'position', stream: 'task', partition: { project: `p${i}` } })
    ctx.trace?.({
      type: 'request',
      method: 'GET',
      url: `https://example.test/projects/p${i}/tasks`,
      status: 200,
      ms: 1,
    })
  }

  const trace = recorder.finish()
  expect(trace.entries).toHaveLength(1000)
  expect(trace.omitted).toBe(200)
  expect(trace.entries[0]).toMatchObject({ type: 'position', partition: 'project=p0' })
  expect(trace.entries.at(-1)).toMatchObject({ type: 'request', partition: 'project=p599' })
  const [task] = trace.streams
  expect(task!.requests).toBe(600)
  expect(task!.partitions).toHaveLength(100)
  expect(task!.otherPartitions!.requests).toBe(500)
})

test('a secret that straddles the length an entry is clipped to is masked whole, with no part of it kept', () => {
  const secret = 'sk-test-0123456789abcdef'
  const recorder = new TraceRecorder()
  const ctx = recorder.attach({ ...connectorContext(), secrets: { token: secret } })
  recorder.streamStarted('task')
  const before = 'x'.repeat(290)
  ctx.trace?.({ type: 'wait', reason: `${before}${secret} later`, ms: 10 })
  expect(recorder.finish().entries).toMatchObject([{ type: 'wait', reason: `${before}*** later` }])
})

test('a trace passes over an event type it does not know, as a connector from a newer SDK may send one', () => {
  const recorder = new TraceRecorder()
  const ctx = recorder.attach({ secrets: {} } as CallContext)
  recorder.streamStarted('task')
  ctx.trace?.({ type: 'from_a_newer_sdk', stream: 'task' } as unknown as TraceEvent)
  ctx.trace?.({ type: 'partition', stream: 'task', number: 1, total: 2, kind: 'partition' })
  expect(recorder.finish().entries).toEqual([])
})

test('a trace records column_widened events per stream and masks secrets in column names', () => {
  const secret = 'SUPERSECRETKEY123'
  const recorder = new TraceRecorder()
  const ctx = recorder.attach({ ...connectorContext(), secrets: { token: secret } })
  recorder.streamStarted('event')
  ctx.trace?.({ type: 'column_widened', stream: 'event', column: 'score', from: 'BIGINT', to: 'DOUBLE' })
  ctx.trace?.({
    type: 'column_widened',
    stream: 'event',
    column: `col_${secret}`,
    from: 'DATE',
    to: 'TIMESTAMP',
  })
  const trace = recorder.finish()
  expect(trace.streams[0]!.widenedColumns).toEqual([
    { column: 'score', from: 'BIGINT', to: 'DOUBLE' },
    { column: 'col_***', from: 'DATE', to: 'TIMESTAMP' },
  ])
  expect(trace.entries).toEqual([
    {
      type: 'column_widened',
      stream: 'event',
      partition: null,
      atMs: expect.any(Number),
      column: 'score',
      from: 'BIGINT',
      to: 'DOUBLE',
    },
    {
      type: 'column_widened',
      stream: 'event',
      partition: null,
      atMs: expect.any(Number),
      column: 'col_***',
      from: 'DATE',
      to: 'TIMESTAMP',
    },
  ])
})
