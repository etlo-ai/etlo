import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  HttpError,
  noDial,
  type Connector,
  type ConnectorContext,
  type ReadMessage,
  type TraceEvent,
} from '../connector.ts'
import { recordingFetch } from '../session.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

interface Received {
  method: string
  host: string
  path: string
  headers: Headers
  body: string
}

function buildZip(entries: { name: string; data: Uint8Array | string; method?: 'stored' | 'deflate' }[]) {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  const encoder = new TextEncoder()
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const method = entry.method === 'stored' ? 0 : 8
    const compressed = method === 0 ? raw : new Uint8Array(deflateRawSync(raw))
    const crc = crc32(raw)
    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, method, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, compressed.length, true)
    lv.setUint32(22, raw.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)
    localParts.push(lfh, compressed)

    const cdh = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, method, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, compressed.length, true)
    cv.setUint32(24, raw.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    cdh.set(nameBytes, 46)
    centralParts.push(cdh)
    offset += lfh.length + compressed.length
  }
  const cdSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  const parts = [...localParts, ...centralParts, eocd]
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let pos = 0
  for (const part of parts) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

async function expectNoLeakedTempFiles(run: () => Promise<void>) {
  const list = async () =>
    (await readdir(tmpdir())).filter((name) => name.startsWith('etlo-zip-') && name.endsWith('.zip'))
  const before = new Set(await list())
  await run()
  expect((await list()).filter((name) => !before.has(name))).toEqual([])
}

let servers: ReturnType<typeof Bun.serve>[] = []
let base: string
let elsewhere: string
let received: Received[] = []
let serve: (url: URL, request: Request) => Response | Promise<Response>
let readsOfThisTest = new AbortController()

beforeAll(() => {
  const fetch = async (request: Request) => {
    const url = new URL(request.url)
    const body = await request.clone().text()
    received.push({
      method: request.method,
      host: url.hostname,
      path: `${url.pathname}${url.search}`,
      headers: request.headers,
      body,
    })
    return serve(url, request)
  }
  const first = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
  servers = [first, Bun.serve({ hostname: '::1', port: first.port, fetch })]
  base = `http://127.0.0.1:${first.port}`
  elsewhere = `http://localhost:${first.port}`
})

afterAll(async () => {
  await Promise.all(servers.map((server) => server.stop(true)))
})

beforeEach(() => {
  readsOfThisTest = new AbortController()
  received = []
  serve = () => new Response('')
})

afterEach(() => {
  readsOfThisTest.abort()
  setSystemTime()
})

const ctx = (extra: Partial<ConnectorContext> = {}): ConnectorContext => ({
  config: {},
  secrets: {},
  fetch: globalThis.fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: readsOfThisTest.signal,
  ...extra,
})

const itemStream = (extra: Partial<StreamInput> = {}): StreamInput =>
  ({
    name: 'item',
    script: 'item.js',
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
  }) as StreamInput

function build(
  script: string,
  stream: Partial<StreamInput> = {},
  connector: Partial<ConnectorSpecInput> = {},
): Connector {
  const scripts = { 'item.js': script }
  const parsed = parseConnectorSpec(
    {
      id: 'items',
      name: 'Items',
      hosts: ['127.0.0.1', 'localhost'],
      baseUrl: base,
      streams: [itemStream(stream)],
      ...connector,
    },
    scripts,
  )
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec, scripts)
}

async function read(connector: Connector, options: { state?: unknown; context?: ConnectorContext } = {}) {
  const context = options.context ?? ctx()
  const [stream] = await connector.discover(context, { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(context, { stream: stream!, state: options.state })) {
      messages.push(message)
    }
  } catch (caught) {
    error = caught
  }
  const pages = messages.filter((m) => m.type === 'records').map((m) => m.records)
  const checkpoints = messages.flatMap((m) => (m.type === 'checkpoint' ? [m.state] : []))
  return { messages, pages, records: pages.flat(), checkpoints, error }
}

describe('stream script file() pass-through and for-await composition', () => {
  test('yield* file() streams CSV pages through filter, computed, fields, lookups and cursor', async () => {
    const csvRows = [
      'item_id,name,kind,updated',
      '1,Bolt,spell,2026-01-01T00:00:00Z',
      '2,Island,land,2026-01-02T00:00:00Z',
      '3,Bear,creature,2026-01-03T00:00:00Z',
    ].join('\n')
    serve = async (url, request) => {
      if (url.pathname === '/export.csv') return new Response(`${csvRows}\n`)
      if (url.pathname === '/sets/batch' && request.method === 'POST') {
        const { inputs } = (await request.json()) as { inputs: { id: string }[] }
        return Response.json({
          results: inputs.map(({ id }) => ({ from: { id }, to: [{ set: `set-${id}` }] })),
        })
      }
      return new Response('not found', { status: 404 })
    }
    const script = `
export default async function* read({ file }) {
  yield* file('/export.csv', { format: 'csv' })
}
`
    const connector = build(script, {
      fields: { id: 'item_id' },
      filter: "{{ record.kind != 'land' }}",
      computed: { label: "{{ record.name & ' (' & record.kind & ')' }}" },
      incremental: { cursorField: 'updated' },
      lookups: [
        {
          field: 'sets',
          path: '/sets/batch',
          ids: 'item_id',
          param: 'inputs',
          in: 'body',
          item: 'id',
          batchSize: 10,
          records: 'results',
          match: 'from.id',
          value: 'to[*].set',
        },
      ],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          kind: { type: 'string' },
          label: { type: 'string' },
          updated: { type: 'string', format: 'date-time' },
          sets: { type: 'array', items: { type: 'string' }, singular: 'set' },
        },
      },
    })

    const { records, checkpoints, error } = await read(connector)

    expect(error).toBeUndefined()
    expect(records).toEqual([
      {
        id: 1,
        name: 'Bolt',
        kind: 'spell',
        label: 'Bolt (spell)',
        updated: '2026-01-01T00:00:00.000000Z',
        sets: ['set-1'],
      },
      {
        id: 3,
        name: 'Bear',
        kind: 'creature',
        label: 'Bear (creature)',
        updated: '2026-01-03T00:00:00.000000Z',
        sets: ['set-3'],
      },
    ])
    expect(checkpoints.at(-1)).toEqual({
      partitions: { '{}': { cursor: '2026-01-03T00:00:00.000000Z' } },
    })
  })

  test('yield* file() splits large files into 1,000-record pages', async () => {
    const lines = Array.from({ length: 2_500 }, (_, i) => JSON.stringify({ id: i + 1, name: `n-${i + 1}` }))
    serve = () => new Response(`${lines.join('\n')}\n`)
    const script = `
export default async function* read({ file }) {
  yield* file('/big.jsonl', { format: 'jsonl' })
}
`
    const { pages, records, error } = await read(build(script))
    expect(error).toBeUndefined()
    expect(pages.map((p) => p.length)).toEqual([1_000, 1_000, 500])
    expect(records).toHaveLength(2_500)
    expect(records[0]).toMatchObject({ id: 1, name: 'n-1' })
    expect(records[2_499]).toMatchObject({ id: 2_500, name: 'n-2500' })
  })

  test('for await inspects a gzipped error doc and enriches pages across multiple downloaded files', async () => {
    serve = (url) => {
      if (url.pathname === '/jobs') {
        return Response.json({
          errorDoc: `${elsewhere}/errors.jsonl.gz?sig=secret-err`,
          parts: [
            { tag: 'eu', url: `${elsewhere}/part-1.csv?sig=secret-1` },
            { tag: 'us', url: `${elsewhere}/part-2.csv?sig=secret-2` },
          ],
        })
      }
      if (url.pathname === '/errors.jsonl.gz') {
        return new Response(Bun.gzipSync('{"code":"SKIP_ROW","row":2}\n'))
      }
      if (url.pathname === '/part-1.csv') return new Response('id,name\n1,Alpha\n2,Bad\n')
      return new Response('id,name\n3,Gamma\n')
    }
    const script = `
export default async function* read({ request, file, log }) {
  const { body } = await request('GET', '/jobs')
  const skippedIds = new Set()
  for await (const page of file(body.errorDoc, { format: 'jsonl' })) {
    for (const err of page) skippedIds.add(String(err.row))
  }
  log('checked ' + body.errorDoc + ' skipping ' + skippedIds.size)
  for (const part of body.parts) {
    for await (const page of file(part.url, { format: 'csv' })) {
      yield page
        .filter((row) => !skippedIds.has(String(row.id)))
        .map((row) => ({ ...row, kind: part.tag }))
    }
  }
}
`
    const lines: string[] = []
    const { records, error } = await read(build(script), {
      context: ctx({ log: (line) => lines.push(line) }),
    })
    expect(error).toBeUndefined()
    expect(records.map((r) => [r.id, r.name, r.kind])).toEqual([
      [1, 'Alpha', 'eu'],
      [3, 'Gamma', 'us'],
    ])
    expect(lines).toEqual([`streams.item: checked ${elsewhere}/errors.jsonl.gz skipping 1`])
  })
})

describe('stream script file() formats and containers', () => {
  test('supports CSV options (delimiter, skipRows, headers, skipHeader, nullValues)', async () => {
    const tsv = 'Report Banner\nGenerated Today\nID_COL\tNAME_COL\tKIND_COL\n1\tBolt\t--\n2\tBear\tcreature\n'
    serve = () => new Response(tsv)
    const script = `
export default async function* read({ file }) {
  yield* file('/report.tsv', {
    format: 'csv',
    delimiter: '\\t',
    skipRows: 2,
    headers: ['id', 'name', 'kind'],
    skipHeader: true,
    nullValues: ['--'],
  })
}
`
    const { records, error } = await read(build(script))
    expect(error).toBeUndefined()
    expect(records).toEqual([
      { id: 1, name: 'Bolt', kind: null, updated: null },
      { id: 2, name: 'Bear', kind: 'creature', updated: null },
    ])
  })

  test('supports streaming XML (recordPath, forceArrays) and json_array (top-level and recordsPath)', async () => {
    const xml =
      '<feed><entry><id>1</id><name>One</name><tag>a</tag></entry>' +
      '<entry><id>2</id><name>Two</name><tag>b</tag><tag>c</tag></entry></feed>'
    const jsonNested = JSON.stringify({ payload: { items: [{ id: 3, name: 'Three', tag: ['d'] }] } })
    const jsonTop = JSON.stringify([{ id: 4, name: 'Four', tag: [] }])
    serve = (url) => {
      if (url.pathname === '/items.xml') return new Response(xml)
      if (url.pathname === '/nested.json') return new Response(jsonNested)
      return new Response(jsonTop)
    }
    const script = `
export default async function* read({ file }) {
  yield* file('/items.xml', { format: 'xml', recordPath: 'feed.entry', forceArrays: ['tag'] })
  yield* file('/nested.json', { format: 'json_array', recordsPath: 'payload.items' })
  yield* file('/top.json', { format: 'json_array' })
}
`
    const connector = build(script, {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          tag: { type: 'array', items: { type: 'string' }, singular: 'tag' },
        },
      },
    })
    const { records, error } = await read(connector)
    expect(error).toBeUndefined()
    expect(records).toEqual([
      { id: 1, name: 'One', tag: ['a'] },
      { id: 2, name: 'Two', tag: ['b', 'c'] },
      { id: 3, name: 'Three', tag: ['d'] },
      { id: 4, name: 'Four', tag: [] },
    ])
  })

  test('unpacks ZIP archives containing gzipped entries with entry glob filtering', async () => {
    const zip = buildZip([
      { name: 'reports/part-1.jsonl.gz', data: Bun.gzipSync('{"id":1,"name":"One"}\n'), method: 'stored' },
      { name: 'reports/part-2.jsonl.gz', data: Bun.gzipSync('{"id":2,"name":"Two"}\n'), method: 'deflate' },
      { name: 'notes/readme.txt', data: 'ignore me' },
    ])
    serve = () => new Response(zip)
    const script = `
export default async function* read({ file }) {
  yield* file('/archive.zip', { format: 'jsonl', entry: 'reports/*.jsonl.gz' })
}
`
    await expectNoLeakedTempFiles(async () => {
      const { records, error } = await read(build(script))
      expect(error).toBeUndefined()
      expect(records.map((r) => [r.id, r.name])).toEqual([
        [1, 'One'],
        [2, 'Two'],
      ])
    })
  })
})

describe('stream script file() auth, headers, pacing and response rules', () => {
  test('sends auth and spec headers only on baseUrl origin, and script requestHeaders never override auth', async () => {
    const secret = 's3cret-file-token'
    serve = () => new Response('{"id":1,"name":"Ok"}\n')
    const script = `
export default async function* read({ file }) {
  yield* file('/own.jsonl?sig=keep', {
    format: 'jsonl',
    requestHeaders: { Authorization: 'Bearer spoofed', 'X-Script': 'yes' },
  })
  yield* file('${elsewhere}/other.jsonl?sig=keep', {
    format: 'jsonl',
    requestHeaders: { 'X-Script': 'off-origin' },
  })
  yield* file('${elsewhere}/plain.jsonl', { format: 'jsonl' })
}
`
    const connector = build(
      script,
      {},
      {
        headers: { 'X-Spec': 'connector-header' },
        config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
        auth: {
          type: 'bearer',
          token: '{{ secrets.token }}',
          extra: { headers: { 'X-Auth-Extra': '{{ secrets.token }}' }, params: { app: 'etlo' } },
        },
      },
    )
    const { records, error } = await read(connector, { context: ctx({ secrets: { token: secret } }) })
    expect(error).toBeUndefined()
    expect(records).toHaveLength(3)
    const [own, otherWithHeader, otherPlain] = received
    expect(own!.path).toBe('/own.jsonl?sig=keep&app=etlo')
    expect(own!.headers.get('authorization')).toBe(`Bearer ${secret}`)
    expect(own!.headers.get('x-auth-extra')).toBe(secret)
    expect(own!.headers.get('x-spec')).toBe('connector-header')
    expect(own!.headers.get('x-script')).toBe('yes')

    expect(otherWithHeader!.path).toBe('/other.jsonl?sig=keep')
    expect(otherWithHeader!.headers.get('authorization')).toBeNull()
    expect(otherWithHeader!.headers.get('x-auth-extra')).toBeNull()
    expect(otherWithHeader!.headers.get('x-spec')).toBeNull()
    expect(otherWithHeader!.headers.get('x-script')).toBe('off-origin')

    expect(otherPlain!.headers.get('authorization')).toBeNull()
    expect(otherPlain!.headers.get('x-spec')).toBeNull()
    expect(otherPlain!.headers.get('x-script')).toBeNull()
  })

  test('throttles file() downloads, retries pre-first-byte errors, and surfaces HttpError to try/catch', async () => {
    setSystemTime(new Date('2026-12-01T09:00:00Z'))
    let attempts = 0
    serve = (url) => {
      if (url.pathname === '/flaky.jsonl') {
        attempts++
        if (attempts === 1) return new Response('busy', { status: 503 })
        return new Response('{"id":1,"name":"Recovered"}\n')
      }
      return new Response('missing file', { status: 404 })
    }
    const script = `
export default async function* read({ file }) {
  yield* file('/flaky.jsonl', { format: 'jsonl' })
  try {
    yield* file('/gone.jsonl?sig=hide-me', { format: 'jsonl' })
  } catch (error) {
    yield [{ id: 2, name: 'caught-' + error.status }]
  }
}
`
    const traced: TraceEvent[] = []
    const context = ctx({
      fetch: recordingFetch(globalThis.fetch, (event) => traced.push(event)),
      trace: (event) => traced.push(event),
      requestLimits: { retries: 2, timeoutMs: 5_000, maxRetryAfterMs: 1_000, run: 'test', backoffMs: 1 },
    })
    const { records, error } = await read(build(script, { rateLimit: { requestsPerSecond: 20 } }), {
      context,
    })
    expect(error).toBeUndefined()
    expect(records.map((r) => [r.id, r.name])).toEqual([
      [1, 'Recovered'],
      [2, 'caught-404'],
    ])
    expect(traced.some((e) => e.type === 'wait' && e.reason === 'rate limit')).toBe(true)

    const uncaught = await read(
      build(
        `export default async function* read({ file }) { yield* file('/gone.jsonl?sig=secret', { format: 'jsonl' }) }`,
      ),
    )
    expect(uncaught.error).toBeInstanceOf(HttpError)
    expect(String(uncaught.error)).not.toContain('secret')
  })
})
