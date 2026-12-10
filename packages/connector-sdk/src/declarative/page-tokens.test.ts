import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext } from '../connector.ts'

const day = (n: number) => `2026-01-${String(n).padStart(2, '0')}T00:00:00.000Z`
const TICKETS = [1, 2, 3, 4, 5, 6, 7].map((id) => ({
  id,
  team: id % 2 ? 'red' : 'blue',
  updated_at: day(id),
}))

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(url.search)
      const params = url.searchParams
      const after = params.get('after')
      if (after !== null && params.has('order')) {
        const error = 'the order travels with the position after= names, so it goes with the first page only'
        return Response.json({ error }, { status: 400 })
      }
      const since = params.get('since')
      const team = params.get('team')
      const rows = TICKETS.filter(
        (t) => (!since || t.updated_at >= since) && (!team || t.team === team) && t.id > Number(after ?? 0),
      )
      return Response.json({ tickets: rows.slice(0, 2), startAt: Number(params.get('startAt') ?? 0) })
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

type StreamInput = ConnectorSpecInput['streams'][number]

function build(stream: Partial<StreamInput>): Connector {
  const parsed = parseConnectorSpec({
    id: 'tickets',
    name: 'Tickets',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    config: [{ key: 'team', label: 'Team', type: 'string' }],
    streams: [
      {
        name: 'tickets',
        path: '/tickets',
        primaryKey: ['id'],
        records: 'tickets',
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
        },
        pagination: { type: 'cursor', token: '{{ lastRecord.id }}', param: 'after' },
        incremental: { cursorField: 'updated_at', param: 'since', order: 'asc' },
        ...stream,
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

function problems(stream: Partial<StreamInput>) {
  const parsed = parseConnectorSpec({
    id: 'tickets',
    name: 'Tickets',
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1',
    config: [{ key: 'team', label: 'Team', type: 'string' }],
    streams: [
      {
        name: 'tickets',
        path: '/tickets',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
        ...stream,
      },
    ],
  })
  return 'problems' in parsed ? parsed.problems.map((p) => `${p.path.join('.')}: ${p.message}`) : []
}

async function read(
  connector: Connector,
  state?: unknown,
  killAfter?: number,
  config?: Record<string, unknown>,
) {
  const [stream] = await connector.discover(ctx(config), { landed: [] })
  const ids: unknown[] = []
  let saved = state
  let checkpoints = 0
  for await (const message of connector.read(ctx(config), { stream: stream!, state })) {
    if (message.type === 'records') ids.push(...message.records.map((record) => record.id))
    if (message.type !== 'checkpoint') continue
    saved = message.state
    if (++checkpoints === killAfter) break
  }
  return { ids, saved }
}

test('a token taken from the last record pages through, and a killed sync resumes from what it saved', async () => {
  const connector = build({})
  const whole = await read(connector)
  expect(whole.ids).toEqual([1, 2, 3, 4, 5, 6, 7])
  expect(requests).toEqual(['', '?after=2', '?after=4', '?after=6', '?after=7'])

  const killed = await read(connector, undefined, 2)
  expect(killed.ids).toEqual([1, 2, 3, 4])
  requests = []
  const resumed = await read(connector, killed.saved)
  expect(resumed.ids).toEqual([3, 4, 5, 6, 7])
  expect(requests[0]).toBe(`?since=${encodeURIComponent(day(3))}`)
})

test('a param can go with the first page only, or only when its setting has a value, also after a resume', async () => {
  const connector = build({ params: { order: "{{ firstPage ? 'asc' }}", team: '{{ config.team }}' } })
  const killed = await read(connector, undefined, 1)
  expect(killed.ids).toEqual([1, 2])
  expect(requests).toEqual(['?order=asc'])

  requests = []
  const resumed = await read(connector, killed.saved)
  expect(resumed.ids).toEqual([1, 2, 3, 4, 5, 6, 7])
  const since = `since=${encodeURIComponent(day(1))}`
  expect(requests).toEqual([
    `?order=asc&${since}`,
    `?${since}&after=2`,
    `?${since}&after=4`,
    `?${since}&after=6`,
    `?${since}&after=7`,
  ])

  requests = []
  const red = await read(connector, undefined, undefined, { team: 'red' })
  expect(red.ids).toEqual([1, 3, 5, 7])
  expect(requests).toEqual(['?order=asc&team=red', '?team=red&after=3', '?team=red&after=7'])
})

test('the spec check wants path or token, and the page and firstPage only where they exist', () => {
  expect(problems({ pagination: { type: 'cursor', param: 'after' } })).toEqual([
    'streams.0.pagination: streams.tickets: a cursor pagination needs path or token',
  ])
  expect(
    problems({ pagination: { type: 'cursor', path: 'next', token: '{{ lastRecord.id }}', param: 'after' } }),
  ).toEqual(['streams.0.pagination: streams.tickets: a cursor pagination takes path or token, not both'])
  expect(problems({ pagination: { type: 'next_url' } })).toEqual([
    'streams.0.pagination: streams.tickets: a next_url pagination needs path or url',
  ])

  const misplaced = problems({
    params: { after: '{{ lastRecord.id }}' },
    headers: { 'x-first': "{{ firstPage ? 'yes' }}" },
    pagination: { type: 'cursor', token: '{{ firstPage ?: response.next & config.teem }}', param: 'after' },
  })
  expect(misplaced).toEqual([
    expect.stringMatching(
      /^streams\.0\.params\.after: .*reads "lastRecord".*only in a pagination's token or url$/,
    ),
    expect.stringMatching(/^streams\.0\.headers\.x-first: .*reads "firstPage".*only in a stream's params$/),
    expect.stringMatching(/^streams\.0\.pagination\.token: .*reads "firstPage"/),
    expect.stringMatching(/^streams\.0\.pagination\.token: .*config\.teem, which isn't in config/),
  ])
})
