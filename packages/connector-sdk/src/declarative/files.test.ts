import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { testConnector } from '../testing.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

const CARDS = [
  { id: 1, name: 'Bolt', kind: 'spell', updated: '2026-01-01T00:00:00.000Z' },
  { id: 2, name: 'Bear', kind: 'creature', updated: '2026-01-02T00:00:00.000Z' },
  { id: 3, name: 'Island', kind: 'land', updated: '2026-01-03T00:00:00.000Z' },
  { id: 4, name: 'Wolf', kind: 'creature', updated: '2026-01-04T00:00:00.000Z' },
]

const jsonLines = (records: unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join('')

let server: ReturnType<typeof Bun.serve>
let base: string
let requests: string[] = []
let serve: (url: URL, request: Request) => Response | Promise<Response>

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'POST') {
        const { inputs } = (await request.json()) as { inputs: { id: number }[] }
        const results = inputs.map(({ id }) => ({ from: { id }, to: [{ name: `set-${id}` }] }))
        return Response.json({ results })
      }
      requests.push(`${url.pathname}${url.search}`)
      return serve(url, request)
    },
  })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  requests = []
})

const ctx = (signal = new AbortController().signal): ConnectorContext => ({
  config: {},
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal,
})

const cardStream = (extra: Partial<StreamInput> = {}): StreamInput => ({
  name: 'card',
  path: '/cards.jsonl',
  file: { format: 'jsonl' },
  primaryKey: ['id'],
  schema: {
    type: 'object',
    properties: {
      id: { type: 'integer' },
      name: { type: 'string' },
      kind: { type: 'string' },
      updated: { type: 'string', format: 'date-time' },
    },
  },
  ...extra,
})

function build(extra: Partial<StreamInput> = {}, baseUrl = base): Connector {
  const parsed = parseConnectorSpec({
    id: 'cards',
    name: 'Cards',
    hosts: ['127.0.0.1'],
    baseUrl,
    streams: [cardStream(extra)],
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
  return { messages, records, checkpoints, error }
}

test("a JSON Lines response is read line by line into records, and the stream's filter, computed fields, lookups and cursor run on them", async () => {
  serve = (url) => {
    const since = url.searchParams.get('since')
    const cards = since ? CARDS.filter((card) => card.updated >= since) : CARDS
    return new Response(`\n${jsonLines(cards.slice(0, 2))}\n  \n${jsonLines(cards.slice(2))}`)
  }
  const connector = build({
    filter: "{{ record.kind != 'land' }}",
    computed: { title: '{{ $uppercase(record.name) }}' },
    lookups: [
      {
        field: 'sets',
        path: '/sets',
        ids: 'id',
        param: 'inputs',
        in: 'body',
        item: 'id',
        records: 'results',
        match: 'from.id',
        value: 'to[*].name',
      },
    ],
    incremental: { cursorField: 'updated', param: 'since', order: 'asc' },
    schema: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        name: { type: 'string' },
        kind: { type: 'string' },
        title: { type: 'string' },
        updated: { type: 'string', format: 'date-time' },
        sets: { type: 'array', items: { type: 'string' }, singular: 'set' },
      },
    },
  })

  const first = await read(connector)
  expect(first.error).toBeUndefined()
  expect(first.records.map(({ id, title, sets }) => ({ id, title, sets }))).toEqual([
    { id: 1, title: 'BOLT', sets: ['set-1'] },
    { id: 2, title: 'BEAR', sets: ['set-2'] },
    { id: 4, title: 'WOLF', sets: ['set-4'] },
  ])

  const again = await read(connector, first.checkpoints.at(-1))
  expect(requests.at(-1)).toBe('/cards.jsonl?since=2026-01-04T00%3A00%3A00.000Z')
  expect(again.records.map((record) => record.id)).toEqual([4])
})

test('a gzipped body is unpacked with nothing declaring it, and a plain one is read as it is', async () => {
  const connector = build()
  serve = () =>
    new Response(Bun.gzipSync(jsonLines(CARDS)), { headers: { 'content-type': 'application/gzip' } })
  const gzipped = await read(connector)
  serve = () => new Response(jsonLines(CARDS), { headers: { 'content-type': 'application/x-ndjson' } })
  const plain = await read(connector)

  expect(gzipped.error).toBeUndefined()
  expect(gzipped.records.map((record) => record.name)).toEqual(['Bolt', 'Bear', 'Island', 'Wolf'])
  expect(plain.records).toEqual(gzipped.records)
})

const numbered = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: from + i,
    name: `card ${from + i}`,
    kind: 'creature',
    updated: '2026-01-01T00:00:00.000Z',
  }))

function heldBack(before: unknown[], after: Promise<unknown[]>) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(jsonLines(before)))
        controller.enqueue(encoder.encode(jsonLines(await after)))
        controller.close()
      },
    }),
  )
}

test('2,500 lines arrive as three pages, the first yielded before the server has sent the last line', async () => {
  let firstPageSeen = (_: unknown[]) => {}
  const rest = new Promise<unknown[]>((resolve) => (firstPageSeen = resolve))
  serve = () => heldBack(numbered(1, 1_200), rest)
  const connector = build()
  const [stream] = await connector.discover(ctx(), { landed: [] })

  const pages: number[] = []
  for await (const message of connector.read(ctx(), { stream: stream!, state: undefined })) {
    if (message.type !== 'records') continue
    pages.push(message.records.length)
    if (pages.length === 1) firstPageSeen(numbered(1_201, 1_300))
  }
  expect(pages).toEqual([1_000, 1_000, 500])
})

async function cutOff(lines: string) {
  const sent = new TextEncoder().encode(lines)
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(socket) {
        socket.write(`HTTP/1.1 200 OK\r\ncontent-length: ${sent.length * 2}\r\n\r\n`)
        socket.write(sent)
        setTimeout(() => socket.end(), 20)
      },
    },
  })
  try {
    return await read(build({}, `http://127.0.0.1:${listener.port}`))
  } finally {
    listener.stop(true)
  }
}

test("a line that isn't JSON fails the read with its line number", async () => {
  serve = () => new Response(`${jsonLines(CARDS.slice(0, 2))}\n{"id": 3, "name": "Isl\n`)
  const { error } = await read(build())
  expect((error as Error).message).toBe(`streams.card: line 4 of the file isn't JSON: {"id": 3, "name": "Isl`)
})

test('a line longer than 16 MB fails the read with its line number, before it is held whole', async () => {
  const long = `{"id": 3, "name": "${'x'.repeat(16 * 1024 * 1024)}"}\n`
  serve = () => new Response(`${jsonLines(CARDS.slice(0, 2))}${long}`)
  const { error } = await read(build())
  expect((error as Error).message).toBe(
    'streams.card: line 3 of the file is longer than 16 MB, the most a line may hold',
  )
})

test('a body cut off, plain or gzipped, fails the read with the number of lines read', async () => {
  const plain = await cutOff(jsonLines(numbered(1, 30)))
  const gzipped = Bun.gzipSync(jsonLines(numbered(1, 3_000)))
  serve = () => new Response(gzipped.slice(0, gzipped.length / 2))
  const shortGzip = await read(build())

  expect((plain.error as Error).message).toStartWith('streams.card: the file broke off after 30 lines (')
  expect((plain.error as Error).message).toEndWith('); the next sync reads it again from the start.')
  expect((shortGzip.error as Error).message).toMatch(
    /^streams\.card: the file broke off after [\d,]+ lines \(/,
  )
  expect(plain.records).toEqual([])
})

function problemsOf(extra: Partial<StreamInput>, transport: Partial<ConnectorSpecInput> = {}) {
  const parsed = parseConnectorSpec({
    id: 'cards',
    name: 'Cards',
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1:1',
    streams: [cardStream(extra)],
    ...transport,
  } as ConnectorSpecInput)
  return 'problems' in parsed ? parsed.problems : []
}

test("a file's lines are its records and it has no pages, so records, columnar, single and pagination beside it are refused at their paths", () => {
  expect(problemsOf({ records: 'data' })).toEqual([
    {
      path: ['streams', 0, 'records'],
      message:
        "streams.card: a file's lines are its records, so it has no records; read a field inside a line with a fields path",
    },
  ])
  expect(problemsOf({ pagination: { type: 'page', param: 'page' } })).toEqual([
    {
      path: ['streams', 0, 'pagination'],
      message: 'streams.card: a file is read to its end, so it has no pages to ask for; remove pagination',
    },
  ])
  expect(problemsOf({ columnar: { names: 'columns' } }).map((problem) => problem.path)).toContainEqual([
    'streams',
    0,
    'columnar',
  ])
  expect(problemsOf({ single: true }).map((problem) => problem.path)).toEqual([['streams', 0, 'single']])
})

test('a file on a browser connector is refused at its path', () => {
  const browser = { transport: 'browser', browser: { startPage: 'http://127.0.0.1:1/' } } as const
  expect(problemsOf({}, browser)).toEqual([
    {
      path: ['streams', 0, 'file'],
      message:
        'streams.card: a file is downloaded over HTTP, so only a connector with transport "http" reads one; remove file',
    },
  ])
})

test("the page limit doesn't apply to a file's pages", async () => {
  serve = () => new Response(jsonLines(numbered(1, 2_500)))
  const { records, error } = await read(build({ maxPages: 1 }))
  expect(error).toBeUndefined()
  expect(records).toHaveLength(2_500)
})

function download(lines: unknown[]) {
  let heard = () => {}
  const cancelled = new Promise<void>((resolve) => (heard = resolve))
  const respond = (_url: URL, request: Request) => {
    request.signal.addEventListener('abort', heard)
    const sent = new TextEncoder().encode(jsonLines(lines))
    return new Response(new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(sent) }))
  }
  return { respond, cancelled }
}

test('the connector test reads its pages of a file, reports the usual diagnostics, and the server sees the download cancelled', async () => {
  const cards = numbered(1, 4_500).map((card) => ({ ...card, rarity: 'common', flavor: '' }))
  const { respond, cancelled } = download(cards)
  serve = respond
  const result = await testConnector(build(), ctx())

  const [card] = result.streams
  expect(card).toMatchObject({ stream: 'card', pages: 3, records: 3_000, error: null })
  expect(card!.unmappedFields).toEqual(['rarity', 'flavor'])
  expect(card!.sample.map((record) => record.id)).toEqual([1, 2, 3])
  await cancelled
})

test("a connector's check on a file stream passes on the file's answer and cancels the download", async () => {
  const { respond, cancelled } = download(numbered(1, 10))
  serve = respond

  await build().check!(ctx())

  await cancelled
})

test('a stop ends a download at once, though the lines already received hold more pages', async () => {
  const { respond, cancelled } = download(numbered(1, 4_500))
  serve = respond
  const connector = build()
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const stop = new AbortController()
  let pages = 0
  const reading = (async () => {
    for await (const message of connector.read(ctx(stop.signal), { stream: stream!, state: undefined })) {
      if (message.type !== 'records') continue
      pages++
      stop.abort(new Error('the sync was stopped'))
    }
  })()

  await expect(reading).rejects.toThrow('the sync was stopped')
  await cancelled
  expect(pages).toBe(1)
})

test("a download that takes longer than a request's timeout is read to its end: the timeout covers the wait for the response", async () => {
  const timeoutMs = 80
  serve = () => {
    // oxlint-disable-next-line etlo/no-sleep-in-tests -- a slow download, so the body outlasts the request's timeout
    const late = Bun.sleep(timeoutMs * 1.5).then(() => numbered(11, 10))
    return heldBack(numbered(1, 10), late)
  }
  const connector = build()
  const [stream] = await connector.discover(ctx(), { landed: [] })
  const timed = {
    ...ctx(),
    requestLimits: { retries: 0, timeoutMs, maxRetryAfterMs: 1_000, run: 'a test' },
  }
  const records: unknown[] = []
  for await (const message of connector.read(timed, { stream: stream!, state: undefined })) {
    if (message.type === 'records') records.push(...message.records)
  }
  expect(records).toHaveLength(20)
})
