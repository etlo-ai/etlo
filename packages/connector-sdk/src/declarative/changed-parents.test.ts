import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'

let runs: { id: number; updated_at: string }[] = []
let jobs: Record<number, { id: number; completed_at: string }[]> = {}
let goneRun: number | undefined
let brokenRun: number | undefined
let runsGone = false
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
      if (url.pathname === '/runs') {
        if (runsGone) return Response.json({ message: 'Not Found' }, { status: 404 })
        const since = url.searchParams.get('since')
        return Response.json(since ? runs.filter((run) => run.updated_at >= since) : runs)
      }
      if (url.pathname === '/runs-newest-first') {
        return Response.json([...runs].sort((a, b) => b.updated_at.localeCompare(a.updated_at)))
      }
      const run = Number(/^\/runs\/(\d+)\/jobs$/.exec(url.pathname)?.[1])
      if (run === goneRun) return Response.json({ message: 'Not Found' }, { status: 404 })
      if (run === brokenRun) return Response.json({ message: 'bad request' }, { status: 400 })
      return Response.json(jobs[run] ?? [])
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  goneRun = undefined
  brokenRun = undefined
  runsGone = false
  runs = [1, 2, 3].map((id) => ({ id, updated_at: `2026-01-0${id}T00:00:00.000Z` }))
  jobs = Object.fromEntries(runs.map((run) => [run.id, [{ id: run.id * 10, completed_at: run.updated_at }]]))
})

const ctx = (): ConnectorContext => ({
  config: {},
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: new AbortController().signal,
})

type StreamInput = ConnectorSpecInput['streams'][number]

const RUN: StreamInput = {
  name: 'workflow_run',
  path: '/runs',
  primaryKey: ['id'],
  schema: {
    type: 'object',
    properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
  },
  incremental: { cursorField: 'updated_at', param: 'since' },
}

const JOB: StreamInput = {
  name: 'workflow_job',
  path: '/runs/{{ partition.run_id }}/jobs',
  primaryKey: ['id'],
  schema: {
    type: 'object',
    properties: { id: { type: 'integer' }, completed_at: { type: 'string', format: 'date-time' } },
  },
  incremental: { cursorField: 'completed_at' },
  partition: { type: 'parent', stream: 'workflow_run', values: { run_id: 'id' }, changedOnly: true },
  responseRules: [{ status: [404], action: 'skip', message: 'the run was deleted' }],
}

function build(...streams: StreamInput[]): Connector {
  const parsed = parseConnectorSpec({ id: 'ci', name: 'CI', hosts: ['127.0.0.1'], baseUrl: base, streams })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

type JobState = { partitions: Record<string, unknown>; parent?: unknown; retry?: unknown }

async function readJobs(connector: Connector, state?: unknown) {
  const streams = await connector.discover(ctx(), { landed: [] })
  const stream = streams.find((s) => s.name === 'workflow_job')!
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(ctx(), { stream, state })) messages.push(message)
  } catch (caught) {
    error = caught
  }
  const ids = messages.flatMap((m) => (m.type === 'records' ? m.records.map((r) => r.id) : []))
  const checkpoints = messages.flatMap((m) => (m.type === 'checkpoint' ? [m.state as JobState] : []))
  return { ids, checkpoints, final: checkpoints.at(-1)!, error }
}

test('the first sync reads every parent, and keeps the parent cursor in its own state', async () => {
  const { ids, final } = await readJobs(build(RUN, JOB))
  expect(ids).toEqual([10, 20, 30])
  expect(final.parent).toEqual({ partitions: { '{}': { cursor: '2026-01-03T00:00:00.000000Z' } } })
  expect(Object.keys(final.partitions)).toHaveLength(3)
})

test('the next sync reads only the children of parents that changed, keeping the others', async () => {
  const first = await readJobs(build(RUN, JOB))
  runs[1]!.updated_at = '2026-01-05T00:00:00.000Z'
  jobs[2]!.push({ id: 21, completed_at: '2026-01-05T00:00:00.000Z' })
  requests = []

  const second = await readJobs(build(RUN, JOB), first.final)
  expect(requests).toEqual(['/runs?since=2026-01-03T00%3A00%3A00.000Z', '/runs/2/jobs', '/runs/3/jobs'])
  expect(second.ids).toEqual([20, 21, 30])
  expect(second.final.parent).toEqual({ partitions: { '{}': { cursor: '2026-01-05T00:00:00.000000Z' } } })
  expect(Object.keys(second.final.partitions)).toHaveLength(3)
})

test('a parent sorted newest first, which the cursor filters here, gives only its changed records as partitions', async () => {
  const newestFirst: StreamInput = {
    ...RUN,
    path: '/runs-newest-first',
    incremental: { cursorField: 'updated_at', order: 'desc' },
  }
  const first = await readJobs(build(newestFirst, JOB))
  expect(first.ids).toEqual([30, 20, 10])
  runs[1]!.updated_at = '2026-01-05T00:00:00.000Z'
  jobs[2]!.push({ id: 21, completed_at: '2026-01-05T00:00:00.000Z' })
  requests = []

  const second = await readJobs(build(newestFirst, JOB), first.final)
  expect(requests).toEqual(['/runs-newest-first', '/runs/2/jobs', '/runs/3/jobs'])
  expect(second.ids).toEqual([20, 21, 30])
  expect(second.final.parent).toEqual({ partitions: { '{}': { cursor: '2026-01-05T00:00:00.000000Z' } } })
})

test("a skipped child partition is read again next sync, while the parent's state moves on", async () => {
  const first = await readJobs(build(RUN, JOB))
  runs[0]!.updated_at = '2026-01-05T00:00:00.000Z'
  runs[2]!.updated_at = '2026-01-06T00:00:00.000Z'
  goneRun = 1
  const second = await readJobs(build(RUN, JOB), first.final)
  expect(second.ids).toEqual([30])
  expect(second.final.parent).toEqual({ partitions: { '{}': { cursor: '2026-01-06T00:00:00.000000Z' } } })
  expect(second.final.retry).toEqual([{ run_id: 1 }])

  goneRun = undefined
  requests = []
  const third = await readJobs(build(RUN, JOB), second.final)
  expect(requests).toEqual(['/runs?since=2026-01-06T00%3A00%3A00.000Z', '/runs/3/jobs', '/runs/1/jobs'])
  expect(third.ids).toEqual([30, 10])
  expect(third.final.retry).toBeUndefined()
})

test('a child partition gone for good costs one request a sync, not a read of every parent', async () => {
  const first = await readJobs(build(RUN, JOB))
  runs[0]!.updated_at = '2026-01-05T00:00:00.000Z'
  goneRun = 1
  const second = await readJobs(build(RUN, JOB), first.final)
  requests = []
  const third = await readJobs(build(RUN, JOB), second.final)
  expect(requests).toEqual(['/runs?since=2026-01-05T00%3A00%3A00.000Z', '/runs/1/jobs'])
  expect(third.ids).toEqual([])
  expect(third.final.retry).toEqual([{ run_id: 1 }])
  expect(third.final.parent).toEqual(second.final.parent)
})

test("a child partition that fails keeps the parent's old state in every checkpoint it made", async () => {
  const first = await readJobs(build(RUN, JOB))
  runs[0]!.updated_at = '2026-01-05T00:00:00.000Z'
  runs[2]!.updated_at = '2026-01-06T00:00:00.000Z'
  brokenRun = 3
  const second = await readJobs(build(RUN, JOB), first.final)
  expect(String(second.error)).toContain('HTTP 400')
  expect(second.checkpoints.length).toBeGreaterThan(0)
  for (const checkpoint of second.checkpoints) expect(checkpoint.parent).toEqual(first.final.parent)
})

test("a parent read that's skipped reads no children and keeps the parent's old state", async () => {
  const skipping: StreamInput = {
    ...RUN,
    responseRules: [{ status: [404], action: 'skip', message: 'the runs are gone' }],
  }
  const first = await readJobs(build(skipping, JOB))
  runsGone = true
  requests = []
  const second = await readJobs(build(skipping, JOB), first.final)
  expect(second.error).toBeUndefined()
  expect(requests).toEqual(['/runs?since=2026-01-03T00%3A00%3A00.000Z'])
  expect(second.final.parent).toEqual(first.final.parent)
})

test("a child's read of its parent skips the parent's tombstones, which would go nowhere", async () => {
  const archiving: StreamInput = { ...RUN, tombstones: { params: { archived: 'true' } } }
  await readJobs(build(archiving, JOB))
  expect(requests.some((request) => request.includes('archived'))).toBe(false)
})

test('changedOnly needs both streams to be incremental', () => {
  const parsed = parseConnectorSpec({
    id: 'ci',
    name: 'CI',
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1',
    streams: [
      { ...RUN, incremental: undefined },
      { ...JOB, incremental: undefined },
    ],
  })
  expect('problems' in parsed && parsed.problems.map((p) => p.path)).toEqual([
    ['streams', 1, 'partition', 'changedOnly'],
    ['streams', 1, 'incremental'],
  ])
})
