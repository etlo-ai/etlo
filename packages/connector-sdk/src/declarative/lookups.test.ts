import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'

const DEALS = [
  { id: '1', updated: '2026-01-02T00:00:00.000Z' },
  { id: '2', updated: '2026-01-03T00:00:00.000Z' },
  { id: '3', updated: '2026-01-04T00:00:00.000Z' },
]
const COMPANIES: Record<string, number[]> = { '1': [10, 11], '2': [12] }
const ARCHIVED = [{ id: '9', updated: '2025-12-01T00:00:00.000Z' }]

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []
let versions: (string | null)[] = []
let archivedFails = false

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'POST') {
        const { inputs } = (await request.json()) as { inputs: { id: string }[] }
        const ids = inputs.map((input) => input.id)
        requests.push(`POST ${url.pathname} ${ids.join(',')}`)
        versions.push(request.headers.get('x-version'))
        if (url.pathname === '/gone/batch' && ids.includes('3')) {
          return Response.json({ message: 'Not Found' }, { status: 404 })
        }
        const results = ids
          .filter((id) => COMPANIES[id])
          .map((id) => ({ from: { id }, to: COMPANIES[id]!.map((toObjectId) => ({ toObjectId })) }))
        return Response.json({ results })
      }
      requests.push(`${url.pathname}${url.search}`)
      if (url.searchParams.get('archived') === 'true') {
        if (!archivedFails) return Response.json({ results: ARCHIVED })
        const gone = url.searchParams.get('page') === '2'
        if (gone) return Response.json({ message: 'Not Found' }, { status: 404 })
        return Response.json({ results: [...ARCHIVED, { id: '8', updated: '2025-12-02T00:00:00.000Z' }] })
      }
      const since = url.searchParams.get('since')
      const page = Number(url.searchParams.get('page') ?? 1)
      const deals = since ? DEALS.filter((deal) => deal.updated >= since) : DEALS
      return Response.json({ results: deals.slice((page - 1) * 2, page * 2) })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  versions = []
  archivedFails = false
  logs = []
})

let logs: string[] = []
const ctx = (): ConnectorContext => ({
  config: {},
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: (message) => logs.push(message),
  debug: () => {},
  signal: new AbortController().signal,
})

type StreamInput = ConnectorSpecInput['streams'][number]
type LookupInput = NonNullable<StreamInput['lookups']>[number]

const companies = (path = '/companies/batch'): LookupInput => ({
  field: 'companies',
  path,
  ids: 'id',
  param: 'inputs',
  in: 'body',
  item: 'id',
  batchSize: 2,
  records: 'results',
  match: 'from.id',
  value: 'to[*].toObjectId',
})

function build(extra: Partial<StreamInput>): Connector {
  const stream: StreamInput = {
    name: 'deal',
    path: '/deals',
    records: 'results',
    primaryKey: ['id'],
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        updated: { type: 'string', format: 'date-time' },
        companies: { type: 'array', items: { type: 'integer' }, singular: 'company' },
      },
    },
    pagination: { type: 'page', param: 'page', size: 2 },
    responseRules: [{ status: [404], action: 'skip', message: 'the deal is gone' }],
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
  const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
  const checkpoints = messages.flatMap((m) => (m.type === 'checkpoint' ? [m.state] : []))
  return { records, checkpoints, error }
}

test("a lookup adds each batch's results to the records they name", async () => {
  const { records, error } = await read(build({ lookups: [companies()] }))
  expect(error).toBeUndefined()
  expect(records.map((r) => [r.id, r.companies])).toEqual([
    ['1', [10, 11]],
    ['2', [12]],
    ['3', []],
  ])
  expect(requests).toEqual([
    '/deals?page=1',
    'POST /companies/batch 1,2',
    '/deals?page=2',
    'POST /companies/batch 3',
  ])
})

test('a lookup batch that a skip rule matches fails the read instead of storing records without it', async () => {
  const { records, error } = await read(build({ lookups: [companies('/gone/batch')] }))
  expect(records.map((r) => r.id)).toEqual(['1', '2'])
  expect(String(error)).toContain('streams.deal: lookups.companies: HTTP 404')
  expect(String(error)).toContain("A lookup can't be skipped")
})

test('a lookup field must be declared in the schema', () => {
  const parsed = parseConnectorSpec({
    id: 'crm',
    name: 'CRM',
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1',
    streams: [
      {
        name: 'deal',
        path: '/deals',
        schema: { type: 'object', properties: { id: { type: 'string' } } },
        lookups: [companies()],
        tombstones: { params: { archived: 'true' } },
      },
    ],
  })
  expect('problems' in parsed && parsed.problems.map((p) => p.path)).toEqual([
    ['streams', 0, 'lookups', 0, 'field'],
    ['streams', 0, 'tombstones'],
  ])
})

test('tombstones are read after the records, marked deleted, without the cursor', async () => {
  const connector = build({
    params: {},
    incremental: { cursorField: 'updated', param: 'since' },
    tombstones: { params: { archived: 'true' } },
  })
  const { records, checkpoints } = await read(connector, {
    partitions: { '{}': { cursor: '2026-01-03T00:00:00.000Z' } },
  })
  expect(records.map((r) => [r.id, r._deleted ?? false])).toEqual([
    ['2', false],
    ['3', false],
    ['9', true],
  ])
  expect(requests).toEqual([
    '/deals?since=2026-01-03T00%3A00%3A00.000Z&page=1',
    '/deals?since=2026-01-03T00%3A00%3A00.000Z&page=2',
    '/deals?archived=true&page=1',
  ])
  expect(checkpoints).toEqual([{ partitions: { '{}': { cursor: '2026-01-04T00:00:00.000000Z' } } }])
})

test('a page larger than the batch size is looked up in several batches, with the stream headers', async () => {
  const { records } = await read(
    build({ headers: { 'x-version': '4' }, lookups: [{ ...companies(), batchSize: 1 }] }),
  )
  expect(records.map((r) => [r.id, r.companies])).toEqual([
    ['1', [10, 11]],
    ['2', [12]],
    ['3', []],
  ])
  expect(requests).toEqual([
    '/deals?page=1',
    'POST /companies/batch 1',
    'POST /companies/batch 2',
    '/deals?page=2',
    'POST /companies/batch 3',
  ])
  expect(versions).toEqual(['4', '4', '4'])
})

test("a record with no id at the lookup's path isn't looked up, and its field stays null", async () => {
  const { records } = await read(build({ lookups: [{ ...companies(), ids: 'external_id' }] }))
  expect(records.map((r) => r.companies)).toEqual([null, null, null])
  expect(requests.filter((r) => r.startsWith('POST'))).toEqual([])
})

test('a skip on a later page of the tombstone read keeps what it read, and the sync goes on', async () => {
  archivedFails = true
  const { records, error } = await read(build({ tombstones: { params: { archived: 'true' } } }))
  expect(error).toBeUndefined()
  expect(records.filter((r) => r._deleted).map((r) => r.id)).toEqual(['9', '8'])
  expect(logs.some((line) => line.includes('streams.deal: tombstones: skipped'))).toBe(true)
})

test('a read logs one line with its lookup batches and tombstones', async () => {
  await read(build({ lookups: [companies()], tombstones: { params: { archived: 'true' } } }))
  expect(logs).toContain('streams.deal: read 2 lookup batches, 1 tombstone')
})
