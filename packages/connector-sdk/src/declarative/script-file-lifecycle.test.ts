import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { crc32, deflateRawSync } from 'node:zlib'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { testConnector } from '../testing.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { PageLimitError } from './read-run.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

function buildZip(entries: { name: string; data: string }[]): Uint8Array {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  const encoder = new TextEncoder()
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = encoder.encode(entry.data)
    const compressed = new Uint8Array(deflateRawSync(raw))
    const crc = crc32(raw)
    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 8, true)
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
    cv.setUint16(10, 8, true)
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

let server: ReturnType<typeof Bun.serve>
let base: string
let received: string[] = []
let serve: (url: URL, request: Request) => Response | Promise<Response>
let readsOfThisTest = new AbortController()

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      received.push(`${url.pathname}${url.search}`)
      return serve(url, request)
    },
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

beforeEach(() => {
  readsOfThisTest = new AbortController()
  received = []
  serve = () => new Response('')
})

afterEach(() => {
  readsOfThisTest.abort()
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

function build(script: string, stream: Partial<StreamInput> = {}): Connector {
  const scripts = { 'item.js': script }
  const parsed = parseConnectorSpec(
    {
      id: 'items',
      name: 'Items',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'item',
          script: 'item.js',
          primaryKey: ['id'],
          schema: {
            type: 'object',
            properties: { id: { type: 'integer' }, name: { type: 'string' } },
          },
          ...stream,
        } as StreamInput,
      ],
    },
    scripts,
  )
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec, scripts)
}

async function read(connector: Connector, context = ctx()) {
  const [stream] = await connector.discover(context, { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(context, { stream: stream!, state: undefined })) {
      messages.push(message)
    }
  } catch (caught) {
    error = caught
  }
  const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
  return { records, error }
}

describe('stream script file() validation', () => {
  test('refuses invalid urlOrPath, options, format conflicts, and headers object misuse before fetching', async () => {
    const cases: [string, string][] = [
      [`yield* file('relative.csv', { format: 'csv' })`, 'neither a path starting with / nor an http(s) URL'],
      [`yield* file('/a.csv')`, 'its second argument is an options object with format'],
      [
        `yield* file('/a.csv', { format: 'parquet' })`,
        'format must be one of "jsonl", "csv", "xml", "json_array"',
      ],
      [
        `yield* file('/a.csv', { format: 'csv', skipHeader: true })`,
        'skipHeader skips a header row only when headers lists the replacement column names',
      ],
      [
        `yield* file('/a.csv', { format: 'jsonl', headers: { Authorization: 'x' } })`,
        'pass HTTP request headers in requestHeaders instead',
      ],
      [`yield* file('/a.xml', { format: 'xml' })`, 'recordPath:'],
      [`yield* file('/a.jsonl', { format: 'jsonl', url: 'https://x.test/a' })`, 'url'],
      [
        `yield* file('/a.jsonl', { format: 'jsonl', requestHeaders: { x: 123 } })`,
        'requestHeaders.x is text',
      ],
    ]
    for (const [body, expected] of cases) {
      const { error } = await read(build(`export default async function* read({ file }) { ${body} }`))
      expect(String(error)).toContain(expected)
    }
    expect(received).toEqual([])
  })
})

describe('stream script file() cancellation, cleanup, budget and loop guard', () => {
  test('breaking out of for await aborts the HTTP download and deletes any spooled temp ZIP immediately', async () => {
    let serverSawAbort = () => {}
    const abortedOnServer = new Promise<void>((resolve) => (serverSawAbort = resolve))
    serve = (_url, request) => {
      request.signal.addEventListener('abort', serverSawAbort)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const chunk = Array.from({ length: 1_000 }, (_, i) => JSON.stringify({ id: i + 1, name: 'x' }))
            controller.enqueue(new TextEncoder().encode(`${chunk.join('\n')}\n`))
          },
        }),
      )
    }
    const breakStream = `
export default async function* read({ file }) {
  for await (const page of file('/infinite.jsonl', { format: 'jsonl' })) {
    yield page
    break
  }
}
`
    const first = await read(build(breakStream))
    expect(first.error).toBeUndefined()
    expect(first.records).toHaveLength(1_000)
    await abortedOnServer

    const zipRows = Array.from({ length: 2_500 }, (_, i) => JSON.stringify({ id: i + 1, name: `z-${i + 1}` }))
    const zip = buildZip([{ name: 'big.jsonl', data: `${zipRows.join('\n')}\n` }])
    serve = () => new Response(zip)
    await expectNoLeakedTempFiles(async () => {
      const zipBreak = await read(build(breakStream))
      expect(zipBreak.error).toBeUndefined()
      expect(zipBreak.records).toHaveLength(1_000)
    })
  })

  test('sync cancellation aborts download spooling, deletes temp ZIP, and refuses later file() calls', async () => {
    let serverSawAbort = () => {}
    const abortedOnServer = new Promise<void>((resolve) => (serverSawAbort = resolve))
    let firstChunkSent = () => {}
    const sentFirst = new Promise<void>((resolve) => (firstChunkSent = resolve))
    serve = (_url, request) => {
      request.signal.addEventListener('abort', serverSawAbort)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))
            firstChunkSent()
          },
        }),
      )
    }
    const script = `
export default async function* read({ file }) {
  yield* file('/slow.zip', { format: 'jsonl' })
}
`
    await expectNoLeakedTempFiles(async () => {
      const stop = new AbortController()
      const reading = read(build(script), ctx({ signal: stop.signal }))
      await sentFirst
      stop.abort(new Error('stopped mid-zip'))
      const result = await reading
      expect((result.error as Error).message).toBe('stopped mid-zip')
      await abortedOnServer
    })

    received = []
    const alreadyStopped = new AbortController()
    alreadyStopped.abort(new Error('already stopped'))
    const refused = await read(build(script), ctx({ signal: alreadyStopped.signal }))
    expect((refused.error as Error).message).toBe('already stopped')
    expect(received).toEqual([])
  })

  test('testConnector page budget cancels yield* file() early and removes spooled temp ZIP file', async () => {
    const rows = Array.from({ length: 4_500 }, (_, i) => ({ id: i + 1, name: `card-${i + 1}`, extra: 'x' }))
    const zip = buildZip([
      { name: 'cards.jsonl', data: `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` },
    ])
    serve = () => new Response(zip)
    const script = `
export default async function* read({ file }) {
  yield* file('/cards.zip', { format: 'jsonl' })
}
`
    await expectNoLeakedTempFiles(async () => {
      const result = await testConnector(build(script), ctx())
      const [item] = result.streams
      expect(item).toMatchObject({ stream: 'item', pages: 3, records: 3_000, error: null })
      expect(item!.unmappedFields).toEqual(['extra'])
    })
  })

  test('file() counts toward the script loop guard alongside waits and requests', async () => {
    serve = () => new Response('')
    const script = `
export default async function* read({ wait, file }) {
  for (let i = 0; i < 9_999; i++) await wait(0)
  for await (const _ of file('/empty-1.jsonl', { format: 'jsonl' })) {}
  for await (const _ of file('/empty-2.jsonl', { format: 'jsonl' })) {}
}
`
    const { error } = await read(build(script, { maxPages: 3 }))
    expect(error).toBeInstanceOf(PageLimitError)
    expect(String(error)).toContain('made 10,000 requests and waits without yielding a page')
    expect(received).toEqual(['/empty-1.jsonl'])
  })

  test('returning while file().next() is pending on a stalled stream aborts promptly without hanging', async () => {
    let serverSawAbort = () => {}
    const abortedOnServer = new Promise<void>((resolve) => (serverSawAbort = resolve))
    let requestArrived = () => {}
    const arrived = new Promise<void>((resolve) => (requestArrived = resolve))
    serve = async (url, request) => {
      if (url.pathname === '/unblock') {
        await arrived
        return Response.json({ ok: true })
      }
      request.signal.addEventListener('abort', serverSawAbort)
      requestArrived()
      return new Response(new ReadableStream<Uint8Array>({ start() {} }))
    }
    const script = `
export default async function* read({ file, request }) {
  const iter = file('/stalled.jsonl', { format: 'jsonl' })
  await Promise.race([iter.next(), request('GET', '/unblock')])
}
`

    const result = await read(build(script))
    expect(result.error).toBeUndefined()
    await abortedOnServer
  })

  test('calling iter.return() directly while iter.next() is pending on a stalled stream aborts promptly without hanging', async () => {
    let serverSawAbort = () => {}
    const abortedOnServer = new Promise<void>((resolve) => (serverSawAbort = resolve))
    let requestArrived = () => {}
    const arrived = new Promise<void>((resolve) => (requestArrived = resolve))
    serve = async (url, request) => {
      if (url.pathname === '/unblock') {
        await arrived
        return Response.json({ ok: true })
      }
      request.signal.addEventListener('abort', serverSawAbort)
      requestArrived()
      return new Response(new ReadableStream<Uint8Array>({ start() {} }))
    }
    const script = `
export default async function* read({ file, request }) {
  const rows = file('/stalled.jsonl', { format: 'jsonl' })
  const pending = rows.next()
  await request('GET', '/unblock')
  await rows.return()
  await pending.catch(() => {})
}
`

    const result = await read(build(script))
    expect(result.error).toBeUndefined()
    await abortedOnServer
  })
})
