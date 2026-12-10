import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { testConnector } from '../testing.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

interface Heard {
  host: string
  path: string
  headers: Headers
}

const jsonLines = (records: unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join('')

let servers: ReturnType<typeof Bun.serve>[] = []
let api: string
let elsewhere: string
let heard: Heard[] = []
let serve: (url: URL, request: Request) => Response | Promise<Response>

beforeAll(() => {
  const fetch = (request: Request) => {
    const url = new URL(request.url)
    heard.push({ host: url.hostname, path: `${url.pathname}${url.search}`, headers: request.headers })
    return serve(url, request)
  }
  const first = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
  servers = [first, Bun.serve({ hostname: '::1', port: first.port, fetch })]
  api = `http://127.0.0.1:${first.port}`
  elsewhere = `http://localhost:${first.port}`
})

afterAll(async () => {
  await Promise.all(servers.map((server) => server.stop(true)))
})

beforeEach(() => {
  heard = []
})
afterEach(() => setSystemTime())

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
  path: '/exports/cards',
  file: { format: 'jsonl', urls: '{{ response.files }}' },
  primaryKey: ['id'],
  schema: {
    type: 'object',
    properties: {
      id: { type: 'integer' },
      name: { type: 'string' },
    },
  },
  ...extra,
})

function build(extra: Partial<StreamInput> = {}, spec: Partial<ConnectorSpecInput> = {}): Connector {
  const parsed = parseConnectorSpec({
    id: 'cards',
    name: 'Cards',
    hosts: ['127.0.0.1'],
    baseUrl: api,
    streams: [cardStream(extra)],
    ...spec,
  } as ConnectorSpecInput)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function read(connector: Connector, context: ConnectorContext = ctx(), state?: unknown) {
  const [stream] = await connector.discover(context, { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(context, { stream: stream!, state })) {
      messages.push(message)
    }
  } catch (caught) {
    error = caught
  }
  const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
  const checkpoints = messages.flatMap((m) => (m.type === 'checkpoint' ? [m.state] : []))
  return { records, checkpoints, messages, error }
}

function streamedDownload(content: string) {
  const bytes = new TextEncoder().encode(content)
  let markCancelled!: () => void
  const cancelled = new Promise<void>((resolve) => {
    markCancelled = resolve
  })
  const respond = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes)
        },
        cancel() {
          markCancelled()
        },
      }),
    )
  return { respond, cancelled }
}

describe('file.urls spec validation', () => {
  const problemsOf = (file: Record<string, unknown>, extra: Partial<ConnectorSpecInput> = {}) => {
    const parsed = parseConnectorSpec({
      id: 'cards',
      name: 'Cards',
      hosts: ['127.0.0.1'],
      baseUrl: api,
      config: [{ key: 'key', label: 'Key', type: 'secret' }],
      streams: [cardStream({ file: file as StreamInput['file'] })],
      ...extra,
    } as ConnectorSpecInput)
    return 'problems' in parsed ? parsed.problems : []
  }

  test('accepts a lone expression reading response and headers on jsonl and csv', () => {
    expect(problemsOf({ format: 'jsonl', urls: '{{ response.files }}' })).toEqual([])
    expect(problemsOf({ format: 'csv', urls: '{{ $split(headers.x_files, ",") }}' })).toEqual([])
  })

  test('refuses setting both url and urls on file', () => {
    const problems = problemsOf({
      format: 'jsonl',
      url: '{{ response.download_uri }}',
      urls: '{{ response.files }}',
    })
    expect(problems).toEqual([
      {
        path: ['streams', 0, 'file', 'urls'],
        message: 'streams.card: file takes url or urls, not both; remove one',
      },
    ])
  })

  test('refuses secrets and unknown scopes in file.urls', () => {
    expect(problemsOf({ format: 'jsonl', urls: '{{ [response.uri & "?k=" & secrets.key] }}' })).toEqual([
      {
        path: ['streams', 0, 'file', 'urls'],
        message:
          '"{{ [response.uri & "?k=" & secrets.key] }}" reads secrets, which a file\'s urls can\'t: the file ' +
          'may be on another host, which is never sent one. Send a credential with auth instead',
      },
    ])
    expect(problemsOf({ format: 'jsonl', urls: '{{ $ }}' }).map((p) => p.path)).toEqual([
      ['streams', 0, 'file', 'urls'],
    ])
    expect(problemsOf({ format: 'jsonl', urls: '{{ lastRecord.files }}' }).map((p) => p.path)).toEqual([
      ['streams', 0, 'file', 'urls'],
    ])
  })

  test('requires file.urls to be a single {{ }} expression with no surrounding text', () => {
    for (const invalid of [
      'https://127.0.0.1/files/part1.jsonl',
      'https://127.0.0.1/{{ response.path }}',
      '{{ response.a }}{{ response.b }}',
    ]) {
      const problems = problemsOf({ format: 'jsonl', urls: invalid })
      expect(problems).toEqual([
        {
          path: ['streams', 0, 'file', 'urls'],
          message: `streams.card: file.urls "${invalid}" must be one {{ }} expression, with no text around it`,
        },
      ])
    }
  })
})

describe('file.urls multi-file downloads', () => {
  test('streams multiple plain and gzipped JSONL files in order into one stream', async () => {
    serve = (url) => {
      if (url.pathname === '/exports/cards') {
        return Response.json({
          files: [`${api}/files/part-1.jsonl`, `${api}/files/part-2.jsonl.gz`, `${api}/files/part-3.jsonl`],
        })
      }
      if (url.pathname === '/files/part-1.jsonl') {
        return new Response(
          jsonLines([
            { id: 1, name: 'Bolt' },
            { id: 2, name: 'Bear' },
          ]),
        )
      }
      if (url.pathname === '/files/part-2.jsonl.gz') {
        return new Response(Bun.gzipSync(jsonLines([{ id: 3, name: 'Island' }])))
      }
      return new Response(jsonLines([{ id: 4, name: 'Lotus' }]))
    }

    const { records, error } = await read(build())

    expect(error).toBeUndefined()
    expect(records).toEqual([
      { id: 1, name: 'Bolt' },
      { id: 2, name: 'Bear' },
      { id: 3, name: 'Island' },
      { id: 4, name: 'Lotus' },
    ])
    expect(heard.map((r) => r.path)).toEqual([
      '/exports/cards',
      '/files/part-1.jsonl',
      '/files/part-2.jsonl.gz',
      '/files/part-3.jsonl',
    ])
  })

  test('streams multiple CSV files in order with per-file headers, BOM, delimiter and nullValues', async () => {
    serve = (url) => {
      if (url.pathname === '/exports/cards') {
        return Response.json({
          parts: [{ download: `${api}/files/part-1.tsv` }, { download: `${api}/files/part-2.tsv.gz` }],
        })
      }
      if (url.pathname === '/files/part-1.tsv') {
        return new Response('\uFEFFid\tname\n1\tBolt\n2\t--\n')
      }
      return new Response(Bun.gzipSync('id\tname\n3\tIsland\n4\tLotus\n'))
    }

    const connector = build({
      file: {
        format: 'csv',
        urls: '{{ [response.parts.download] }}',
        delimiter: '\t',
        nullValues: ['--'],
      },
    })
    const { records, error } = await read(connector)

    expect(error).toBeUndefined()
    expect(records).toEqual([
      { id: 1, name: 'Bolt' },
      { id: 2, name: null },
      { id: 3, name: 'Island' },
      { id: 4, name: 'Lotus' },
    ])
  })

  test('applies filter, computed fields, lookups and incremental cursor across all files', async () => {
    serve = (url) => {
      if (url.pathname === '/exports/cards') {
        return Response.json({
          files: [`${api}/files/part-1.jsonl`, `${api}/files/part-2.jsonl`],
        })
      }
      if (url.pathname === '/files/part-1.jsonl') {
        return new Response(
          jsonLines([
            { id: 1, name: 'Bolt', active: true, updated_at: '2026-01-01T00:00:00.000Z' },
            { id: 2, name: 'Skip', active: false, updated_at: '2026-01-02T00:00:00.000Z' },
          ]),
        )
      }
      if (url.pathname === '/files/part-2.jsonl') {
        return new Response(
          jsonLines([{ id: 3, name: 'Lotus', active: true, updated_at: '2026-01-05T00:00:00.000Z' }]),
        )
      }
      if (url.pathname === '/tags') {
        const ids = (url.searchParams.get('ids') ?? '').split(',')
        return Response.json(ids.map((id) => ({ card_id: Number(id), tag: `tag-${id}` })))
      }
      return new Response('not found', { status: 404 })
    }

    const connector = build({
      filter: '{{ record.active }}',
      computed: { upper_name: '{{ $uppercase(record.name) }}' },
      lookups: [
        {
          field: 'tag',
          path: '/tags',
          ids: 'id',
          param: 'ids',
          in: 'query',
          match: 'card_id',
          value: 'tag',
        },
      ],
      incremental: { cursorField: 'updated_at' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          upper_name: { type: 'string' },
          updated_at: { type: 'string', format: 'date-time' },
          tag: { type: 'array', items: { type: 'string' } },
        },
      },
    })

    const { records, checkpoints, error } = await read(connector)

    expect(error).toBeUndefined()
    expect(records).toEqual([
      {
        id: 1,
        name: 'Bolt',
        upper_name: 'BOLT',
        updated_at: '2026-01-01T00:00:00.000000Z',
        tag: ['tag-1'],
      },
      {
        id: 3,
        name: 'Lotus',
        upper_name: 'LOTUS',
        updated_at: '2026-01-05T00:00:00.000000Z',
        tag: ['tag-3'],
      },
    ])
    expect(checkpoints.at(-1)).toEqual({
      partitions: { '{}': { cursor: '2026-01-05T00:00:00.000000Z' } },
    })
  })

  test('succeeds with zero records when urls evaluates to an empty array', async () => {
    serve = () => Response.json({ files: [] })

    const { records, error } = await read(build())

    expect(error).toBeUndefined()
    expect(records).toEqual([])
    expect(heard.map((r) => r.path)).toEqual(['/exports/cards'])
  })

  test('fails clearly without downloading anything when urls is not an array or has an invalid entry', async () => {
    const cases: { body: unknown; expected: string }[] = [
      {
        body: {},
        expected:
          'streams.card: its file.urls "{{ response.files }}" did not evaluate to a list of addresses (got nothing); ' +
          'wrap a path in [ ] if it can yield one item; check where the response lists its files',
      },
      {
        body: { files: null },
        expected:
          'streams.card: its file.urls "{{ response.files }}" did not evaluate to a list of addresses (got null); ' +
          'wrap a path in [ ] if it can yield one item; check where the response lists its files',
      },
      {
        body: { files: `${api}/files/part-1.jsonl?sig=secret-tok` },
        expected:
          'streams.card: its file.urls "{{ response.files }}" did not evaluate to a list of addresses (got a string); ' +
          'wrap a path in [ ] if it can yield one item; check where the response lists its files',
      },
      {
        body: { files: { a: 1 } },
        expected:
          'streams.card: its file.urls "{{ response.files }}" did not evaluate to a list of addresses (got an object); ' +
          'wrap a path in [ ] if it can yield one item; check where the response lists its files',
      },
      {
        body: { files: [`${api}/files/part-1.jsonl`, 'ftp://127.0.0.1/part-2.jsonl?sig=secret-tok'] },
        expected:
          'streams.card: its file.urls "{{ response.files }}" entry 2 isn\'t an http or https address; ' +
          'check where the response lists its files',
      },
      {
        body: { files: [`${api}/files/part-1.jsonl`, 'relative/part-2.jsonl'] },
        expected:
          'streams.card: its file.urls "{{ response.files }}" entry 2 isn\'t an http or https address; ' +
          'check where the response lists its files',
      },
      {
        body: { files: [123] },
        expected:
          'streams.card: its file.urls "{{ response.files }}" entry 1 isn\'t an http or https address; ' +
          'check where the response lists its files',
      },
    ]

    for (const { body, expected } of cases) {
      heard = []
      serve = () => Response.json(body)
      const { error } = await read(build())
      expect((error as Error).message).toBe(expected)
      expect((error as Error).message).not.toContain('secret-tok')
      expect(heard.map((r) => r.path)).toEqual(['/exports/cards'])
    }
  })

  test('sends auth and spec headers only to URLs matching the base origin across a mixed list', async () => {
    serve = (url) => {
      if (url.pathname === '/exports/cards') {
        return Response.json({
          files: [`${api}/files/same.jsonl?sig=a`, `${elsewhere}/files/other.jsonl?sig=b`],
        })
      }
      return new Response(jsonLines([{ id: url.pathname.includes('same') ? 1 : 2, name: url.hostname }]))
    }

    const connector = build(
      { headers: { 'x-stream': 's1' } },
      {
        hosts: ['127.0.0.1', 'localhost'],
        config: [{ key: 'token', label: 'Token', type: 'secret' }],
        auth: {
          type: 'query',
          name: 'api_key',
          value: '{{ secrets.token }}',
          extra: { headers: { 'x-app': '{{ secrets.token }}' }, params: { app: 'cards' } },
        },
        headers: { 'x-connector': 'c1' },
      },
    )

    const { records, error } = await read(connector, { ...ctx(), secrets: { token: 'tok-1' } })

    expect(error).toBeUndefined()
    expect(records.map((r) => r.id)).toEqual([1, 2])
    expect(
      heard.map((request) => ({
        host: request.host,
        path: request.path,
        app: request.headers.get('x-app'),
        connector: request.headers.get('x-connector'),
        stream: request.headers.get('x-stream'),
      })),
    ).toEqual([
      {
        host: '127.0.0.1',
        path: '/exports/cards?app=cards&api_key=tok-1',
        app: 'tok-1',
        connector: 'c1',
        stream: 's1',
      },
      {
        host: '127.0.0.1',
        path: '/files/same.jsonl?sig=a&app=cards&api_key=tok-1',
        app: 'tok-1',
        connector: 'c1',
        stream: 's1',
      },
      {
        host: 'localhost',
        path: '/files/other.jsonl?sig=b',
        app: null,
        connector: null,
        stream: null,
      },
    ])
  })

  test('throttles each file GET in sequence and checks the JSON endpoint on connector.check()', async () => {
    serve = (url) => {
      if (url.pathname === '/exports/cards') {
        return Response.json({ files: [`${api}/files/p1.jsonl`, `${api}/files/p2.jsonl`] })
      }
      return new Response(jsonLines([{ id: 1, name: 'Bolt' }]))
    }

    setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const connector = build({ rateLimit: { requestsPerSecond: 10 } })
    await connector.check!(ctx())
    expect(heard.map((r) => r.path)).toEqual(['/exports/cards'])

    heard = []
    const [stream] = await connector.discover(ctx(), { landed: [] })
    const seen: string[] = []
    const traced: ConnectorContext = {
      ...ctx(),
      trace: (event) => {
        if (event.type === 'wait') seen.push(`wait ${event.reason}`)
      },
      fetch: (async (input: Request | string | URL, init?: RequestInit) => {
        seen.push(`request ${new URL(String(input)).pathname}`)
        return globalThis.fetch(input, init)
      }) as typeof fetch,
    }
    for await (const _ of connector.read(traced, { stream: stream!, state: undefined })) continue

    expect(seen).toEqual([
      'request /exports/cards',
      'wait rate limit',
      'request /files/p1.jsonl',
      'wait rate limit',
      'request /files/p2.jsonl',
    ])
  })

  test('skipping a later file after pages were already read fails instead of keeping partial files', async () => {
    serve = (url) => {
      if (url.pathname === '/exports/cards') {
        return Response.json({ files: [`${api}/files/p1.jsonl`, `${api}/files/p2.jsonl`] })
      }
      if (url.pathname === '/files/p1.jsonl') return new Response(jsonLines([{ id: 1, name: 'Bolt' }]))
      return new Response('gone', { status: 410 })
    }

    const connector = build({
      responseRules: [{ status: [410], action: 'skip', message: 'part expired' }],
    })
    const { error } = await read(connector)

    expect((error as Error).message).toContain('part expired, after 1 page(s) were read')
  })

  test('stopping a sync mid-download cancels the current file and fetches none of the remaining URLs', async () => {
    const manyLines = Array.from({ length: 2_500 }, (_, i) =>
      JSON.stringify({ id: i + 1, name: `c${i + 1}` }),
    )
      .join('\n')
      .concat('\n')
    const firstFile = streamedDownload(manyLines)
    serve = (url) => {
      if (url.pathname === '/exports/cards') {
        return Response.json({
          files: [`${api}/files/p1.jsonl`, `${api}/files/p2.jsonl`, `${api}/files/p3.jsonl`],
        })
      }
      if (url.pathname === '/files/p1.jsonl') return firstFile.respond()
      return new Response(jsonLines([{ id: 9999, name: 'ShouldNotFetch' }]))
    }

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
    await firstFile.cancelled
    expect(pages).toBe(1)
    expect(heard.map((r) => r.path)).toEqual(['/exports/cards', '/files/p1.jsonl'])
  })

  test('hitting testConnector page budget cancels the current download and fetches none of the remaining URLs', async () => {
    const firstRows = Array.from({ length: 1_500 }, (_, i) => `${i + 1},card-${i + 1}`).join('\n')
    const secondRows = Array.from({ length: 2_500 }, (_, i) => `${i + 2_000},card-${i + 2_000}`).join('\n')
    const secondFile = streamedDownload(`id,name\n${secondRows}\n`)
    serve = (url) => {
      if (url.pathname === '/exports/cards') {
        return Response.json({
          files: [`${api}/files/p1.csv`, `${api}/files/p2.csv`, `${api}/files/p3.csv`],
        })
      }
      if (url.pathname === '/files/p1.csv') {
        return new Response(`id,name\n${firstRows}\n`)
      }
      if (url.pathname === '/files/p2.csv') return secondFile.respond()
      return new Response('id,name\n9999,never\n')
    }

    const connector = build({ file: { format: 'csv', urls: '{{ response.files }}' } })
    const result = await testConnector(connector, ctx(), { maxPages: 3 })

    const [card] = result.streams
    expect(card).toMatchObject({ stream: 'card', pages: 3, records: 2_500, error: null })
    await secondFile.cancelled
    expect(heard.map((r) => r.path)).toEqual(['/exports/cards', '/files/p1.csv', '/files/p2.csv'])
  })
})
