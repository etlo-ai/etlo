import { afterAll, beforeAll, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type TraceEvent } from '../connector.ts'
import { testConnector } from '../testing.ts'

const PAGES: Record<string, unknown[]> = {
  '1': [{ id: 1, title: 'Login fails', points: 3 }],
  '2': [{ id: 2, title: 'Slow search', points: 'lots', priority: 'high' }],
}

const CHANGED = [
  { id: 1, title: 'Login fails', points: 3, updated: '2026-01-01T00:00:00Z' },
  { id: 2, title: 'Export hangs', points: 5, updated: '2026-01-02T00:00:00Z' },
  { id: 3, title: 'Slow search', points: 'lots', priority: 'high', updated: '2026-01-03T00:00:00Z' },
]

const MEMBER_NAMED_RECORDS =
  '[{"id":1},{"id":2,"constructor":"real","toString":"t","valueOf":5},{"id":3,"__proto__":{"polluted":"yes"}}]'

type StreamSpecInput = ConnectorSpecInput['streams'][number]

let server: ReturnType<typeof Bun.serve>
let base: string

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const page = url.searchParams.get('page') ?? '1'
      if (url.pathname === '/fitting') return Response.json(page === '1' ? PAGES['1'] : [])
      // JS: an object literal's __proto__ sets its prototype, so /members sends its records as raw text.
      if (url.pathname === '/members') {
        return new Response(page === '1' ? MEMBER_NAMED_RECORDS : '[]', {
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/changed') {
        const since = url.searchParams.get('since') ?? ''
        const changed = CHANGED.filter((ticket) => ticket.updated >= since)
        return Response.json(changed.slice(Number(page) - 1, Number(page)))
      }
      return Response.json(PAGES[page] ?? [])
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))

function ticketStream(extra: Partial<StreamSpecInput> = {}): StreamSpecInput {
  return {
    name: 'ticket',
    path: '/tickets',
    primaryKey: ['id'],
    pagination: { type: 'page', param: 'page' },
    schema: {
      type: 'object',
      properties: { id: { type: 'integer' }, title: { type: 'string' }, points: { type: 'integer' } },
    },
    ...extra,
  }
}

function build(stream: StreamSpecInput) {
  const spec: ConnectorSpecInput = {
    id: 'tickets',
    name: 'Tickets',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    streams: [stream],
  }
  const parsed = parseConnectorSpec(spec)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function sync(connector: Connector, from: { state?: unknown; killAfter?: number } = {}) {
  const traced: TraceEvent[] = []
  const logged: string[] = []
  const ctx: ConnectorContext = {
    config: {},
    secrets: {},
    fetch: globalThis.fetch,
    dial: noDial,
    log: (line) => logged.push(line),
    debug: () => {},
    signal: new AbortController().signal,
    trace: (event) => traced.push(event),
  }
  const [stream] = await connector.discover(ctx, { landed: [] })
  const pages: Record<string, unknown>[][] = []
  let error: unknown = null
  let saved = from.state
  let checkpoints = 0
  try {
    for await (const message of connector.read(ctx, { stream: stream!, state: from.state })) {
      if (message.type === 'records') pages.push(message.records)
      if (message.type !== 'checkpoint') continue
      saved = message.state
      checkpoints++
      if (checkpoints === from.killAfter) break
    }
  } catch (caught) {
    error = caught
  }
  const changes = traced.filter((event) => event.type === 'unknown_field' || event.type === 'type_drift')
  return { stream: stream!, pages, changes, logged, error, saved }
}

const UNKNOWN_PRIORITY = { type: 'unknown_field', stream: 'ticket', field: 'priority' } as const
const DRIFTED_POINTS = {
  type: 'type_drift',
  stream: 'ticket',
  column: 'points',
  columnType: 'BIGINT',
  sent: 'string',
} as const
const MET = [UNKNOWN_PRIORITY, DRIFTED_POINTS]
const POINTS_MISFIT = { _sync_errors: [{ column: 'points', value: 'lots', error: 'BIGINT: not a number' }] }

test('drop leaves unknown fields out and stores a drifted value as null, listed as a misfit, and the trace says what it met', async () => {
  const { stream, pages, changes, logged, error } = await sync(build(ticketStream({ schemaDrift: 'drop' })))

  expect(error).toBeNull()
  expect(Object.keys(stream.columns)).toEqual(['id', 'title', 'points'])
  expect(pages).toEqual([
    [{ id: 1, title: 'Login fails', points: 3 }],
    [{ id: 2, title: 'Slow search', points: null, ...POINTS_MISFIT }],
    [],
  ])
  expect(changes).toEqual(MET)
  expect(logged).toContain('streams.ticket: couldn\'t convert "lots" in column "points" to BIGINT')
})

test('keep holds unknown fields and drifted values in the extra column, so the second page loses nothing', async () => {
  const { stream, pages, changes, error } = await sync(build(ticketStream({ schemaDrift: 'keep' })))

  expect(error).toBeNull()
  expect(stream.columns).toEqual({ id: 'BIGINT', title: 'VARCHAR', points: 'BIGINT', extra: 'JSON' })
  expect(pages).toEqual([
    [{ id: 1, title: 'Login fails', points: 3, extra: null }],
    [
      {
        id: 2,
        title: 'Slow search',
        points: null,
        extra: { priority: 'high', points: 'lots' },
        ...POINTS_MISFIT,
      },
    ],
    [],
  ])
  expect(changes).toEqual(MET)
})

test('a sync killed before the drift and resumed keeps what drifted, and traces it in the resumed read', async () => {
  const changed = ticketStream({
    path: '/changed',
    schemaDrift: 'keep',
    schema: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        title: { type: 'string' },
        points: { type: 'integer' },
        updated: { type: 'string', format: 'date-time' },
      },
    },
    incremental: { cursorField: 'updated', param: 'since', order: 'asc' },
  })
  const fitting = (id: number, title: string, points: number, day: string) => ({
    id,
    title,
    points,
    updated: `2026-01-${day}T00:00:00.000000Z`,
    extra: null,
  })

  const killed = await sync(build(changed), { killAfter: 1 })
  expect(killed.pages.flat()).toEqual([
    fitting(1, 'Login fails', 3, '01'),
    fitting(2, 'Export hangs', 5, '02'),
  ])
  expect(killed.changes).toEqual([])

  const resumed = await sync(build(changed), { state: killed.saved })
  expect(resumed.error).toBeNull()
  expect(resumed.pages.flat()).toEqual([
    fitting(1, 'Login fails', 3, '01'),
    fitting(2, 'Export hangs', 5, '02'),
    {
      id: 3,
      title: 'Slow search',
      points: null,
      updated: '2026-01-03T00:00:00.000000Z',
      extra: { priority: 'high', points: 'lots' },
      ...POINTS_MISFIT,
    },
  ])
  expect(resumed.changes).toEqual(MET)
})

test('fail stops the stream at the first record that does not fit, after the pages that did', async () => {
  const { pages, changes, error } = await sync(build(ticketStream({ schemaDrift: 'fail' })))

  expect(pages).toEqual([[{ id: 1, title: 'Login fails', points: 3 }]])
  expect((error as Error).message).toBe(
    'streams.ticket: the API sent a field the schema doesn\'t list: priority. schemaDrift is "fail", so the ' +
      'stream stops here; add it to the schema, or set schemaDrift to keep or drop.',
  )
  expect(changes).toEqual([UNKNOWN_PRIORITY])
})

test('fail names a drifted column when every field is known', async () => {
  const properties = {
    id: { type: 'integer' as const },
    title: { type: 'string' as const },
    points: { type: 'integer' as const },
    priority: { type: 'string' as const },
  }
  const stream = ticketStream({ schemaDrift: 'fail', schema: { type: 'object', properties } })
  const { pages, changes, error } = await sync(build(stream))

  expect(pages).toHaveLength(1)
  expect((error as Error).message).toBe(
    'streams.ticket: column "points" got a string that doesn\'t convert to BIGINT. schemaDrift is "fail", so the ' +
      "stream stops here; correct the column's type in the schema, or set schemaDrift to keep or drop.",
  )
  expect(changes).toEqual([DRIFTED_POINTS])
})

test('keep needs the extra column free: a schema column or partition of that name is a problem', () => {
  const properties = { id: { type: 'integer' as const }, extra: { type: 'string' as const } }
  const stream = ticketStream({ schemaDrift: 'keep', schema: { type: 'object', properties } })
  const spec: ConnectorSpecInput = {
    id: 'tickets',
    name: 'Tickets',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    streams: [stream],
  }
  const parsed = parseConnectorSpec(spec)

  expect('problems' in parsed && parsed.problems).toEqual([
    {
      path: ['streams', 0, 'schemaDrift'],
      message:
        'streams.ticket: keep stores what doesn\'t fit the schema in the column "extra", which the stream already has; ' +
        'rename that column (with fields), or set schemaDrift to drop or fail',
    },
  ])
})

test('a field the spec reads in any way is known: by a path, in a computed field or in a filter', async () => {
  const properties = {
    id: { type: 'integer' as const },
    name: { type: 'string' as const },
    rank: { type: 'string' as const },
  }
  const stream = ticketStream({
    schemaDrift: 'fail',
    schema: { type: 'object', properties },
    fields: { name: 'title' },
    computed: { rank: "{{ record.priority ? record.priority : 'none' }}" },
    filter: '{{ $exists(record.points) }}',
  })
  const { changes, error } = await sync(build(stream))

  expect(error).toBeNull()
  expect(changes).toEqual([])
})

test("a connector test shows keep's extra column, and an empty one is no wrong path", async () => {
  const ctx: ConnectorContext = {
    config: {},
    secrets: {},
    fetch: globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
  const connector = build(ticketStream({ path: '/fitting', schemaDrift: 'keep' }))
  const [result] = (await testConnector(connector, ctx)).streams

  expect(result!.tables).toEqual({ ticket: ['id', 'title', 'points', 'extra'] })
  expect(result!.warnings).toEqual([])
  expect(result!.emptyFields).toEqual(['extra'])
})

test('fields named like Object members read only what the record holds: missing is null, its own lands, __proto__ is kept', async () => {
  const properties = {
    id: { type: 'integer' as const },
    constructor: { type: 'string' as const },
    toString: { type: 'string' as const },
    valueOf: { type: 'integer' as const },
  }
  const stream = ticketStream({
    path: '/members',
    schemaDrift: 'keep',
    schema: { type: 'object', properties },
  })
  const { pages, error } = await sync(build(stream))

  expect(error).toBeNull()
  const missing = { constructor: null, toString: null, valueOf: null }
  expect(pages.flat()).toEqual([
    { id: 1, ...missing, extra: null },
    { id: 2, constructor: 'real', toString: 't', valueOf: 5, extra: null },
    { id: 3, ...missing, extra: { ['__proto__']: { polluted: 'yes' } } },
  ])
})
