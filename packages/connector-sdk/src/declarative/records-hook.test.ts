import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { EXPRESSION_LIMITS, RECORDS_LIMITS, Template } from './expressions.ts'
import { connectorSpecSchema } from './spec.ts'
import { noDial, type Connector, type ConnectorContext } from '../connector.ts'
import { RECORDS_EXAMPLES } from './reference.ts'

const DEALS = [1, 2, 3].map((id) => ({
  id,
  archived: false,
  propertiesWithHistory: {
    stage: [
      { value: `won-${id}`, timestamp: `2026-01-0${id}T12:00:00.000Z` },
      { value: `open-${id}`, timestamp: `2026-01-0${id}T08:00:00.000Z` },
    ],
    hs_lastmodifieddate: [{ value: 'skipped', timestamp: `2026-01-0${id}T12:00:00.000Z` }],
  },
}))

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
      if (url.pathname === '/custom') return Response.json(custom, { headers: { 'X-Region': 'eu-1' } })
      const after = Number(url.searchParams.get('after') ?? 0)
      const since = url.searchParams.get('since') ?? ''
      const changed = (deal: (typeof DEALS)[number]) =>
        deal.propertiesWithHistory.stage.some((version) => version.timestamp >= since)
      const page = DEALS.filter((deal) => deal.id > after && changed(deal)).slice(0, 2)
      const echo = request.headers.get('authorization') ?? ''
      return Response.json({ results: page }, { headers: { 'X-Region': 'eu-1', 'X-Echo': echo } })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
  custom = null
})

const SECRET = 'tok-SECRET-123'

const ctx = (config: Record<string, unknown> = {}): ConnectorContext => ({
  config,
  secrets: { token: SECRET },
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: new AbortController().signal,
})

type StreamInput = ConnectorSpecInput['streams'][number]

const EXPLODE =
  "{{ response.results.($deal := $; $each(propertiesWithHistory, function($versions, $name) { $name = 'hs_lastmodifieddate' " +
  "? [] : $versions.{ 'dealId': $deal.id, 'property': $name, 'value': value, 'timestamp': timestamp } }).$) }}"

const HISTORY_SCHEMA = {
  type: 'object',
  properties: {
    dealId: { type: 'integer' },
    property: { type: 'string' },
    value: { type: 'string' },
    timestamp: { type: 'string', format: 'date-time' },
  },
} as const

function specInput(stream: Partial<StreamInput>): ConnectorSpecInput {
  return {
    id: 'crm',
    name: 'CRM',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    config: [
      { key: 'token', label: 'Token', type: 'secret', required: true },
      { key: 'portal', label: 'Portal', type: 'string' },
    ],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'deal_history',
        path: '/deals',
        primaryKey: ['dealId', 'property', 'timestamp'],
        records: EXPLODE,
        schema: HISTORY_SCHEMA,
        pagination: { type: 'cursor', token: '{{ lastRecord.dealId }}', param: 'after' },
        ...stream,
      },
    ],
  }
}

function problems(stream: Partial<StreamInput>) {
  const parsed = parseConnectorSpec(specInput(stream))
  return 'problems' in parsed ? parsed.problems.map((p) => `${p.path.join('.')}: ${p.message}`) : []
}

function build(stream: Partial<StreamInput>): Connector {
  const parsed = parseConnectorSpec(specInput(stream))
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function read(
  connector: Connector,
  options: { state?: unknown; killAfter?: number; config?: Record<string, unknown> } = {},
) {
  const context = ctx(options.config)
  const [stream] = await connector.discover(context, { landed: [] })
  const records: Record<string, unknown>[] = []
  let saved = options.state
  let checkpoints = 0
  for await (const message of connector.read(context, { stream: stream!, state: options.state })) {
    if (message.type === 'records') records.push(...message.records)
    if (message.type !== 'checkpoint') continue
    saved = message.state
    if (++checkpoints === options.killAfter) break
  }
  return { records, saved }
}

test('a records hook explodes each item into several records, and the page cursor reads its last one', async () => {
  const { records } = await read(build({}))
  expect(records.map((r) => `${r.dealId} ${r.property} ${r.value}`)).toEqual([
    '1 stage won-1',
    '1 stage open-1',
    '2 stage won-2',
    '2 stage open-2',
    '3 stage won-3',
    '3 stage open-3',
  ])
  expect(requests).toEqual(['/deals', '/deals?after=2', '/deals?after=3'])
})

test("the filter, computed fields and the cursor run on the records hook's records, and a killed sync resumes", async () => {
  const connector = build({
    filter: "{{ $not($contains(record.value, 'open')) }}",
    computed: { label: "{{ record.property & '=' & record.value }}" },
    schema: { ...HISTORY_SCHEMA, properties: { ...HISTORY_SCHEMA.properties, label: { type: 'string' } } },
    incremental: { cursorField: 'timestamp', param: 'since', order: 'asc' },
  })
  const whole = await read(connector)
  expect(whole.records.map((r) => r.label)).toEqual(['stage=won-1', 'stage=won-2', 'stage=won-3'])

  const killed = await read(connector, { killAfter: 1 })
  expect(killed.records.map((r) => r.dealId)).toEqual([1, 2])
  requests = []
  const resumed = await read(connector, { state: killed.saved })
  const since = encodeURIComponent('2026-01-01T12:00:00.000Z')
  expect(requests).toEqual([
    `/deals?since=${since}`,
    `/deals?since=${since}&after=2`,
    `/deals?since=${since}&after=3`,
  ])
  expect(resumed.records.map((r) => r.label)).toEqual(['stage=won-1', 'stage=won-2', 'stage=won-3'])
})

test('the spec check refuses a records hook that reads a secret, the wrong scope or has text around it', () => {
  expect(problems({ records: "{{ response.results.{ 'dealId': id, 'value': $$.secrets.token } }}" })).toEqual(
    [
      "streams.0.records: \"{{ response.results.{ 'dealId': id, 'value': $$.secrets.token } }}\" reads secrets, which " +
        "a records expression can't: what it returns lands in a table. Send a credential with auth instead",
    ],
  )
  expect(problems({ records: '{{ response.results[id > $$.lastRecord.dealId] }}' })).toEqual([
    expect.stringMatching(/^streams\.0\.records: .*reads "lastRecord".*only in a pagination's token or url$/),
  ])
  expect(problems({ records: '{{ response.results.{ "dealId": id, "at": $$.window.start } }}' })).toEqual([
    expect.stringMatching(/^streams\.0\.records: .*reads window, which needs incremental/),
  ])
  expect(problems({ records: 'results {{ response.results }}' })).toEqual([])
  expect(problems({ records: '{{ response.results }} ' })).toEqual([
    'streams.0.records: streams.deal_history: records "{{ response.results }} " must be one {{ }} expression, ' +
      'with no text around it',
  ])
  expect(problems({ records: '{{ response.results[ }}' })).toEqual([
    expect.stringMatching(/^streams\.0\.records: \{\{ response\.results\[ \}\} isn't a valid expression/),
  ])
  expect(problems({ records: '{{ response.deal }}', single: true, pagination: { type: 'none' } })).toEqual([
    'streams.0.single: streams.deal_history: single reads the object at a records path; a records expression ' +
      'gives one object as one record itself, so remove single',
  ])
})

const customStream = (records: string, more: Partial<StreamInput> = {}): Partial<StreamInput> => ({
  name: 'custom',
  path: '/custom',
  primaryKey: ['id'],
  records,
  schema: { type: 'object', properties: { id: { type: 'integer' }, label: { type: ['null', 'string'] } } },
  pagination: { type: 'none' },
  ...more,
})

async function readCustom(
  body: unknown,
  records: string,
  more: Partial<StreamInput> = {},
  config: Record<string, unknown> = {},
) {
  custom = body
  try {
    const result = await read(build(customStream(records, more)), { config })
    return result.records
  } catch (error) {
    return (error as Error).message
  }
}

test('a records hook may give one object as one record, and null or nothing as no records', async () => {
  expect(await readCustom({ account: { id: 7, label: 'main' } }, '{{ response.account }}')).toEqual([
    { id: 7, label: 'main' },
  ])
  expect(await readCustom({ account: null }, '{{ response.account }}')).toEqual([])
  expect(await readCustom({}, '{{ response.missing }}')).toEqual([])
  expect(await readCustom({ items: [] }, '{{ response.items }}')).toEqual([])
})

test('a plain value the records hook wraps is a record; one left unwrapped fails the stream, naming the hook', async () => {
  const body = { ids: [3, 4] }
  expect(await readCustom(body, "{{ response.ids.{ 'id': $ } }}")).toEqual([
    { id: 3, label: null },
    { id: 4, label: null },
  ])
  const unwrapped = await readCustom(body, '{{ response.ids }}')
  expect(unwrapped).toBe(
    'streams.custom.records: {{ response.ids }} gave a number as item 1, not an object; each item becomes one ' +
      'record, so wrap a plain value in one, e.g. $.{ "value": $ }',
  )
  const nested = await readCustom(
    { groups: [[{ id: 1 }], [{ id: 2 }]] },
    '{{ $map(response.groups, function($g) { [$g] }) }}',
  )
  expect(nested).toContain('gave a list as item 1, not an object')
})

test('plain values need no records hook: a records path lands them, read by a field of "" or computed from record', async () => {
  expect(await readCustom({ ids: [3, 4] }, 'ids', { fields: { id: '' } })).toEqual([
    { id: 3, label: null },
    { id: 4, label: null },
  ])
  const computed = { computed: { id: "{{ $number($substringAfter(record, 'accounts/')) }}" } }
  expect(await readCustom({ names: ['accounts/3', 'accounts/4'] }, 'names', computed)).toEqual([
    { id: 3, label: null },
    { id: 4, label: null },
  ])
})

test('a records hook that throws on a later page fails the stream, naming it, without the secret it quoted', async () => {
  const failing =
    "{{ response.results.(id = 3 ? $number($$.headers.`x-echo`) : { 'dealId': id, 'property': 'stage', " +
    "'value': 'v', 'timestamp': '2026-01-01T00:00:00Z' }) }}"
  const error = await read(build({ records: failing })).then(
    () => null,
    (thrown: unknown) => thrown as Error,
  )
  expect(requests).toEqual(['/deals', '/deals?after=2'])
  expect(error?.message).toStartWith(`streams.deal_history.records: ${failing} failed: `)
  expect(error?.message).toContain('***')
  expect(error?.message).not.toContain(SECRET)
})

test("the format reference's examples give the records it says they do", async () => {
  for (const [name, example] of Object.entries(RECORDS_EXAMPLES)) {
    const records = await readCustom(example.response, example.records, {
      primaryKey: [],
      schema: example.schema,
    })
    expect([name, records]).toEqual([name, example.gives])
  }
})

test("a records hook's caps are sized for a page: it may build 12,000 records, more than an expression's 10,000 items", async () => {
  expect(EXPRESSION_LIMITS.items).toBe(10_000)
  const result = await readCustom({}, "{{ [1..12000].{ 'id': $ } }}")
  expect(Array.isArray(result) && result.length).toBe(12_000)
})

const CAP_CASE_TIMEOUT_MS = 20_000

test.each([
  {
    cap: 'items',
    body: {},
    expression: '{{ $count([1..200000]) ? [] }}',
    message: 'built a list longer than 100,000 items, the most a records expression may',
  },
  {
    cap: 'depth',
    body: {},
    expression: '{{ ($f := function($n) { 1 + $f($n + 1) }; $f(0)) ? [] }}',
    message: 'nested deeper than 500 levels',
  },
  {
    cap: 'text',
    body: {},
    expression: "{{ $pad('x', 2000000) ? [] }}",
    message: 'built text longer than 1,000,000 characters',
  },
  {
    cap: 'records',
    body: { items: Array.from({ length: 60000 }, (_, i) => ({ id: i + 1 })) },
    expression: '{{ response.items }}',
    message:
      'returned 60,000 records, more than the 50,000 a records expression may return for one page; ask the API for smaller pages',
  },
  {
    cap: 'size',
    body: {},
    expression: "{{ [1..20].{ 'id': $, 'label': $pad('', 600000, 'x') } }}",
    message:
      'returned records longer than 10,000,000 characters of JSON, the most a records expression may return for one page',
  },
])(
  'a records hook that exceeds its $cap cap fails the stream, naming the hook and the cap',
  async ({ body, expression, message }) => {
    const result = await readCustom(body, expression)
    expect(result).toEqual(expect.stringContaining(message))
    expect(result).toStartWith(`streams.custom.records: ${expression} `)
  },
  CAP_CASE_TIMEOUT_MS,
)

test('a records expression that exceeds its time or step cap fails naming that cap', async () => {
  const input = { config: {}, partition: {}, response: {}, headers: {} }
  const slow = Template.parse(
    `{{ $map([1..5000], function($n) { $match('${'a'.repeat(21)}!', /(a+)+b/) }) ? [] }}`,
    { ...RECORDS_LIMITS, timeMs: 100 },
  )
  if ('error' in slow) throw new Error(slow.error)
  await expect(slow.records(input, 'streams.custom.records', {})).rejects.toThrow(
    'ran longer than 100 ms, the most a records expression may take',
  )

  const steppy = Template.parse('{{ $sum([1..2000].$sum([1..8].($ * 2))) ? [] }}', {
    ...RECORDS_LIMITS,
    steps: 20_000,
    timeMs: 5_000,
  })
  if ('error' in steppy) throw new Error(steppy.error)
  await expect(steppy.records(input, 'streams.custom.records', {})).rejects.toThrow(
    'took more than 20,000 steps, the most a records expression may take; simplify it, or ask the API for smaller pages',
  )
})

test('a records hook reads the response, its headers, the partition, the window and the settings', async () => {
  // JSONata: inside response.items.{ }, a name reads the item; $$ reads the expression's input.
  const seen =
    "{{ response.items.{ 'id': id, 'updated': updated, 'label': $join([$$.partition.region, $$.headers.`x-region`, " +
    "$$.config.portal, $$.window.end = $$.window.end ? 'windowed'], ' ') } }}"
  const stream: Partial<StreamInput> = {
    partition: { type: 'list', name: 'region', values: ['eu'] },
    schema: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        label: { type: ['null', 'string'] },
        region: { type: 'string' },
        updated: { type: 'string', format: 'date-time' },
      },
    },
    incremental: { cursorField: 'updated', param: 'since' },
  }
  const body = { items: [{ id: 1, updated: '2026-02-01T00:00:00Z' }] }
  expect(await readCustom(body, seen, stream, { portal: 'acme' })).toEqual([
    {
      id: 1,
      label: 'eu eu-1 acme windowed',
      region: 'eu',
      updated: '2026-02-01T00:00:00.000000Z',
    },
  ])
})

test('a records hook, a computed field and a filter run with no secrets in their input, even ones the spec check would refuse', async () => {
  custom = { items: [{ id: 1 }] }
  const unchecked = connectorSpecSchema.parse(
    specInput(
      customStream("{{ response.items.{ 'id': id, 'label': $join($keys($$), ',') } }}", {
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            label: { type: ['null', 'string'] },
            whole: { type: ['null', 'string'] },
          },
        },
        computed: { whole: '{{ $string($) }}' },
        filter: "{{ $lookup($$, 'secrets').token ? false : true }}",
      }),
    ),
  )
  const { records } = await read(connectorFromSpec(unchecked))
  expect(records).toHaveLength(1)
  expect(records[0]!.label).toBe('config,partition,response,headers')
  expect(JSON.stringify(records)).not.toContain(SECRET)
})
