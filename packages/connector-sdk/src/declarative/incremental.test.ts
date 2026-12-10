import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { partitionKey } from './partitions.ts'
import type { SavedCheckpointState } from './stream-state.ts'
import { EXAMPLE_SPEC, PULL_REQUESTS_EXAMPLE_STREAM } from './reference.ts'

const DAYS = [1, 2, 3, 4, 4, 5, 6, 7, 8, 9]
const day = (n: number, hours = 0) => new Date(Date.UTC(2026, 0, n, hours)).toISOString()
const landed = (n: number) => `${day(n).slice(0, -1)}000Z`
const RECORDS = DAYS.map((d, i) => ({ id: i + 1, updated_at: day(d) }))
const NEWEST_FIRST = [...RECORDS].reverse()
const JITTERY = NEWEST_FIRST.map((r) => (r.id === 8 ? RECORDS[6]! : r.id === 7 ? RECORDS[7]! : r))
const STALE = NEWEST_FIRST.map((r) => (r.id === 7 ? { ...r, updated_at: day(400) } : r))
const DRAFTS = NEWEST_FIRST.map((r) => (r.id === 6 ? { id: 6, updated_at: null } : r))
const NAIVE = [
  { id: 1, updated_at: '2026-01-01T10:00:00.123456' },
  { id: 2, updated_at: '2026-01-01T12:00:00' },
]
const SERVED: Record<string, { id: number; updated_at: string | null }[]> = {
  '/oldest-first': RECORDS,
  '/naive': NAIVE,
  '/jittery': JITTERY,
  '/stale': STALE,
  '/drafts': DRAFTS,
}

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []
let failingPage: number | undefined

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'POST') {
        const body = (await request.json()) as { after?: number }
        requests.push(`POST ${url.pathname} after=${body.after ?? ''}`)
        const after = body.after ?? 0
        return Response.json({
          results: NEWEST_FIRST.slice(after, after + 2),
          next: after + 2 < NEWEST_FIRST.length ? after + 2 : null,
        })
      }
      requests.push(`${url.pathname}${url.search}`)
      const page = Number(url.searchParams.get('page') ?? 1)
      if ((url.pathname === '/broken' && page === 3) || page === failingPage) {
        return Response.json({ message: 'bad request' }, { status: 400 })
      }
      const since = url.searchParams.get('since')
      let items = SERVED[url.pathname] ?? NEWEST_FIRST
      if (since) items = items.filter((r) => r.updated_at !== null && r.updated_at >= since)
      return Response.json(items.slice((page - 1) * 2, page * 2))
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  failingPage = undefined
})

const ctx = (
  log: (message: string) => void = () => {},
  config: Record<string, unknown> = {},
): ConnectorContext => ({
  config,
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log,
  debug: () => {},
  signal: new AbortController().signal,
})

type StreamInput = ConnectorSpecInput['streams'][number]

const stream = (extra: Partial<StreamInput>): StreamInput => ({
  name: 'pulls',
  path: '/pulls',
  params: { sort: 'updated', direction: 'desc' },
  primaryKey: ['id'],
  schema: {
    type: 'object',
    properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
  },
  pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 2 },
  incremental: { cursorField: 'updated_at', order: 'desc' },
  ...extra,
})

const spec = (streams: StreamInput[]): ConnectorSpecInput => ({
  id: 'feed',
  name: 'Feed',
  hosts: ['127.0.0.1'],
  baseUrl: base,
  config: ['start_date', 'start_api', 'start_web'].map((key) => ({
    key,
    label: key,
    type: 'string' as const,
  })),
  streams,
})

function build(...streams: StreamInput[]): Connector {
  const parsed = parseConnectorSpec(spec(streams))
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function read(connector: Connector, state?: unknown, context = ctx()) {
  const [first] = await connector.discover(context, { landed: [] })
  const out: ReadMessage[] = []
  for await (const message of connector.read(context, { stream: first!, state })) out.push(message)
  return out
}

function describe(list: ReadMessage[]) {
  const kept = list.filter((m) => m.type !== 'records' || m.records.length > 0)
  return kept.map((m) => {
    if (m.type === 'records') return m.records.map((r) => r.id).join(',')
    if (m.type === 'checkpoint') return `@${String(cursorOf(m.state)).slice(8, 10)}`
    return 'skipped'
  })
}

const saved = (cursor: string) => ({ partitions: { '{}': { cursor } } })
const cursorOf = (state: unknown) => (state as SavedCheckpointState).partitions['{}']?.cursor

const ids = (list: ReadMessage[]) =>
  list.flatMap((m) => (m.type === 'records' ? m.records.map((r) => r.id) : []))

test('the first sync of a desc stream reads every page and checkpoints once, at the end', async () => {
  const list = await read(build(stream({})))
  expect(describe(list)).toEqual(['10,9', '8,7', '6,5', '4,3', '2,1', '@09'])
  expect(requests).toHaveLength(6)
  expect(requests[0]).toBe('/pulls?sort=updated&direction=desc&page=1&per_page=2')
})

test('a desc stream drops records older than the cursor and stops after the page that reaches them', async () => {
  const list = await read(build(stream({})), saved(day(7)))
  expect(describe(list)).toEqual(['10,9', '8', '@09'])
  expect(requests).toEqual([
    '/pulls?sort=updated&direction=desc&page=1&per_page=2',
    '/pulls?sort=updated&direction=desc&page=2&per_page=2',
  ])

  requests = []
  expect(describe(await read(build(stream({})), saved(day(6))))).toEqual(['10,9', '8,7', '@09'])
  expect(requests).toHaveLength(3)
})

test('records at the cursor are kept, even on the next page', async () => {
  const list = await read(build(stream({})), saved(day(4)))
  expect(ids(list)).toEqual([10, 9, 8, 7, 6, 5, 4])
  expect(requests).toHaveLength(4)
})

test('lookback widens the threshold by that much', async () => {
  const list = await read(
    build(stream({ incremental: { cursorField: 'updated_at', order: 'desc', lookbackSeconds: 86_400 } })),
    saved(day(7)),
  )
  expect(describe(list)).toEqual(['10,9', '8,7', '@09'])
  expect(requests).toHaveLength(3)
})

test('records without a cursor value are kept and never stop the read', async () => {
  const connector = build(
    stream({
      schema: {
        type: 'object',
        properties: { id: { type: 'integer' }, changed: { type: ['null', 'string'], format: 'date-time' } },
      },
      fields: { changed: 'missing' },
      incremental: { cursorField: 'changed', order: 'desc' },
    }),
  )
  const list = await read(connector, saved(day(7)))
  expect(describe(list)).toEqual(['10,9', '8,7', '6,5', '4,3', '2,1'])
  expect(requests).toHaveLength(6)
})

test('missingCursor keeps, skips or fails on a record with no cursor value', async () => {
  const drafts = (missingCursor: 'keep' | 'skip' | 'fail') =>
    build(
      stream({ path: '/drafts', incremental: { cursorField: 'updated_at', order: 'desc', missingCursor } }),
    )
  expect(describe(await read(drafts('keep'), saved(day(4))))).toEqual(['10,9', '8,7', '6,5', '4', '@09'])
  expect(describe(await read(drafts('skip'), saved(day(4))))).toEqual(['10,9', '8,7', '5', '4', '@09'])

  const seen: ReadMessage[] = []
  const run = (async () => {
    const connector = drafts('fail')
    const [first] = await connector.discover(ctx(), { landed: [] })
    for await (const message of connector.read(ctx(), { stream: first!, state: saved(day(4)) })) {
      seen.push(message)
    }
  })()
  await expect(run).rejects.toThrow(
    'streams.pulls: #6 has no updated_at, and incremental.missingCursor is "fail"',
  )
  expect(describe(seen)).toEqual(['10,9', '8,7'])
})

test('a coalesced cursor field reads the first path that is set', async () => {
  const connector = build(
    stream({
      schema: {
        type: 'object',
        properties: { id: { type: 'integer' }, changed: { type: ['null', 'string'], format: 'date-time' } },
      },
      fields: { changed: ['missing', 'updated_at'] },
      incremental: { cursorField: 'changed', order: 'desc' },
    }),
  )
  const list = await read(connector, saved(day(7)))
  expect(describe(list)).toEqual(['10,9', '8', '@09'])
  expect(requests).toHaveLength(2)
})

test('a client-side read never moves the cursor back', async () => {
  const connector = build(
    stream({ incremental: { cursorField: 'updated_at', order: 'desc', lookbackSeconds: 86_400 } }),
  )
  const list = await read(connector, saved(day(9, 12)))
  expect(describe(list)).toEqual(['10'])
  expect(requests).toHaveLength(1)
})

test('a desc stream that fails mid-read has checkpointed nothing', async () => {
  const seen: ReadMessage[] = []
  const run = (async () => {
    const connector = build(stream({ path: '/broken' }))
    const [first] = await connector.discover(ctx(), { landed: [] })
    for await (const message of connector.read(ctx(), { stream: first!, state: undefined })) {
      seen.push(message)
    }
  })()
  await expect(run).rejects.toThrow('400')
  expect(describe(seen)).toEqual(['10,9', '8,7'])
})

test('a stream claiming desc order that is not reads to the end, still dropping old records', async () => {
  const logs: string[] = []
  const list = await read(
    build(stream({ path: '/oldest-first' })),
    saved(day(6)),
    ctx((m) => logs.push(m)),
  )
  expect(describe(list)).toEqual(['7,8', '9,10', '@09'])
  expect(requests).toHaveLength(6)
  expect(logs).toEqual([
    "streams.pulls: records aren't in descending updated_at order: #2 (updated_at 2026-01-02T00:00:00.000000Z) is 1 day " +
      'newer than the oldest record before it, so it reads every page instead of stopping at the cursor. ' +
      "If the API's order is only ever off by about that much, set incremental.lookbackSeconds above it (e.g. 86400) " +
      'to keep stopping early.',
  ])
})

test('lookback also tolerates records out of order by up to that much', async () => {
  const logs: string[] = []
  const strict = await read(
    build(stream({ path: '/jittery' })),
    saved(day(8)),
    ctx((m) => logs.push(m)),
  )
  expect(describe(strict)).toEqual(['10,9', '@09'])
  expect(requests).toHaveLength(6)
  expect(logs).toHaveLength(1)
  expect(logs[0]).toStartWith(
    "streams.pulls: records aren't in descending updated_at order: #8 (updated_at 2026-01-07T00:00:00.000000Z) is 1 day newer",
  )
  expect(logs[0]).toContain('set incremental.lookbackSeconds above it (e.g. 86400)')

  requests = []
  logs.length = 0
  const tolerant = build(
    stream({
      path: '/jittery',
      incremental: { cursorField: 'updated_at', order: 'desc', lookbackSeconds: 86_400 },
    }),
  )
  expect(
    describe(
      await read(
        tolerant,
        saved(day(8)),
        ctx((m) => logs.push(m)),
      ),
    ),
  ).toEqual(['10,9', '8', '@09'])
  expect(requests).toHaveLength(2)
  expect(logs).toEqual([])
})

test('a record out of order by more than a day gets no lookback advice, since that lookback reads every page', async () => {
  const logs: string[] = []
  const list = await read(
    build(stream({ path: '/stale' })),
    saved(day(8)),
    ctx((m) => logs.push(m)),
  )
  expect(describe(list)).toEqual(['10,9', '7', '@04'])
  expect(requests).toHaveLength(6)
  expect(logs).toEqual([
    "streams.pulls: records aren't in descending updated_at order: #7 (updated_at 2027-02-04T00:00:00.000000Z) is " +
      '393 days newer than the oldest record before it, so it reads every page instead of stopping at the cursor. ' +
      'Stopping early again would take incremental.lookbackSeconds above 33955200, at which point every sync reads ' +
      'every page anyway, so leave order and lookbackSeconds as they are.',
  ])
})

test('with param, a desc stream sends the cursor as before and still stops early', async () => {
  const connector = build(
    stream({ incremental: { cursorField: 'updated_at', param: 'since', format: 'date', order: 'desc' } }),
  )
  const list = await read(connector, saved(day(6, 12)))
  expect(describe(list)).toEqual(['10,9', '8', '@09'])
  expect(requests).toEqual([
    '/pulls?sort=updated&direction=desc&since=2026-01-06&page=1&per_page=2',
    '/pulls?sort=updated&direction=desc&since=2026-01-06&page=2&per_page=2',
  ])
})

test('without param or order, every page is read and records older than the cursor are dropped', async () => {
  const connector = build(
    stream({ path: '/oldest-first', params: {}, incremental: { cursorField: 'updated_at' } }),
  )
  const list = await read(connector, saved(day(6)))
  expect(describe(list)).toEqual(['7,8', '9,10', '@09'])
  expect(requests).toHaveLength(6)
  expect(requests.every((r) => !r.includes('since'))).toBe(true)

  requests = []
  const asc = build(
    stream({ path: '/oldest-first', params: {}, incremental: { cursorField: 'updated_at', order: 'asc' } }),
  )
  expect(describe(await read(asc, saved(day(6))))).toEqual(['7,8', '@06', '9,10', '@08', '@09'])
})

test('a partitioned desc stream keeps a cursor, and stops early, per partition', async () => {
  const connector = build(
    stream({
      path: '/pulls/{{ partition.repo }}',
      partition: { type: 'list', name: 'repo', values: ['api', 'web'] },
    }),
  )
  const api = partitionKey({ repo: 'api' })
  const web = partitionKey({ repo: 'web' })
  const list = await read(connector, { partitions: { [api]: { cursor: day(7) } } })
  expect(requests.filter((r) => r.startsWith('/pulls/api'))).toHaveLength(2)
  expect(requests.filter((r) => r.startsWith('/pulls/web'))).toHaveLength(6)
  expect(ids(list)).toEqual([10, 9, 8, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1])
  const checkpoints = list.filter((m) => m.type === 'checkpoint').map((m) => m.state)
  expect(checkpoints).toEqual([
    { partitions: { [api]: { cursor: landed(9) } } },
    { partitions: { [api]: { cursor: landed(9) }, [web]: { cursor: landed(9) } } },
    { partitions: { [api]: { cursor: landed(9) }, [web]: { cursor: landed(9) } } },
  ])
})

test('a desc stream paging through a body cursor stops early too', async () => {
  const connector = build(
    stream({
      method: 'POST',
      path: '/search',
      params: {},
      body: { sort: { updated_at: 'desc' } },
      records: 'results',
      pagination: { type: 'cursor', in: 'body', path: 'next', param: 'after' },
    }),
  )
  expect(ids(await read(connector))).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1])
  expect(requests).toHaveLength(5)

  requests = []
  const list = await read(connector, saved(day(7)))
  expect(describe(list)).toEqual(['10,9', '8', '@09'])
  expect(requests).toEqual(['POST /search after=', 'POST /search after=2'])
})

test("with param and no order, the API's filter is trusted: nothing is dropped client-side", async () => {
  requests = []
  const filtered = await read(
    build(
      stream({
        path: '/oldest-first',
        params: {},
        incremental: { cursorField: 'updated_at', param: 'since', format: 'date' },
      }),
    ),
    saved(day(6, 12)),
  )
  expect(describe(filtered)).toEqual(['7,8', '9,10', '@09'])
})

test('a first sync sends incremental.start without step, so records older than it are never requested', async () => {
  const connector = build(
    stream({
      path: '/oldest-first',
      params: {},
      incremental: { cursorField: 'updated_at', param: 'since', start: day(5) },
    }),
  )
  const list = await read(connector)
  expect(ids(list)).toEqual([6, 7, 8, 9, 10])
  expect(requests[0]).toBe('/oldest-first?since=2026-01-05T00%3A00%3A00.000Z&page=1&per_page=2')

  requests = []
  await read(connector, saved(day(8)))
  expect(requests[0]).toBe('/oldest-first?since=2026-01-08T00%3A00%3A00.000Z&page=1&per_page=2')
})

test.each([
  ['without step', {}],
  ['with step', { step: 'P365D' }],
])('a partitioned first sync sends each partition its own incremental.start (%s)', async (_, windows) => {
  const connector = build(
    stream({
      path: '/oldest-first',
      params: {},
      partition: { type: 'list', name: 'start_date', values: [day(5), day(8)] },
      incremental: {
        cursorField: 'updated_at',
        param: 'since',
        start: '{{ partition.start_date }}',
        ...windows,
      },
    }),
  )
  await read(connector)
  const firstPages = requests.filter((r) => r.includes('page=1&'))
  expect(firstPages).toEqual([
    '/oldest-first?since=2026-01-05T00%3A00%3A00.000Z&page=1&per_page=2',
    '/oldest-first?since=2026-01-08T00%3A00%3A00.000Z&page=1&per_page=2',
  ])
})

const startedAt = (start: string) => ctx(undefined, { start_date: start })
const lastState = (list: ReadMessage[]) =>
  list.findLast((message) => message.type === 'checkpoint')?.state as SavedCheckpointState | undefined
const sinceOf = (request: string | undefined) => new URL(`${base}${request}`).searchParams.get('since')

const fromConfiguredStart = (extra: Partial<NonNullable<StreamInput['incremental']>> = {}) =>
  build(
    stream({
      path: '/oldest-first',
      params: {},
      incremental: { cursorField: 'updated_at', param: 'since', start: '{{ config.start_date }}', ...extra },
    }),
  )

test.each([
  ['without step', {}],
  ['with step', { step: 'P365D' }],
])('a start moved earlier reads the stream again from the new start, once (%s)', async (_, windows) => {
  const connector = fromConfiguredStart(windows)
  const first = await read(connector, undefined, startedAt(day(5)))
  expect(ids(first)).toEqual([6, 7, 8, 9, 10])

  const moved = await read(connector, lastState(first), startedAt(day(2)))
  expect(ids(moved)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(lastState(moved)).toEqual({
    partitions: { '{}': { cursor: landed(9), startMs: Date.parse(day(2)) } },
  })

  requests = []
  const after = await read(connector, lastState(moved), startedAt(day(2)))
  expect(sinceOf(requests[0])).toBe(day(9))
  expect(ids(after)).toEqual([10])
})

test('a read from a start moved earlier that fails part-way is read from the new start again by the next sync', async () => {
  const connector = fromConfiguredStart({ order: 'asc' })
  const first = await read(connector, undefined, startedAt(day(5)))
  const before = lastState(first)

  failingPage = 3
  const seen: ReadMessage[] = []
  const failing = (async () => {
    const [only] = await connector.discover(startedAt(day(1)), { landed: [] })
    for await (const message of connector.read(startedAt(day(1)), { stream: only!, state: before })) {
      seen.push(message)
    }
  })()
  await expect(failing).rejects.toThrow('400')
  expect(ids(seen)).toEqual([1, 2, 3, 4])
  const left = lastState(seen) ?? before

  failingPage = undefined
  requests = []
  const resumed = await read(connector, left, startedAt(day(1)))
  expect(sinceOf(requests[0])).toBe(day(1))
  expect(ids(resumed)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(lastState(resumed)?.partitions['{}']?.startMs).toBe(Date.parse(day(1)))
})

test('a start moved later reads nothing again and keeps the start the stream was read from', async () => {
  const connector = fromConfiguredStart()
  const first = await read(connector, undefined, startedAt(day(5)))

  requests = []
  const later = await read(connector, lastState(first), startedAt(day(7)))
  expect(sinceOf(requests[0])).toBe(day(9))
  expect(ids(later)).toEqual([10])
  expect(lastState(later)).toEqual({
    partitions: { '{}': { cursor: landed(9), startMs: Date.parse(day(5)) } },
  })
})

test('a cursor saved before starts were remembered reads nothing again, and remembers the start it checkpoints with', async () => {
  const connector = fromConfiguredStart()
  const list = await read(connector, saved(day(9)), startedAt(day(2)))
  expect(sinceOf(requests[0])).toBe(day(9))
  expect(ids(list)).toEqual([10])
  expect(lastState(list)).toEqual({
    partitions: { '{}': { cursor: landed(9), startMs: Date.parse(day(2)) } },
  })
})

test('on a partitioned stream only the partitions whose start moved earlier are read again', async () => {
  const connector = build(
    stream({
      path: '/oldest-first',
      params: { repo: '{{ partition.repo }}' },
      partition: { type: 'list', name: 'repo', values: ['api', 'web'] },
      incremental: {
        cursorField: 'updated_at',
        param: 'since',
        start: "{{ partition.repo = 'api' ? config.start_api : config.start_web }}",
      },
    }),
  )
  const starts = (api: string, web: string) => ctx(undefined, { start_api: api, start_web: web })
  const first = await read(connector, undefined, starts(day(5), day(5)))

  requests = []
  await read(connector, lastState(first), starts(day(2), day(5)))
  const firstPages = requests.filter((request) => request.includes('page=1&'))
  expect(
    firstPages.map((request) => [new URL(`${base}${request}`).searchParams.get('repo'), sinceOf(request)]),
  ).toEqual([
    ['api', day(2)],
    ['web', day(9)],
  ])
})

test("an incremental.start that isn't a date-time names the partition it was rendered for", async () => {
  const connector = build(
    stream({
      path: '/oldest-first',
      params: {},
      partition: { type: 'list', name: 'start_date', values: ['soon'] },
      incremental: { cursorField: 'updated_at', param: 'since', start: '{{ partition.start_date }}' },
    }),
  )
  await expect(read(connector)).rejects.toThrow(
    'streams.pulls.incremental.start (start_date soon): "soon" isn\'t a date-time',
  )
})

test('a date-time without an offset is read as UTC, whatever time zone the machine is in', async () => {
  const zoneInEffect = Intl.DateTimeFormat().resolvedOptions().timeZone
  process.env.TZ = 'America/New_York'
  try {
    const connector = build(
      stream({ path: '/naive', params: {}, incremental: { cursorField: 'updated_at', param: 'since' } }),
    )
    const list = await read(connector)
    const times = list.flatMap((m) => (m.type === 'records' ? m.records.map((r) => r.updated_at) : []))
    expect(times).toEqual(['2026-01-01T10:00:00.123456Z', '2026-01-01T12:00:00.000000Z'])
    const checkpoint = list.find((m) => m.type === 'checkpoint')
    expect(cursorOf(checkpoint?.type === 'checkpoint' ? checkpoint.state : undefined)).toBe(
      '2026-01-01T12:00:00.000000Z',
    )

    requests = []
    await read(connector, saved('2026-01-01T12:00:00.000000Z'))
    expect(requests[0]).toBe('/naive?since=2026-01-01T12%3A00%3A00.000Z&page=1&per_page=2')
  } finally {
    process.env.TZ = zoneInEffect
  }
})

test('an incremental.start without an offset is UTC, whatever time zone the machine is in', async () => {
  const zoneInEffect = Intl.DateTimeFormat().resolvedOptions().timeZone
  process.env.TZ = 'America/New_York'
  try {
    const connector = build(
      stream({
        path: '/naive',
        params: {},
        incremental: { cursorField: 'updated_at', param: 'since', start: '2026-01-01T10:00:00' },
      }),
    )
    await read(connector)
    expect(requests[0]).toStartWith('/naive?since=2026-01-01T10%3A00%3A00.000Z&')
  } finally {
    process.env.TZ = zoneInEffect
  }
})

test('a saved cursor without an offset is UTC, whatever time zone the machine is in', async () => {
  const zoneInEffect = Intl.DateTimeFormat().resolvedOptions().timeZone
  process.env.TZ = 'America/New_York'
  try {
    const list = await read(build(stream({})), saved('2026-01-07T00:00:00'))
    expect(describe(list)).toEqual(['10,9', '8', '@09'])
  } finally {
    process.env.TZ = zoneInEffect
  }
})

test('incremental mistakes are spec problems at the field to fix', () => {
  const paths = (incremental: StreamInput['incremental'], extra: Partial<StreamInput> = {}) => {
    const parsed = parseConnectorSpec(spec([stream({ incremental, ...extra })]))
    return 'problems' in parsed ? parsed.problems.map((p) => p.path) : []
  }
  expect(paths({ cursorField: 'updated_at', in: 'body' }, { method: 'POST', body: {} })).toEqual([
    ['streams', 0, 'incremental', 'in'],
  ])
  expect(paths({ cursorField: 'updated_at', order: 'sideways' as 'asc' })).toEqual([
    ['streams', 0, 'incremental', 'order'],
  ])
  expect(
    paths(
      { cursorField: 'id', order: 'desc' },
      { schema: { type: 'object', properties: { id: { type: 'string' } } }, primaryKey: ['id'] },
    ),
  ).toEqual([['streams', 0, 'incremental', 'cursorField']])
  expect(paths({ cursorField: 'updated_at' }, { fullRefreshReason: 'No filter.' })).toEqual([
    ['streams', 0, 'fullRefreshReason'],
  ])
})

test('the GitHub pull requests example reads newest first and stops at the cursor', async () => {
  const pulls = {
    ...PULL_REQUESTS_EXAMPLE_STREAM,
    partition: undefined,
    path: '/pulls',
    pagination: { type: 'page' as const, param: 'page', sizeParam: 'per_page', size: 2 },
  }
  const unpacedSoTheTestWaitsNoSecondBetweenPages = { rateLimit: undefined }
  const parsed = parseConnectorSpec({
    ...EXAMPLE_SPEC,
    hosts: ['127.0.0.1'],
    baseUrl: base,
    auth: { type: 'none' },
    config: [],
    account: undefined,
    ...unpacedSoTheTestWaitsNoSecondBetweenPages,
    streams: [pulls],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  const list = await read(connectorFromSpec(parsed.spec), saved(day(8)))
  expect(ids(list)).toEqual([10, 9])
  expect(requests).toHaveLength(2)
  expect(requests[0]).not.toContain('since')
})
