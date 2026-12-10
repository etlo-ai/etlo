import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { testConnector } from '../testing.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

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
        const { inputs } = (await request.json()) as { inputs: { id: string | number }[] }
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
  path: '/cards.json',
  file: { format: 'json_array' },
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

const jsonItems = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) =>
    JSON.stringify({
      id: from + i,
      name: `card ${from + i}`,
      kind: 'creature',
      updated: '2026-01-01T00:00:00.000Z',
    }),
  ).join(',')

function chunkedBytes(bytes: Uint8Array, chunkSize: number) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += chunkSize) {
        controller.enqueue(bytes.subarray(at, Math.min(at + chunkSize, bytes.length)))
      }
      controller.close()
    },
  })
}

describe('streaming json_array reads', () => {
  test('streams top-level JSON array with large integers, BOM, tiny chunks, filter, computed, lookups, and incremental cursor', async () => {
    const rawJson = `[
      {"id": 9007199254740993, "label": "Bolt \\"1\\"", "kind": "spell", "updated": "2026-01-01T00:00:00.000Z"},
      {"id": 2, "label": "Island", "kind": "land", "updated": "2026-01-02T00:00:00.000Z"},
      {"id": 9007199254740995, "label": "Wolf", "kind": "creature", "updated": "2026-01-03T00:00:00.000Z"}
    ]`
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(rawJson)])
    serve = () => new Response(chunkedBytes(withBom, 3), { headers: { 'content-type': 'application/json' } })

    const connector = build({
      filter: "{{ record.kind != 'land' }}",
      fields: { name: 'label' },
      computed: { title: '{{ $uppercase(record.label) }}' },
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
    expect(first.records).toEqual([
      {
        id: '9007199254740993',
        name: 'Bolt "1"',
        kind: 'spell',
        title: 'BOLT "1"',
        updated: '2026-01-01T00:00:00.000000Z',
        sets: ['set-9007199254740993'],
      },
      {
        id: '9007199254740995',
        name: 'Wolf',
        kind: 'creature',
        title: 'WOLF',
        updated: '2026-01-03T00:00:00.000000Z',
        sets: ['set-9007199254740995'],
      },
    ])

    await read(connector, first.checkpoints.at(-1))
    expect(requests.at(-1)).toBe('/cards.json?since=2026-01-03T00%3A00%3A00.000Z')
  })

  test('streams nested recordsPath shapes: results, data.items, [*].results[*], and pages[0].items', async () => {
    const wrapped = JSON.stringify({
      meta: { note: 'ignored } ] "text"', count: 2, flags: [true, false, null, -1.5e2] },
      results: [
        { id: 1, name: 'Bolt', kind: 'spell', updated: '2026-01-01T00:00:00.000Z' },
        { id: 2, name: 'Bear', kind: 'creature', updated: '2026-01-02T00:00:00.000Z' },
      ],
      tail: { done: true },
    })
    serve = () => new Response(chunkedBytes(new TextEncoder().encode(wrapped), 5))
    const byResults = await read(build({ file: { format: 'json_array', recordsPath: 'results' } }))
    expect(byResults.error).toBeUndefined()
    expect(byResults.records.map((r) => r.id)).toEqual([1, 2])

    const deep = JSON.stringify({
      data: {
        items: [{ id: 10, name: 'Oak', kind: 'land', updated: '2026-01-01T00:00:00.000Z' }],
      },
    })
    serve = () => new Response(deep)
    const byDeep = await read(build({ file: { format: 'json_array', recordsPath: 'data.items' } }))
    expect(byDeep.error).toBeUndefined()
    expect(byDeep.records.map((r) => r.id)).toEqual([10])

    const batched = JSON.stringify([
      {
        batch: 1,
        results: [
          { id: 1, name: 'A', kind: 'spell', updated: '2026-01-01T00:00:00.000Z' },
          { id: 2, name: 'B', kind: 'spell', updated: '2026-01-01T00:00:00.000Z' },
        ],
      },
      { batch: 2, results: [] },
      { batch: 3, results: null },
      {
        batch: 4,
        results: [{ id: 3, name: 'C', kind: 'spell', updated: '2026-01-01T00:00:00.000Z' }],
      },
    ])
    serve = () => new Response(chunkedBytes(new TextEncoder().encode(batched), 4))
    const byWildcard = await read(build({ file: { format: 'json_array', recordsPath: '[*].results[*]' } }))
    expect(byWildcard.error).toBeUndefined()
    expect(byWildcard.records.map((r) => r.id)).toEqual([1, 2, 3])

    const indexed = JSON.stringify({
      pages: [
        { items: [{ id: 7, name: 'Seven', kind: 'spell', updated: '2026-01-01T00:00:00.000Z' }] },
        { items: [{ id: 8, name: 'Eight', kind: 'spell', updated: '2026-01-01T00:00:00.000Z' }] },
      ],
    })
    serve = () => new Response(indexed)
    const byIndex = await read(build({ file: { format: 'json_array', recordsPath: 'pages[0].items' } }))
    expect(byIndex.error).toBeUndefined()
    expect(byIndex.records.map((r) => r.id)).toEqual([7])
  })

  test('streams plain and gzipped JSON arrays via both response body and file.url', async () => {
    const body = `[${jsonItems(1, 3)}]`
    serve = () => new Response(Bun.gzipSync(body), { headers: { 'content-type': 'application/gzip' } })
    const gzipped = await read(build())
    expect(gzipped.error).toBeUndefined()
    expect(gzipped.records.map((r) => r.id)).toEqual([1, 2, 3])

    serve = (url) => {
      if (url.pathname === '/bulk/cards') {
        return Response.json({ download_uri: `${base}/files/cards.json.gz` })
      }
      return new Response(Bun.gzipSync(body))
    }
    const viaUrl = await read(
      build({ path: '/bulk/cards', file: { format: 'json_array', url: '{{ response.download_uri }}' } }),
    )
    expect(viaUrl.error).toBeUndefined()
    expect(viaUrl.records).toEqual(gzipped.records)
  })

  test('2,500 JSON array records arrive as three pages, the first yielded before the server finishes sending', async () => {
    let firstPageSeen = (_: string) => {}
    const rest = new Promise<string>((resolve) => (firstPageSeen = resolve))
    const encoder = new TextEncoder()
    serve = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode(`{"results":[${jsonItems(1, 1_200)}`))
            controller.enqueue(encoder.encode(`,${await rest}]}`))
            controller.close()
          },
        }),
      )
    const connector = build({ file: { format: 'json_array', recordsPath: 'results' } })
    const [stream] = await connector.discover(ctx(), { landed: [] })

    const pages: number[] = []
    for await (const message of connector.read(ctx(), { stream: stream!, state: undefined })) {
      if (message.type !== 'records') continue
      pages.push(message.records.length)
      if (pages.length === 1) firstPageSeen(jsonItems(1_201, 1_300))
    }
    expect(pages).toEqual([1_000, 1_000, 500])
  })

  test('empty JSON arrays yield zero records cleanly', async () => {
    serve = () => new Response('[]')
    expect((await read(build())).records).toEqual([])

    serve = () => new Response('{"results":[]}')
    const nested = await read(build({ file: { format: 'json_array', recordsPath: 'results' } }))
    expect(nested.error).toBeUndefined()
    expect(nested.records).toEqual([])

    serve = () => new Response('[]')
    const wildcard = await read(build({ file: { format: 'json_array', recordsPath: '[*].results[*]' } }))
    expect(wildcard.error).toBeUndefined()
    expect(wildcard.records).toEqual([])
  })
})

function openDownload(body: string) {
  let heard = () => {}
  const cancelled = new Promise<void>((resolve) => (heard = resolve))
  const respond = (_url: URL, request: Request) => {
    request.signal.addEventListener('abort', heard)
    const sent = new TextEncoder().encode(body)
    return new Response(new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(sent) }))
  }
  return { respond, cancelled }
}

async function cutOffJson(body: string) {
  const sent = new TextEncoder().encode(body)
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

describe('json_array error handling and cancellation', () => {
  test('fails cleanly on invalid JSON, trailing garbage, wrong root type, or missing recordsPath', async () => {
    for (const bad of ['', '   ', '[{"id": 1},]', '[{"id": 1}] trailing', '[{"id": ', '{}', '{"a": 1}']) {
      serve = () => new Response(bad)
      const { error } = await read(build())
      expect((error as Error).message).toMatch(/JSON|array/i)
    }

    for (const bad of ['{"other": 1}', '{"results": {"a": 1}}', '[]']) {
      serve = () => new Response(bad)
      const { error } = await read(build({ file: { format: 'json_array', recordsPath: 'results' } }))
      expect((error as Error).message).toContain('recordsPath "results" did not point to a JSON array')
    }
  })

  test('a JSON array element exceeding 16 MB fails naming the record number before holding it whole', async () => {
    const huge = `{"id":2,"name":"${'x'.repeat(16 * 1024 * 1024)}"}`
    serve = () => new Response(`[${jsonItems(1, 1)},${huge}]`)
    const { error } = await read(build())
    expect((error as Error).message).toBe(
      'streams.card: record 2 of the file is longer than 16 MB, the most a record may hold',
    )
  })

  test('a cut-off JSON array download, plain or gzipped, fails naming how many records were read', async () => {
    const plain = await cutOffJson(`[${jsonItems(1, 30)},`)
    const gzipped = Bun.gzipSync(`[${jsonItems(1, 3_000)}]`)
    serve = () => new Response(gzipped.slice(0, gzipped.length / 2))
    const shortGzip = await read(build())

    expect((plain.error as Error).message).toStartWith('streams.card: the file broke off after 30 records (')
    expect((plain.error as Error).message).toEndWith('); the next sync reads it again from the start.')
    expect((shortGzip.error as Error).message).toMatch(
      /^streams\.card: the file broke off after [\d,]+ records \(/,
    )
    expect(plain.records).toEqual([])
  })

  test('the connector test reads its page budget of a JSON array file and cancels the remaining download', async () => {
    const items = Array.from({ length: 4_500 }, (_, i) =>
      JSON.stringify({
        id: i + 1,
        name: `card ${i + 1}`,
        kind: 'creature',
        updated: '2026-01-01T00:00:00.000Z',
        rarity: 'common',
      }),
    ).join(',')
    const { respond, cancelled } = openDownload(`[${items}`)
    serve = respond
    const result = await testConnector(build(), ctx())

    const [card] = result.streams
    expect(card).toMatchObject({ stream: 'card', pages: 3, records: 3_000, error: null })
    expect(card!.unmappedFields).toEqual(['rarity'])
    expect(card!.sample.map((record) => record.id)).toEqual([1, 2, 3])
    await cancelled
  })

  test('a sync stop aborts a JSON array download immediately', async () => {
    const { respond, cancelled } = openDownload(`[${jsonItems(1, 4_500)}`)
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
})
