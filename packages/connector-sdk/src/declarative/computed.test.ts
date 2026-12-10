import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'

const day = (n: number) => Date.UTC(2026, 0, n)
interface Task {
  id: number
  title: string
  owner?: { first: string; last: string }
  state: string
  updated: number
}
let tasks: Task[] = []
const PROJECTS = [
  { key: 'alpha', archived: false },
  { key: 'beta', archived: true },
  { key: 'gamma', archived: false },
]
const SNOWFLAKES = `{ "items": [
  { "id": 7 },
  { "id": 1311706813464461312 }, { "id": "1311706813464461313" },
  { "id": -9007199254740993 }, { "id": "-9007199254740993" }
] }`
let requests: { path: string; query: Record<string, string> }[] = []
let server: ReturnType<typeof Bun.serve>
let base: string

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const query = Object.fromEntries(url.searchParams)
      requests.push({ path: url.pathname, query })
      if (url.pathname === '/projects') return Response.json({ items: PROJECTS })
      if (url.pathname === '/snowflakes') return new Response(SNOWFLAKES)
      const from = query.from === undefined ? -Infinity : Date.parse(query.from)
      const to = query.to === undefined ? Infinity : Date.parse(query.to)
      const page = Number(query.page ?? 1)
      const matching = tasks.filter((task) => task.updated >= from && task.updated <= to)
      const items = matching
        .slice((page - 1) * 2, page * 2)
        .map((task) => ({ ...task, updated: new Date(task.updated).toISOString() }))
      return Response.json({ items })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  setSystemTime(new Date('2026-02-01T00:00:00Z'))
  tasks = []
  requests = []
})
afterEach(() => setSystemTime())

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

const TASK_SCHEMA = {
  type: 'object' as const,
  properties: {
    id: { type: 'integer' as const },
    title: { type: 'string' as const },
    updated: { type: 'string' as const, format: 'date-time' as const },
    owner_name: { type: 'string' as const },
    title_length: { type: 'integer' as const },
  },
}

function spec(stream: Partial<StreamInput>): ConnectorSpecInput {
  return {
    id: 'tasks',
    name: 'Tasks',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    config: [
      { key: 'token', label: 'Token', type: 'secret', required: true },
      { key: 'states', label: 'States', type: 'list' },
    ],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'task',
        path: '/tasks',
        records: 'items',
        primaryKey: ['id'],
        schema: TASK_SCHEMA,
        pagination: { type: 'page', param: 'page', size: 2 },
        ...stream,
      },
    ],
  }
}

function build(input: ConnectorSpecInput): Connector {
  const parsed = parseConnectorSpec(input)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function read(connector: Connector, state?: unknown, context = ctx(), killAfter?: number) {
  const [stream] = await connector.discover(context, { landed: [] })
  const messages: ReadMessage[] = []
  let checkpoints = 0
  for await (const message of connector.read(context, { stream: stream!, state })) {
    messages.push(message)
    if (message.type === 'checkpoint' && ++checkpoints === killAfter) break
  }
  const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
  const saved = messages.flatMap((m) => (m.type === 'checkpoint' ? [m.state] : [])).at(-1) ?? state
  return { records, saved }
}

const task = (id: number, more: Partial<Task> = {}): Task => ({
  id,
  title: `Task ${id}`,
  state: 'open',
  updated: day(id),
  ...more,
})

test('a computed column is filled from each record', async () => {
  tasks = [task(1, { owner: { first: 'Ada', last: 'Lovelace' } }), task(2), task(3, { title: 'Short' })]
  const connector = build(
    spec({
      computed: {
        owner_name: "{{ record.owner ? record.owner.first & ' ' & record.owner.last }}",
        title_length: '{{ $length(record.title) }}',
      },
    }),
  )
  const { records } = await read(connector)
  expect(records.map((r) => [r.id, r.owner_name, r.title_length])).toEqual([
    [1, 'Ada Lovelace', 6],
    [2, null, 6],
    [3, null, 5],
  ])
})

test("a computed column and a filter use JSONata's regex functions and literals", async () => {
  tasks = [
    task(1, { title: 'Fix #12 now' }),
    task(2, { title: 'DRAFT: plan' }),
    task(3, { title: 'No ticket' }),
  ]
  const connector = build(
    spec({
      schema: { ...TASK_SCHEMA, properties: { ...TASK_SCHEMA.properties, ticket: { type: 'string' } } },
      computed: { ticket: '{{ $match(record.title, /(?<=#)\\d+/).match }}' },
      filter: '{{ $not($contains(record.title, /^draft:/i)) }}',
    }),
  )
  const { records } = await read(connector)
  expect(records.map((r) => [r.id, r.ticket])).toEqual([
    [1, '12'],
    [3, null],
  ])
})

const windowed = (): Partial<StreamInput> => ({
  params: { project: '{{ partition.project }}' },
  partition: { type: 'list', name: 'project', values: ['alpha'] },
  incremental: {
    cursorField: 'updated',
    param: 'from',
    endParam: 'to',
    step: 'P10D',
    start: '2026-01-01T00:00:00Z',
  },
  schema: { ...TASK_SCHEMA, properties: { ...TASK_SCHEMA.properties, read_in: { type: 'string' } } },
  computed: {
    read_in:
      "{{ partition.project & ' ' & $substring(window.start, 0, 10) & '/' & $substring(window.end, 0, 10) }}",
  },
  filter: "{{ record.state != 'archived' }}",
})

test('a computed column reads the partition and the window, and a killed sync resumes with its next windows', async () => {
  tasks = [task(2), task(3), task(12, { state: 'archived' }), task(13), task(22)]
  const whole = await read(build(spec(windowed())))
  expect(whole.records.map((r) => [r.id, r.read_in])).toEqual([
    [2, 'alpha 2026-01-01/2026-01-11'],
    [3, 'alpha 2026-01-01/2026-01-11'],
    [13, 'alpha 2026-01-11/2026-01-21'],
    [22, 'alpha 2026-01-21/2026-01-31'],
  ])

  const killed = await read(build(spec(windowed())), undefined, ctx(), 1)
  expect(killed.records.map((r) => r.id)).toEqual([2, 3])
  const resumed = await read(build(spec(windowed())), killed.saved)
  expect(resumed.records.map((r) => [r.id, r.read_in])).toEqual([
    [3, 'alpha 2026-01-03/2026-01-13'],
    [13, 'alpha 2026-01-03/2026-01-13'],
    [22, 'alpha 2026-01-13/2026-01-23'],
  ])
  expect(resumed.saved).toEqual(whole.saved)
})

test('a filter drops the records it rejects, before they reach the table or the cursor', async () => {
  tasks = [task(1), task(2, { state: 'done' }), task(3), task(4, { state: 'archived' })]
  const connector = build(
    spec({
      filter: "{{ record.state != 'archived' and $not(record.state in config.states) }}",
      incremental: { cursorField: 'updated', order: 'asc' },
    }),
  )
  const { records, saved } = await read(connector, undefined, ctx({ states: 'done' }))
  expect(records.map((r) => r.id)).toEqual([1, 3])
  expect(saved).toEqual({ partitions: { '{}': { cursor: '2026-01-03T00:00:00.000000Z' } } })
})

function problems(input: ConnectorSpecInput) {
  const parsed = parseConnectorSpec(input)
  return 'problems' in parsed ? parsed.problems : []
}

test('computed fields and filters are problems where they read what their record or stream lacks', () => {
  const found = problems(
    spec({
      params: { owner: '{{ record.owner }}' },
      fields: { title: 'name' },
      computed: {
        nowhere: '{{ record.x }}',
        title: '{{ record.name }}',
        owner_name: '{{ window.start }}',
        title_length: '{{ $length(config.missing) }}',
      },
      filter: 'state {{ record.state }}',
    }),
  )
  expect(found.map((p) => [p.path, p.message])).toEqual([
    [
      ['streams', 0, 'params', 'owner'],
      expect.stringContaining("record is read only in a stream's computed and filter"),
    ],
    [['streams', 0, 'computed', 'owner_name'], expect.stringContaining('needs incremental')],
    [
      ['streams', 0, 'computed', 'title_length'],
      expect.stringContaining("config.missing, which isn't in config"),
    ],
    [['streams', 0, 'computed', 'nowhere'], expect.stringContaining('not in schema.properties')],
    [['streams', 0, 'computed', 'title'], expect.stringContaining('set it in fields or computed')],
    [['streams', 0, 'filter'], expect.stringContaining('one {{ }} expression')],
  ])
})

test('a computed field or filter that fails names its path, without a secret the record echoes', async () => {
  tasks = [task(1, { title: SECRET })]
  const failing = async (stream: Partial<StreamInput>) => {
    const error = await read(build(spec(stream))).then(
      () => null,
      (thrown: unknown) => thrown as Error,
    )
    return error?.message ?? ''
  }
  const computed = await failing({ computed: { owner_name: '{{ $number(record.title) }}' } })
  expect(computed).toStartWith('streams.task.computed.owner_name: ')
  expect(computed).not.toContain(SECRET)
  expect(computed).toContain('***')
  const filter = await failing({ filter: '{{ $number(record.title) > 1 }}' })
  expect(filter).toStartWith('streams.task.filter: ')
  expect(filter).not.toContain(SECRET)
})

test('a filter compares an id past 2^53 with a number by its value, whether the API sent it as a number or as text', async () => {
  const connector = build(
    spec({
      path: '/snowflakes',
      pagination: { type: 'page', param: 'page', size: 10 },
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
      filter: '{{ record.id > 1000 }}',
    }),
  )
  const { records } = await read(connector)
  expect(records.map((r) => r.id)).toEqual(['1311706813464461312', '1311706813464461313'])
})

test('an id past 2^53 orders exactly against its neighbour, and other text against a number fails as in JSONata', async () => {
  const snowflakes = (filter: string) =>
    build(
      spec({
        path: '/snowflakes',
        pagination: { type: 'page', param: 'page', size: 10 },
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
        filter,
      }),
    )
  const below = await read(snowflakes('{{ record.id < -9007199254740992 }}'))
  expect(below.records.map((r) => r.id)).toEqual(['-9007199254740993', '-9007199254740993'])
  const longer = await read(snowflakes("{{ record.id > '9999999999999999' }}"))
  expect(longer.records.map((r) => r.id)).toEqual(['1311706813464461312', '1311706813464461313'])
  const shorter = await read(snowflakes("{{ $string(record.id) > '100' }}"))
  expect(shorter.records.map((r) => r.id)).toEqual([7, '1311706813464461312', '1311706813464461313'])
  const error = await read(snowflakes('{{ $string(record.id) > 1000 }}')).then(
    () => null,
    (thrown: unknown) => thrown as Error,
  )
  expect(error?.message).toBe(
    'streams.task.filter: {{ $string(record.id) > 1000 }} failed: The values "7" and 1000 either side of operator ">" must be of the same data type (at character 20)',
  )
})

test("a parent's dropped records give its children no partition", async () => {
  const input = spec({
    params: { project: '{{ partition.project }}' },
    partition: { type: 'parent', stream: 'project', values: { project: 'key' } },
  })
  input.streams.unshift({
    name: 'project',
    path: '/projects',
    records: 'items',
    hidden: true,
    primaryKey: ['key'],
    schema: { type: 'object', properties: { key: { type: 'string' } } },
    filter: '{{ $not(record.archived) }}',
  })
  await read(build(input))
  const projects = requests.filter((r) => r.path === '/tasks').map((r) => r.query.project)
  expect(projects).toEqual(['alpha', 'gamma'])
})
