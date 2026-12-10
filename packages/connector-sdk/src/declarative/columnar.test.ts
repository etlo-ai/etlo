import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext } from '../connector.ts'
import { COLUMNAR_EXAMPLE } from './reference.ts'

const CENSUS = [
  ['NAME', 'P1_001N', 'state'],
  ['Alabama', '5024279', '01'],
  ['Alaska', '733391', '02'],
]

const REPORT_ROWS = [
  ['20261001', 'google', '12', '3'],
  ['20261001', 'newsletter', '4', '0'],
  ['20261002', 'google', '15', '5'],
]

function reportPage(offset: number) {
  const rows = REPORT_ROWS.slice(offset, offset + 2).map(([date, source, users, conversions]) => ({
    dimensionValues: [{ value: date }, { value: source }],
    metricValues: [{ value: users }, { value: conversions }],
  }))
  return {
    dimensionHeaders: [{ name: 'date' }, { name: 'source' }],
    metricHeaders: [
      { name: 'activeUsers', type: 'TYPE_INTEGER' },
      { name: 'conversions', type: 'TYPE_INTEGER' },
    ],
    rows,
    rowCount: REPORT_ROWS.length,
  }
}

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []
let custom: unknown = null

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/census') return Response.json(CENSUS)
      if (url.pathname === '/custom') return Response.json(custom)
      return Response.json(reportPage(Number(url.searchParams.get('offset') ?? 0)))
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  custom = null
})

const ctx: ConnectorContext = {
  config: {},
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: new AbortController().signal,
}

type StreamInput = ConnectorSpecInput['streams'][number]

const CENSUS_STREAM: StreamInput = {
  name: 'population',
  path: '/census',
  columnar: {},
  primaryKey: ['state'],
  schema: {
    type: 'object',
    properties: { NAME: { type: 'string' }, P1_001N: { type: 'integer' }, state: { type: 'string' } },
  },
}

const REPORT_STREAM: StreamInput = {
  name: 'traffic',
  path: '/report',
  records: 'rows',
  columnar: {
    names: ['dimensionHeaders[*].name', 'metricHeaders[*].name'],
    cells: ['dimensionValues', 'metricValues'],
    value: 'value',
  },
  primaryKey: ['date', 'source'],
  schema: {
    type: 'object',
    properties: {
      date: { type: 'string' },
      source: { type: 'string' },
      activeUsers: { type: 'integer' },
      conversions: { type: 'integer' },
    },
  },
  pagination: { type: 'offset', param: 'offset', limitParam: 'limit', limit: 2 },
}

function specInput(stream: StreamInput): ConnectorSpecInput {
  return { id: 'reports', name: 'Reports', hosts: ['127.0.0.1'], baseUrl: base, streams: [stream] }
}

function problems(stream: StreamInput) {
  const parsed = parseConnectorSpec(specInput(stream))
  return 'problems' in parsed ? parsed.problems.map((p) => `${p.path.join('.')}: ${p.message}`) : []
}

function build(stream: StreamInput): Connector {
  const parsed = parseConnectorSpec(specInput(stream))
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function read(connector: Connector) {
  const [stream] = await connector.discover(ctx, { landed: [] })
  const records: Record<string, unknown>[] = []
  for await (const message of connector.read(ctx, { stream: stream!, state: undefined })) {
    if (message.type === 'records') records.push(...message.records)
  }
  return records
}

test("a columnar stream names each row's values by the first row, as us-census sends them", async () => {
  expect(await read(build(CENSUS_STREAM))).toEqual([
    { NAME: 'Alabama', P1_001N: 5024279, state: '01' },
    { NAME: 'Alaska', P1_001N: 733391, state: '02' },
  ])
})

test("a columnar stream joins google-analytics-data-api's header lists and reads each wrapped value", async () => {
  expect(await read(build(REPORT_STREAM))).toEqual([
    { date: '20261001', source: 'google', activeUsers: 12, conversions: 3 },
    { date: '20261001', source: 'newsletter', activeUsers: 4, conversions: 0 },
    { date: '20261002', source: 'google', activeUsers: 15, conversions: 5 },
  ])
  expect(requests).toEqual(['/report?offset=0&limit=2', '/report?offset=2&limit=2'])
})

async function failure(connector: Connector) {
  return read(connector).then(
    () => 'no error',
    (error: unknown) => (error as Error).message,
  )
}

test('a row with more or fewer values than columns fails the stream, naming the option and what to check', async () => {
  const connector = build({ ...CENSUS_STREAM, path: '/custom' })
  custom = [
    ['NAME', 'state'],
    ['Alabama', '01'],
    ['Alaska', '733391', '02'],
  ]
  expect(await failure(connector)).toBe(
    'streams.population: columnar: row 3 has 3 values for 2 columns; check that names and cells read the same ' +
      'columns, or read rows the API shortens (e.g. by leaving out empty cells) with a records expression',
  )
  custom = [['NAME', 'state'], ['Alabama']]
  expect(await failure(connector)).toStartWith(
    'streams.population: columnar: row 2 has 1 value for 2 columns; ',
  )
})

test('a header or row that is missing, not text or repeats a name fails the stream, quoting no value', async () => {
  const connector = build({ ...REPORT_STREAM, path: '/custom', pagination: { type: 'none' } })
  custom = { rows: [] }
  expect(await failure(connector)).toBe(
    'streams.traffic: columnar: names path "dimensionHeaders[*].name" in the response is not a list; point names ' +
      'at the list of column names, or leave it out when the first row holds them',
  )
  custom = { ...reportPage(0), rows: [{ dimensionValues: [{ value: '20261001' }] }] }
  expect(await failure(connector)).toBe(
    'streams.traffic: columnar: cells path "metricValues" in row 1 is not a list; point cells at the list of ' +
      'values in each row, or leave it out when the row is the list',
  )
  custom = { ...reportPage(0), metricHeaders: [{ name: 'date' }, { name: 'conversions' }] }
  expect(await failure(connector)).toBe(
    'streams.traffic: columnar: columns 1 and 3 have the same name; a table needs distinct column names, so ' +
      'name the columns in a records expression',
  )
  custom = { ...reportPage(0), metricHeaders: [{ name: 12 }, { name: 'conversions' }] }
  expect(await failure(connector)).toBe(
    "streams.traffic: columnar: column 3's name is not text; point names at the names themselves, e.g. " +
      'headers[*].name rather than headers',
  )
})

test("a page cursor's lastRecord is the last row as a record", async () => {
  const connector = build({
    ...REPORT_STREAM,
    pagination: { type: 'cursor', token: "{{ lastRecord.date = '20261001' ? '2' : null }}", param: 'offset' },
  })
  expect((await read(connector)).map((r) => r.source)).toEqual(['google', 'newsletter', 'google'])
  expect(requests).toEqual(['/report', '/report?offset=2'])
})

test('the spec check refuses columnar with a records hook or single', () => {
  expect(problems({ ...REPORT_STREAM, records: '{{ response.rows }}' })).toEqual([
    'streams.0.columnar: streams.traffic: columnar reads the rows a records path points at; a records ' +
      'expression names its values itself, so remove columnar',
  ])
  expect(problems({ ...CENSUS_STREAM, single: true })).toEqual([
    'streams.0.columnar: streams.population: columnar reads a list of rows, and single one object; remove single',
  ])
})

test('the spec check refuses names from the first row on a paged stream, whose later pages start with a record', () => {
  expect(problems({ ...CENSUS_STREAM, pagination: { type: 'page', param: 'page', start: 1 } })).toEqual([
    "streams.0.columnar: streams.population: columnar without names reads each page's first row as its column " +
      'names, so a paged stream would drop the first record of every later page; give names as a path to the ' +
      'column names, or read the rows with a records expression',
  ])
  expect(problems({ ...REPORT_STREAM })).toEqual([])
})

test("the format reference's columnar example gives the records it says it does", async () => {
  custom = COLUMNAR_EXAMPLE.response
  const stream: StreamInput = { name: 'traffic', path: '/custom', ...COLUMNAR_EXAMPLE.stream }
  expect(await read(build(stream))).toEqual(COLUMNAR_EXAMPLE.gives)
})

test('a columnar page with no rows has no records, even with the names in its first row', async () => {
  custom = []
  expect(await read(build({ ...CENSUS_STREAM, path: '/custom' }))).toEqual([])
})
