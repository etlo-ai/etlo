import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { csvRecordBatches } from './csv-reader.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { testConnector } from '../testing.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

const CARDS_CSV = [
  'id,name,kind,updated',
  '1,Bolt,spell,2026-01-01T00:00:00.000Z',
  '2,Bear,creature,2026-01-02T00:00:00.000Z',
  '3,Island,land,2026-01-03T00:00:00.000Z',
  '4,Wolf,creature,2026-01-04T00:00:00.000Z',
].join('\n')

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
  path: '/cards.csv',
  file: { format: 'csv' },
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

function problemsOf(file: unknown) {
  const parsed = parseConnectorSpec({
    id: 'cards',
    name: 'Cards',
    hosts: ['127.0.0.1'],
    baseUrl: 'http://127.0.0.1:1',
    streams: [cardStream({ file: file as StreamInput['file'] })],
  })
  return 'problems' in parsed ? parsed.problems : []
}

const csvRows = (from: number, count: number) =>
  Array.from(
    { length: count },
    (_, i) => `${from + i},card ${from + i},creature,2026-01-01T00:00:00.000Z`,
  ).join('\n')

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

describe('csv file spec validation', () => {
  test('accepts csv file streams with defaults and explicit CSV options', () => {
    expect(problemsOf({ format: 'csv' })).toEqual([])
    expect(
      problemsOf({
        format: 'csv',
        url: '{{ response.download_uri }}',
        delimiter: '\t',
        headers: ['id', 'name'],
        skipRows: 2,
        skipHeader: true,
        nullValues: ['', '--'],
      }),
    ).toEqual([])
  })

  test.each([
    ['delimiter', { format: 'jsonl', delimiter: '\t' }],
    ['headers', { format: 'jsonl', headers: ['id', 'name'] }],
    ['skipRows', { format: 'jsonl', skipRows: 1 }],
    ['skipHeader', { format: 'jsonl', skipHeader: true }],
    ['nullValues', { format: 'jsonl', nullValues: ['--'] }],
  ])('rejects CSV-only option %s on a jsonl stream', (option, file) => {
    const problems = problemsOf(file)
    expect(problems.length).toBeGreaterThan(0)
    expect(problems.some((p) => p.path[2] === 'file' && p.message.includes(option))).toBe(true)
  })

  test('rejects negative skipRows and non-integer skipRows', () => {
    const negative = problemsOf({ format: 'csv', skipRows: -1 })
    expect(negative.map((p) => p.path)).toEqual([['streams', 0, 'file', 'skipRows']])

    const fraction = problemsOf({ format: 'csv', skipRows: 1.5 })
    expect(fraction.map((p) => p.path)).toEqual([['streams', 0, 'file', 'skipRows']])
  })

  test('rejects skipHeader: true without explicit headers', () => {
    const omitted = problemsOf({ format: 'csv', skipHeader: true })
    expect(omitted.map((p) => p.path)).toEqual([['streams', 0, 'file', 'skipHeader']])
    expect(omitted[0]!.message).toContain('file.headers')

    const explicitTrue = problemsOf({ format: 'csv', headers: true, skipHeader: true })
    expect(explicitTrue.map((p) => p.path)).toEqual([['streams', 0, 'file', 'skipHeader']])
  })

  test('rejects invalid delimiters', () => {
    for (const delimiter of ['', ',,', '\n', '\r', '"']) {
      const problems = problemsOf({ format: 'csv', delimiter })
      expect(problems.map((p) => p.path)).toEqual([['streams', 0, 'file', 'delimiter']])
    }
  })
})

describe('streaming csv and tsv reads', () => {
  test('a CSV response streams through filter, computed columns, lookups, fields mapping and incremental cursor', async () => {
    const rows = [
      { id: 1, label: 'Bolt', kind: 'spell', updated: '2026-01-01T00:00:00.000Z' },
      { id: 2, label: 'Bear', kind: 'creature', updated: '2026-01-02T00:00:00.000Z' },
      { id: 3, label: 'Island', kind: 'land', updated: '2026-01-03T00:00:00.000Z' },
      { id: 4, label: 'Wolf', kind: 'creature', updated: '2026-01-04T00:00:00.000Z' },
    ]
    serve = (url) => {
      const since = url.searchParams.get('since')
      const kept = since ? rows.filter((row) => row.updated >= since) : rows
      const csv = [
        'id,Card Name,kind,updated',
        ...kept.map((r) => `${r.id},${r.label},${r.kind},${r.updated}`),
      ].join('\n')
      return new Response(`${csv}\n`, { headers: { 'content-type': 'text/csv' } })
    }
    const connector = build({
      filter: "{{ record.kind != 'land' }}",
      fields: { name: 'Card Name' },
      computed: { title: "{{ $uppercase($lookup(record, 'Card Name')) }}" },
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
    expect(first.records.map(({ id, name, title, sets }) => ({ id, name, title, sets }))).toEqual([
      { id: 1, name: 'Bolt', title: 'BOLT', sets: ['set-1'] },
      { id: 2, name: 'Bear', title: 'BEAR', sets: ['set-2'] },
      { id: 4, name: 'Wolf', title: 'WOLF', sets: ['set-4'] },
    ])

    const again = await read(connector, first.checkpoints.at(-1))
    expect(requests.at(-1)).toBe('/cards.csv?since=2026-01-04T00%3A00%3A00.000Z')
    expect(again.records.map((record) => record.id)).toEqual([4])
  })

  test('streams plain and gzipped CSV via both response body and file.url', async () => {
    serve = () =>
      new Response(Bun.gzipSync(`${CARDS_CSV}\n`), { headers: { 'content-type': 'application/gzip' } })
    const gzipped = await read(build())
    expect(gzipped.error).toBeUndefined()
    expect(gzipped.records.map((r) => r.name)).toEqual(['Bolt', 'Bear', 'Island', 'Wolf'])

    serve = (url) => {
      if (url.pathname === '/bulk/cards') return Response.json({ download_uri: `${base}/files/cards.csv.gz` })
      return new Response(Bun.gzipSync(`${CARDS_CSV}\n`))
    }
    const viaUrl = await read(
      build({ path: '/bulk/cards', file: { format: 'csv', url: '{{ response.download_uri }}' } }),
    )
    expect(viaUrl.error).toBeUndefined()
    expect(viaUrl.records).toEqual(gzipped.records)
  })

  test('2,500 CSV rows arrive as three pages, the first yielded before the server finishes sending', async () => {
    let firstPageSeen = (_: string) => {}
    const rest = new Promise<string>((resolve) => (firstPageSeen = resolve))
    const encoder = new TextEncoder()
    serve = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode(`id,name,kind,updated\n${csvRows(1, 1_200)}\n`))
            controller.enqueue(encoder.encode(`${await rest}\n`))
            controller.close()
          },
        }),
      )
    const connector = build()
    const [stream] = await connector.discover(ctx(), { landed: [] })

    const pages: number[] = []
    for await (const message of connector.read(ctx(), { stream: stream!, state: undefined })) {
      if (message.type !== 'records') continue
      pages.push(message.records.length)
      if (pages.length === 1) firstPageSeen(csvRows(1_201, 1_300))
    }
    expect(pages).toEqual([1_000, 1_000, 500])
  })

  test('parses custom delimiters, quoted newlines/delimiters/escaped quotes, and split UTF-8 BOMs', async () => {
    const tsv = ['id\tname\tnote', '1\t"Alpha\t""One"""\t"line 1\r\nline 2"', '2\tBeta\tplain', ''].join(
      '\r\n',
    )
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(tsv)])
    serve = () => new Response(chunkedBytes(withBom, 2))
    const connector = build({
      file: { format: 'csv', delimiter: '\t' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          note: { type: 'string' },
        },
      },
    })

    const { records, error } = await read(connector)
    expect(error).toBeUndefined()
    expect(records).toEqual([
      { id: 1, name: 'Alpha\t"One"', note: 'line 1\r\nline 2' },
      { id: 2, name: 'Beta', note: 'plain' },
    ])
  })

  test('supports skipRows, explicit headers (headerless and skipHeader: true), and nullValues', async () => {
    const withBanner = [
      'Monthly Report: "Q4"',
      'Generated: 2026-12-01',
      'Identifiant;Nom;Montant',
      '1;Bolt;10.5',
      '2;--;',
      '3;Wolf;N/A',
    ].join('\r\n')
    serve = () => new Response(chunkedBytes(new TextEncoder().encode(`${withBanner}\r\n`), 7))
    const replaced = build({
      file: {
        format: 'csv',
        delimiter: ';',
        skipRows: 2,
        headers: ['id', 'name', 'amount'],
        skipHeader: true,
        nullValues: ['', '--', 'N/A'],
      },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: ['null', 'string'] },
          amount: { type: ['null', 'number'] },
        },
      },
    })
    const replacedResult = await read(replaced)
    expect(replacedResult.error).toBeUndefined()
    expect(replacedResult.records).toEqual([
      { id: 1, name: 'Bolt', amount: 10.5 },
      { id: 2, name: null, amount: null },
      { id: 3, name: 'Wolf', amount: null },
    ])

    serve = () => new Response('1|Bolt|10.5\n2|--|\n')
    const headerless = build({
      file: {
        format: 'csv',
        delimiter: '|',
        headers: ['id', 'name', 'amount'],
        nullValues: ['', '--'],
      },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: ['null', 'string'] },
          amount: { type: ['null', 'number'] },
        },
      },
    })
    const headerlessResult = await read(headerless)
    expect(headerlessResult.error).toBeUndefined()
    expect(headerlessResult.records).toEqual([
      { id: 1, name: 'Bolt', amount: 10.5 },
      { id: 2, name: null, amount: null },
    ])
  })

  test('empty and header-only CSV files yield zero records without failing', async () => {
    for (const body of ['', '\n', 'id,name,kind,updated\n']) {
      serve = () => new Response(body)
      const { records, error } = await read(build())
      expect(error).toBeUndefined()
      expect(records).toEqual([])
    }
  })

  test('a one-column CSV skips blank lines while keeping quoted empty strings', async () => {
    serve = () => new Response('name\nAlice\n\n""\nBob\n')
    const connector = build({
      primaryKey: [],
      file: { format: 'csv', nullValues: [''] },
      schema: { type: 'object', properties: { name: { type: ['null', 'string'] } } },
    })
    const { records, error } = await read(connector)
    expect(error).toBeUndefined()
    expect(records).toEqual([{ name: 'Alice' }, { name: null }, { name: 'Bob' }])
  })

  test('parses CRLF CSV when \\r and \\n are split across prefix and post-prefix chunks', async () => {
    const parseChunks = async (chunks: string[]) => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
          controller.close()
        },
      })
      const rows: Record<string, unknown>[] = []
      const file = {
        format: 'csv' as const,
        delimiter: ',',
        headers: true as const,
        skipRows: 0,
        skipHeader: false,
        nullValues: [],
      }
      for await (const batch of csvRecordBatches(stream, file, { count: 0 }, new AbortController().signal)) {
        rows.push(...batch)
      }
      return rows
    }

    expect(await parseChunks(['a,b\r\n1,2\r', '\n3,4\r\n'])).toEqual([
      { a: '1', b: '2' },
      { a: '3', b: '4' },
    ])
    expect(await parseChunks(['a,b\r\n"x\r', '\ny",2\r\n'])).toEqual([{ a: 'x\r\ny', b: '2' }])
    expect(await parseChunks(['a,b\r\n1,2\r\n', '3,4\r', '\n5,6\r\n'])).toEqual([
      { a: '1', b: '2' },
      { a: '3', b: '4' },
      { a: '5', b: '6' },
    ])
    expect(await parseChunks(['a,b\r', '1,2\r', '3,4\r'])).toEqual([
      { a: '1', b: '2' },
      { a: '3', b: '4' },
    ])
  })
})

function csvDownload(body: string) {
  let heard = () => {}
  const cancelled = new Promise<void>((resolve) => (heard = resolve))
  const respond = (_url: URL, request: Request) => {
    request.signal.addEventListener('abort', heard)
    const sent = new TextEncoder().encode(body)
    return new Response(new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(sent) }))
  }
  return { respond, cancelled }
}

async function cutOffCsv(body: string) {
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

describe('csv error handling and cancellation', () => {
  test('malformed CSV and ragged rows fail naming the row number', async () => {
    serve = () =>
      new Response('id,name,kind,updated\n1,Bolt,spell,2026-01-01T00:00:00.000Z\n2,"unterminated\n')
    const unterminated = await read(build())
    expect((unterminated.error as Error).message).toStartWith(
      'streams.card: row 3 of the file is malformed CSV: ',
    )

    serve = () =>
      new Response(
        'id,name,kind,updated\n1,Bolt,spell,2026-01-01T00:00:00.000Z\n2,"bad"quote,creature,2026-01-02T00:00:00.000Z\n',
      )
    const badQuote = await read(build())
    expect((badQuote.error as Error).message).toStartWith(
      'streams.card: row 3 of the file is malformed CSV: ',
    )

    serve = () =>
      new Response(
        'Banner 1\nBanner 2\nid,name,kind,updated\n1,Bolt,spell,2026-01-01T00:00:00.000Z\n2,Bear\n',
      )
    const ragged = await read(build({ file: { format: 'csv', skipRows: 2 } }))
    expect((ragged.error as Error).message).toBe('streams.card: row 5 of the file has 2 fields, expected 4')
  })

  test('a CSV row exceeding 16 MB fails naming the row number before it is held whole', async () => {
    const long = `2,"${'x'.repeat(16 * 1024 * 1024)}",creature,2026-01-02T00:00:00.000Z\n`
    serve = () => new Response(`id,name,kind,updated\n1,Bolt,spell,2026-01-01T00:00:00.000Z\n${long}`)
    const { error } = await read(build())
    expect((error as Error).message).toBe(
      'streams.card: row 3 of the file is longer than 16 MB, the most a row may hold',
    )
  })

  test('a cut-off CSV download, plain or gzipped, fails naming how many rows were read', async () => {
    const plain = await cutOffCsv(`id,name,kind,updated\n${csvRows(1, 30)}\n`)
    const gzipped = Bun.gzipSync(`id,name,kind,updated\n${csvRows(1, 3_000)}\n`)
    serve = () => new Response(gzipped.slice(0, gzipped.length / 2))
    const shortGzip = await read(build())

    expect((plain.error as Error).message).toStartWith('streams.card: the file broke off after 30 rows (')
    expect((plain.error as Error).message).toEndWith('); the next sync reads it again from the start.')
    expect((shortGzip.error as Error).message).toMatch(
      /^streams\.card: the file broke off after [\d,]+ rows \(/,
    )
    expect(plain.records).toEqual([])
  })

  test('the connector test reads its page budget of a CSV file and cancels the remaining download', async () => {
    const rows = Array.from(
      { length: 4_500 },
      (_, i) => `${i + 1},card ${i + 1},creature,2026-01-01T00:00:00.000Z,common,`,
    ).join('\n')
    const { respond, cancelled } = csvDownload(`id,name,kind,updated,rarity,flavor\n${rows}\n`)
    serve = respond
    const result = await testConnector(build(), ctx())

    const [card] = result.streams
    expect(card).toMatchObject({ stream: 'card', pages: 3, records: 3_000, error: null })
    expect(card!.unmappedFields).toEqual(['rarity', 'flavor'])
    expect(card!.sample.map((record) => record.id)).toEqual([1, 2, 3])
    await cancelled
  })

  test('a sync stop aborts a CSV download immediately even when received bytes hold more pages', async () => {
    const { respond, cancelled } = csvDownload(`id,name,kind,updated\n${csvRows(1, 4_500)}\n`)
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
