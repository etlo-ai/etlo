import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { timeWindows } from './partition-cursor.ts'
import { durationMs } from '../duration.ts'

const CAP = 4
const day = (n: number) => Date.UTC(2026, 0, n)
let records: { id: number; updated: number }[] = []
let failFrom: number | undefined
let server: ReturnType<typeof Bun.serve>
let base: string
let requests: { from?: number; to?: number; minId?: number; after?: number }[] = []

interface SearchBody {
  filters: { from?: number; to?: number; minId?: number }
  after?: number
}

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as SearchBody
      const { from, to, minId } = body.filters
      const after = body.after ?? 0
      requests.push({ from, to, minId, after })
      if (failFrom !== undefined && from !== undefined && from >= failFrom) {
        return Response.json({ message: 'bad request' }, { status: 400 })
      }
      if (after >= CAP) return Response.json({ message: 'paging past the result cap' }, { status: 400 })
      const matching = records
        .filter((r) => (from === undefined || r.updated >= from) && (to === undefined || r.updated <= to))
        .filter((r) => minId === undefined || r.id >= minId)
        .sort((a, b) => a.id - b.id)
      const page = matching
        .slice(after, after + 2)
        .map((r) => ({ id: r.id, updated: new Date(r.updated).toISOString() }))
      return Response.json({
        results: page,
        paging: after + 2 < matching.length ? { next: { after: after + 2 } } : undefined,
      })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  setSystemTime(new Date('2026-02-01T00:00:00Z'))
  requests = []
  failFrom = undefined
  records = []
})
afterEach(() => setSystemTime())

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

const windowed = () => ({
  cursorField: 'updated',
  param: 'filters.from',
  endParam: 'filters.to',
  in: 'body' as const,
  format: 'unix_ms' as const,
  step: 'P10D',
  start: '2026-01-01T00:00:00Z',
})

function build(extra: Partial<StreamInput>): Connector {
  const stream: StreamInput = {
    name: 'deal',
    path: '/search',
    method: 'POST',
    body: { filters: {} },
    records: 'results',
    primaryKey: ['id'],
    schema: {
      type: 'object',
      properties: { id: { type: 'integer' }, updated: { type: 'string', format: 'date-time' } },
    },
    pagination: { type: 'cursor', path: 'paging.next.after', param: 'after', in: 'body' },
    incremental: windowed(),
    ...extra,
  }
  const parsed = parseConnectorSpec({
    id: 'crm',
    name: 'CRM',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    streams: [stream],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function read(connector: Connector, state?: unknown) {
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(ctx(), { stream: stream!, state })) messages.push(message)
  } catch (caught) {
    error = caught
  }
  const ids = messages.flatMap((m) => (m.type === 'records' ? m.records.map((r) => r.id) : []))
  const checkpoints = messages.flatMap((m) => (m.type === 'checkpoint' ? [m.state] : []))
  return { ids, checkpoints, error }
}

test('durations are fixed lengths, and windows split a range with shared bounds', () => {
  expect(durationMs('P30D')).toBe(30 * 86_400_000)
  expect(durationMs('PT6H')).toBe(6 * 3_600_000)
  expect(durationMs('P1M')).toBeUndefined()
  expect(durationMs('P')).toBeUndefined()
  expect(timeWindows(0, 25, 10)).toEqual([
    { startMs: 0, endMs: 10 },
    { startMs: 10, endMs: 20 },
    { startMs: 20, endMs: 25 },
  ])
  expect(timeWindows(undefined, 25, 10)).toEqual([{ endMs: 25 }])
  expect(timeWindows(30, 25, 10)).toEqual([{ startMs: 30, endMs: 25 }])
})

test('a windowed read sends each window as a range and commits the cursor after each one', async () => {
  records = [
    { id: 1, updated: day(2) },
    { id: 2, updated: day(5) },
    { id: 3, updated: day(25) },
  ]
  const { ids, checkpoints, error } = await read(build({}))
  expect(error).toBeUndefined()
  expect(ids).toEqual([1, 2, 3])
  expect(requests[0]).toMatchObject({ from: day(1), to: day(11) })
  expect(requests[1]).toMatchObject({ from: day(11), to: day(21) })
  expect(checkpoints).toEqual([
    { partitions: { '{}': { cursor: '2026-01-05T00:00:00.000000Z', startMs: day(1) } } },
    { partitions: { '{}': { cursor: '2026-01-25T00:00:00.000000Z', startMs: day(1) } } },
  ])
  expect(requests.at(-1)!.to).toBeGreaterThan(day(25))
})

test('a read that fails mid-window resumes at the cursor of the last completed window', async () => {
  records = [
    { id: 1, updated: day(2) },
    { id: 2, updated: day(12) },
    { id: 3, updated: day(14) },
  ]
  failFrom = day(11)
  const first = await read(build({}))
  expect(first.error).toBeDefined()
  expect(first.ids).toEqual([1])
  const saved = first.checkpoints.at(-1)
  expect(saved).toEqual({ partitions: { '{}': { cursor: '2026-01-02T00:00:00.000000Z', startMs: day(1) } } })

  failFrom = undefined
  requests = []
  const second = await read(build({}), saved)
  expect(second.error).toBeUndefined()
  expect(requests[0]).toMatchObject({ from: day(2), to: day(12) })
  expect(second.ids).toEqual([1, 2, 3])
})

test('an endParam without a step sends the time the read started as the upper bound', async () => {
  records = [{ id: 1, updated: day(2) }]
  const before = Date.now()
  const { ids } = await read(
    build({
      incremental: {
        cursorField: 'updated',
        param: 'filters.from',
        endParam: 'filters.to',
        in: 'body',
        format: 'unix_ms',
      },
    }),
  )
  expect(ids).toEqual([1])
  expect(requests).toHaveLength(1)
  expect(requests[0]!.from).toBeUndefined()
  expect(requests[0]!.to).toBeGreaterThanOrEqual(before)
})

const keyset = { cap: CAP, key: 'id', param: 'filters.minId', in: 'body' as const }

test('a query that reaches the cap with more to come starts again from the last key, without reading it twice', async () => {
  records = [1, 2, 3, 4, 5, 6, 7].map((id) => ({ id, updated: day(2) }))
  const { ids, error } = await read(build({ keyset, incremental: undefined }))
  expect(error).toBeUndefined()
  expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7])
  expect(requests.map((r) => [r.minId, r.after])).toEqual([
    [undefined, 0],
    [undefined, 2],
    [4, 0],
    [4, 2],
  ])
})

test('a query that returns exactly the cap and no more pages ends there', async () => {
  records = [1, 2, 3, 4].map((id) => ({ id, updated: day(2) }))
  const { ids } = await read(build({ keyset, incremental: undefined }))
  expect(ids).toEqual([1, 2, 3, 4])
  expect(requests).toHaveLength(2)
})

test('the boundary record of a restart is dropped once, when it is the only new result', async () => {
  records = [1, 2, 3, 4, 5].map((id) => ({ id, updated: day(2) }))
  const { ids } = await read(build({ keyset, incremental: undefined }))
  expect(ids).toEqual([1, 2, 3, 4, 5])
  expect(requests.map((r) => r.minId)).toEqual([undefined, undefined, 4])
})

test('keyset paging restarts inside the current window', async () => {
  records = [1, 2, 3, 4, 5].map((id) => ({ id, updated: day(3) }))
  const { ids } = await read(build({ keyset }))
  expect(ids).toEqual([1, 2, 3, 4, 5])
  const restart = requests.find((r) => r.minId === 4)
  expect(restart).toMatchObject({ from: day(1), to: day(11), after: 0 })
})

test('a restart that makes no progress fails instead of looping', async () => {
  records = [1, 2, 3, 4, 5].map((id) => ({ id, updated: day(2) }))
  const { error } = await read(build({ keyset: { ...keyset, key: 'missing' }, incremental: undefined }))
  expect(String(error)).toContain('restarting from the last key made no progress')
})

test('windows and bounds need a param to filter by', () => {
  const parsed = parseConnectorSpec({
    id: 'crm',
    name: 'CRM',
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1',
    streams: [
      {
        name: 'deal',
        path: '/deals',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, updated: { type: 'string', format: 'date-time' } },
        },
        incremental: { cursorField: 'updated', step: 'P1D' },
        keyset: { ...keyset, in: 'query' },
      },
    ],
  })
  expect('problems' in parsed && parsed.problems.map((p) => p.path)).toEqual([
    ['streams', 0, 'incremental', 'step'],
    ['streams', 0, 'incremental', 'start'],
    ['streams', 0, 'keyset'],
  ])
})

test("keyset restarts before a page would pass the cap, when the page size doesn't divide it", async () => {
  records = [1, 2, 3, 4, 5].map((id) => ({ id, updated: day(2) }))
  const { ids, error } = await read(build({ keyset: { ...keyset, cap: 3 }, incremental: undefined }))
  expect(error).toBeUndefined()
  expect(ids).toEqual([1, 2, 3, 4, 5])
  expect(requests.map((r) => [r.minId, r.after])).toEqual([
    [undefined, 0],
    [2, 0],
    [3, 0],
    [4, 0],
  ])
})

test('keyset and incremental.order exclude each other: keyset requests sort by key', () => {
  const parsed = parseConnectorSpec({
    id: 'crm',
    name: 'CRM',
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1',
    streams: [
      {
        name: 'deal',
        path: '/deals',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, updated: { type: 'string', format: 'date-time' } },
        },
        pagination: { type: 'page', param: 'page' },
        incremental: { cursorField: 'updated', param: 'since', order: 'asc' },
        keyset: { ...keyset, in: 'query' },
      },
    ],
  })
  expect('problems' in parsed && parsed.problems.map((p) => p.path)).toEqual([
    ['streams', 0, 'incremental', 'order'],
  ])
})

test('windows send their bounds in the format set, and a lookback never moves the cursor back', async () => {
  records = [{ id: 1, updated: day(4) }]
  const lookbackSeconds = 2 * 86_400
  const unix = { ...windowed(), format: 'unix' as const, lookbackSeconds }
  const saved = { partitions: { '{}': { cursor: new Date(day(5)).toISOString() } } }
  await read(build({ incremental: unix }), saved)
  expect(requests[0]!.from).toBe(day(3) / 1000)

  requests = []
  const { ids, checkpoints } = await read(build({ incremental: { ...windowed(), lookbackSeconds } }), saved)
  expect(ids).toEqual([1])
  expect(checkpoints).toEqual([])

  requests = []
  await read(build({ incremental: { ...windowed(), format: 'date' as const } }), saved)
  expect(requests[0]).toMatchObject({ from: '2026-01-05', to: '2026-01-15' })
})
