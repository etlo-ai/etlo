import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { crc32, deflateRawSync } from 'node:zlib'
import { noDial, type Connector, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { testConnector } from '../testing.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

interface ZipFixtureEntry {
  name: string
  data: Uint8Array | string
  method?: 'stored' | 'deflate'
  dataDescriptor?: boolean
  zip64?: boolean
  overrideCrc32?: number
}

function concatParts(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let pos = 0
  for (const part of parts) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

function buildZip(entries: ZipFixtureEntry[], options: { forceZip64Eocd?: boolean } = {}): Uint8Array {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0
  const encoder = new TextEncoder()

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const method = entry.method === 'stored' ? 0 : 8
    const compressed = method === 0 ? raw : new Uint8Array(deflateRawSync(raw))
    const crc = entry.overrideCrc32 ?? crc32(raw)
    const uncomp = BigInt(raw.length)
    const comp = BigInt(compressed.length)
    const flags = (entry.dataDescriptor ? 0x0008 : 0) | 0x0800
    const z64 = Boolean(entry.zip64)

    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, z64 ? 45 : 20, true)
    lv.setUint16(6, flags, true)
    lv.setUint16(8, method, true)
    lv.setUint32(14, entry.dataDescriptor ? 0 : crc, true)
    lv.setUint32(18, entry.dataDescriptor ? 0 : z64 ? 0xffffffff : Number(comp), true)
    lv.setUint32(22, entry.dataDescriptor ? 0 : z64 ? 0xffffffff : Number(uncomp), true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)
    localParts.push(lfh, compressed)

    let ddLen = 0
    if (entry.dataDescriptor) {
      const dd = new Uint8Array(z64 ? 24 : 16)
      const dv = new DataView(dd.buffer)
      dv.setUint32(0, 0x08074b50, true)
      dv.setUint32(4, crc, true)
      if (z64) {
        dv.setBigUint64(8, comp, true)
        dv.setBigUint64(16, uncomp, true)
      } else {
        dv.setUint32(8, Number(comp), true)
        dv.setUint32(12, Number(uncomp), true)
      }
      localParts.push(dd)
      ddLen = dd.length
    }

    const extra = z64 ? zip64Extra(uncomp, comp, BigInt(offset)) : new Uint8Array(0)
    const cdh = new Uint8Array(46 + nameBytes.length + extra.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, z64 ? 45 : 20, true)
    cv.setUint16(6, z64 ? 45 : 20, true)
    cv.setUint16(8, flags, true)
    cv.setUint16(10, method, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, z64 ? 0xffffffff : Number(comp), true)
    cv.setUint32(24, z64 ? 0xffffffff : Number(uncomp), true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, extra.length, true)
    cv.setUint32(42, z64 ? 0xffffffff : offset, true)
    cdh.set(nameBytes, 46)
    cdh.set(extra, 46 + nameBytes.length)
    centralParts.push(cdh)
    offset += lfh.length + compressed.length + ddLen
  }

  const cdSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const z64Eocd = Boolean(options.forceZip64Eocd)
  const tail: Uint8Array[] = []
  if (z64Eocd) {
    const rec = new Uint8Array(56)
    const rv = new DataView(rec.buffer)
    rv.setUint32(0, 0x06064b50, true)
    rv.setBigUint64(4, 44n, true)
    rv.setUint16(12, 45, true)
    rv.setUint16(14, 45, true)
    rv.setBigUint64(24, BigInt(entries.length), true)
    rv.setBigUint64(32, BigInt(entries.length), true)
    rv.setBigUint64(40, BigInt(cdSize), true)
    rv.setBigUint64(48, BigInt(offset), true)
    const loc = new Uint8Array(20)
    const lv = new DataView(loc.buffer)
    lv.setUint32(0, 0x07064b50, true)
    lv.setBigUint64(8, BigInt(offset + cdSize), true)
    lv.setUint32(16, 1, true)
    tail.push(rec, loc)
  }

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, z64Eocd ? 0xffff : entries.length, true)
  ev.setUint16(10, z64Eocd ? 0xffff : entries.length, true)
  ev.setUint32(12, z64Eocd ? 0xffffffff : cdSize, true)
  ev.setUint32(16, z64Eocd ? 0xffffffff : offset, true)
  tail.push(eocd)
  return concatParts([...localParts, ...centralParts, ...tail])
}

function zip64Extra(uncomp: bigint, comp: bigint, localOffset: bigint): Uint8Array {
  const buf = new Uint8Array(28)
  const view = new DataView(buf.buffer)
  view.setUint16(0, 0x0001, true)
  view.setUint16(2, 24, true)
  view.setBigUint64(4, uncomp, true)
  view.setBigUint64(12, comp, true)
  view.setBigUint64(20, localOffset, true)
  return buf
}

let server: ReturnType<typeof Bun.serve>
let base: string
let serve: (url: URL, request: Request) => Response | Promise<Response>

beforeAll(() => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => serve(new URL(req.url), req) })
  base = `http://127.0.0.1:${server.port}`
})
afterAll(() => server.stop(true))
beforeEach(() => {
  serve = () => new Response('')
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
  path: '/cards.zip',
  file: { format: 'jsonl' },
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
  ...extra,
})

function build(extra: Partial<StreamInput> = {}): Connector {
  const parsed = parseConnectorSpec({
    id: 'cards',
    name: 'Cards',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    streams: [cardStream(extra)],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

async function read(connector: Connector, signal?: AbortSignal) {
  const [stream] = await connector.discover(ctx(signal), { landed: [] })
  const messages: ReadMessage[] = []
  let error: unknown
  try {
    for await (const message of connector.read(ctx(signal), { stream: stream!, state: undefined })) {
      messages.push(message)
    }
  } catch (caught) {
    error = caught
  }
  const pages = messages.filter((m) => m.type === 'records').map((m) => m.records)
  return { pages, records: pages.flat(), error }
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

const jsonLines = (records: unknown[]) => records.map((r) => `${JSON.stringify(r)}\n`).join('')

describe('file.entry spec validation', () => {
  test('accepts entry glob on both jsonl and csv file streams and rejects empty entry', () => {
    expect(problemsOf({ format: 'jsonl', entry: '**/*.jsonl.gz' })).toEqual([])
    expect(problemsOf({ format: 'csv', entry: 'reports/*.csv' })).toEqual([])
    const empty = problemsOf({ format: 'csv', entry: '' })
    expect(empty.map((p) => p.path)).toEqual([['streams', 0, 'file', 'entry']])
  })
})

describe('automatic ZIP container unpacking', () => {
  test('unpacks multi-entry JSONL and CSV ZIP archives (stored, deflated, response body and file.url)', async () => {
    const jsonlZip = buildZip([
      {
        name: 'part1.jsonl',
        data: jsonLines([
          { id: 1, name: 'Bolt' },
          { id: 2, name: 'Bear' },
        ]),
        method: 'stored',
      },
      { name: 'part2.jsonl', data: jsonLines([{ id: 3, name: 'Wolf' }]), method: 'deflate' },
    ])
    serve = () => new Response(jsonlZip, { headers: { 'content-type': 'application/zip' } })
    const jsonl = await read(build())
    expect(jsonl.error).toBeUndefined()
    expect(jsonl.records).toEqual([
      { id: 1, name: 'Bolt' },
      { id: 2, name: 'Bear' },
      { id: 3, name: 'Wolf' },
    ])

    const csvZip = buildZip([
      { name: 'a.csv', data: 'id,name\n1,Bolt\n2,Bear\n' },
      { name: 'b.csv', data: 'id,name\n3,Wolf\n' },
    ])
    serve = (url) => {
      if (url.pathname === '/bulk') return Response.json({ download_uri: `${base}/files/cards.zip` })
      return new Response(csvZip)
    }
    const csv = await read(
      build({ path: '/bulk', file: { format: 'csv', url: '{{ response.download_uri }}' } }),
    )
    expect(csv.error).toBeUndefined()
    expect(csv.records).toEqual([
      { id: 1, name: 'Bolt' },
      { id: 2, name: 'Bear' },
      { id: 3, name: 'Wolf' },
    ])
  })

  test('unpacks streaming data-descriptor ZIPs and ZIP64 archives reliably', async () => {
    const ddZip = buildZip(
      [
        {
          name: 'streamed-1.jsonl',
          data: jsonLines([
            { id: 1, name: 'One' },
            { id: 2, name: 'Two' },
          ]),
          dataDescriptor: true,
        },
        {
          name: 'streamed-2.jsonl',
          data: jsonLines([{ id: 3, name: 'Three' }]),
          dataDescriptor: true,
          zip64: true,
        },
      ],
      { forceZip64Eocd: true },
    )
    serve = () => new Response(ddZip)
    const result = await read(build())
    expect(result.error).toBeUndefined()
    expect(result.records).toEqual([
      { id: 1, name: 'One' },
      { id: 2, name: 'Two' },
      { id: 3, name: 'Three' },
    ])
  })

  test('yields 2,500 records across multiple ZIP entries in 1,000-record pages', async () => {
    const part1 = Array.from({ length: 1_200 }, (_, i) => `${i + 1},card-${i + 1}`).join('\n')
    const part2 = Array.from({ length: 1_300 }, (_, i) => `${i + 1_201},card-${i + 1_201}`).join('\n')
    const zip = buildZip([
      { name: 'part1.csv', data: `id,name\n${part1}\n` },
      { name: 'part2.csv', data: `id,name\n${part2}\n` },
    ])
    serve = () => new Response(zip)
    const { pages, records, error } = await read(build({ file: { format: 'csv' } }))
    expect(error).toBeUndefined()
    expect(pages.map((p) => p.length)).toEqual([1_000, 1_000, 500])
    expect(records).toHaveLength(2_500)
    expect(records[0]).toEqual({ id: 1, name: 'card-1' })
    expect(records[2_499]).toEqual({ id: 2_500, name: 'card-2500' })
  })

  test('an empty ZIP archive yields zero records cleanly', async () => {
    serve = () => new Response(buildZip([]))
    const { records, error } = await read(build())
    expect(error).toBeUndefined()
    expect(records).toEqual([])
  })
})

describe('nested gzip and entry glob filtering', () => {
  test('unzips a ZIP containing gzipped JSON Lines and CSV entries (stored and deflated) automatically', async () => {
    const amplitudeLike = buildZip([
      {
        name: '2026-01-01/events_01.json.gz',
        data: Bun.gzipSync(
          jsonLines([
            { id: 1, name: 'Click' },
            { id: 2, name: 'View' },
          ]),
        ),
        method: 'stored',
        dataDescriptor: true,
      },
      {
        name: '2026-01-01/events_02.json.gz',
        data: Bun.gzipSync(jsonLines([{ id: 3, name: 'Signup' }])),
        method: 'deflate',
      },
      {
        name: '2026-01-01/events_03.jsonl',
        data: jsonLines([{ id: 4, name: 'Plain' }]),
        method: 'deflate',
      },
    ])
    serve = () => new Response(amplitudeLike)
    const jsonl = await read(build())
    expect(jsonl.error).toBeUndefined()
    expect(jsonl.records).toEqual([
      { id: 1, name: 'Click' },
      { id: 2, name: 'View' },
      { id: 3, name: 'Signup' },
      { id: 4, name: 'Plain' },
    ])

    const csvGzZip = buildZip([
      { name: 'a.csv.gz', data: Bun.gzipSync('id,name\n10,Alpha\n'), method: 'stored' },
      { name: 'b.csv.gz', data: Bun.gzipSync('id,name\n20,Beta\n'), method: 'deflate' },
    ])
    serve = () => new Response(csvGzZip)
    const csv = await read(build({ file: { format: 'csv' } }))
    expect(csv.error).toBeUndefined()
    expect(csv.records).toEqual([
      { id: 10, name: 'Alpha' },
      { id: 20, name: 'Beta' },
    ])
  })

  test('skips directories and __MACOSX metadata entries automatically and filters with entry globs', async () => {
    const archive = buildZip([
      { name: 'reports/', data: '', method: 'stored' },
      { name: 'reports/2026/', data: '', method: 'stored' },
      { name: '__MACOSX/', data: '', method: 'stored' },
      { name: '__MACOSX/._root.csv', data: 'not valid csv at all"\n' },
      { name: '__MACOSX/reports/._q1.csv', data: 'binary junk"\n' },
      { name: 'root.csv', data: 'id,name\n1,Root\n' },
      { name: 'notes.txt', data: 'ignore me completely' },
      { name: 'reports/q1.csv', data: 'id,name\n2,Q1\n' },
      { name: 'reports/2026/q2.csv', data: 'id,name\n3,Q2\n' },
      { name: 'reports/2026/summary_01.csv', data: 'id,name\n4,S1\n' },
      { name: 'reports/2026/summary_100.csv', data: 'id,name\n5,S100\n' },
    ])
    serve = () => new Response(archive)

    const rootOnly = await read(build({ file: { format: 'csv', entry: '*.csv' } }))
    expect(rootOnly.error).toBeUndefined()
    expect(rootOnly.records).toEqual([{ id: 1, name: 'Root' }])

    const allCsv = await read(build({ file: { format: 'csv', entry: '**/*.csv' } }))
    expect(allCsv.error).toBeUndefined()
    expect(allCsv.records.map((r) => r.name)).toEqual(['Root', 'Q1', 'Q2', 'S1', 'S100'])

    const nestedOnly = await read(build({ file: { format: 'csv', entry: 'reports/**/*.csv' } }))
    expect(nestedOnly.error).toBeUndefined()
    expect(nestedOnly.records.map((r) => r.name)).toEqual(['Q1', 'Q2', 'S1', 'S100'])

    const wildcard = await read(build({ file: { format: 'csv', entry: 'reports/2026/summary_??.csv' } }))
    expect(wildcard.error).toBeUndefined()
    expect(wildcard.records).toEqual([{ id: 4, name: 'S1' }])

    const noMatch = await read(build({ file: { format: 'csv', entry: 'missing/*.csv' } }))
    expect(noMatch.error).toBeUndefined()
    expect(noMatch.records).toEqual([])
  })

  test('ignores entry glob on non-ZIP files and reports entry name on parse error inside a ZIP', async () => {
    serve = () => new Response(jsonLines([{ id: 1, name: 'Plain' }]))
    const plain = await read(build({ file: { format: 'jsonl', entry: '*.jsonl' } }))
    expect(plain.error).toBeUndefined()
    expect(plain.records).toEqual([{ id: 1, name: 'Plain' }])

    const brokenZip = buildZip([
      { name: 'good.jsonl', data: jsonLines([{ id: 1, name: 'Ok' }]) },
      { name: 'bad.jsonl', data: '{"id": 2, "name": "Ok"}\n{not json\n' },
    ])
    serve = () => new Response(brokenZip)
    const broken = await read(build())
    expect((broken.error as Error).message).toBe(
      `streams.card: entry "bad.jsonl": line 2 of the file isn't JSON: {not json`,
    )
  })
})

async function zipTempFiles(): Promise<string[]> {
  const names = await readdir(tmpdir())
  return names.filter((name) => name.startsWith('etlo-zip-') && name.endsWith('.zip'))
}

async function expectNoLeakedTempFiles(run: () => Promise<void>) {
  const before = new Set(await zipTempFiles())
  await run()
  const leaked = (await zipTempFiles()).filter((name) => !before.has(name))
  expect(leaked).toEqual([])
}

describe('temp file cleanup, cancellation and error handling', () => {
  test('removes spooled temp ZIP file on normal completion, parse error, corrupt archive, and cap failure', async () => {
    const valid = buildZip([{ name: 'a.jsonl', data: jsonLines([{ id: 1, name: 'Ok' }]) }])
    serve = () => new Response(valid)
    await expectNoLeakedTempFiles(async () => {
      const ok = await read(build())
      expect(ok.error).toBeUndefined()
    })

    const badJson = buildZip([{ name: 'bad.jsonl', data: '{not json\n' }])
    serve = () => new Response(badJson)
    await expectNoLeakedTempFiles(async () => {
      const failed = await read(build())
      expect((failed.error as Error).message).toContain('entry "bad.jsonl"')
    })

    const badCrc = buildZip([{ name: 'a.jsonl', data: '{"id":1,"name":"Ok"}\n', overrideCrc32: 0xdeadbeef }])
    serve = () => new Response(badCrc)
    await expectNoLeakedTempFiles(async () => {
      const failed = await read(build())
      expect((failed.error as Error).message).toContain('CRC-32')
    })

    const truncated = valid.slice(0, 16)
    serve = () => new Response(truncated)
    await expectNoLeakedTempFiles(async () => {
      const failed = await read(build())
      expect((failed.error as Error).message).toContain('End of Central Directory')
    })

    const traversal = buildZip([{ name: '../escape.jsonl', data: '{"id":1}\n' }])
    serve = () => new Response(traversal)
    await expectNoLeakedTempFiles(async () => {
      const failed = await read(build())
      expect((failed.error as Error).message).toContain('path traversal')
    })
  })

  test('removes spooled temp ZIP file when testConnector cancels early after its page budget', async () => {
    const rows = Array.from({ length: 4_500 }, (_, i) => ({ id: i + 1, name: `card-${i + 1}`, extra: 'x' }))
    const zip = buildZip([{ name: 'cards.jsonl', data: jsonLines(rows) }])
    serve = () => new Response(zip)
    await expectNoLeakedTempFiles(async () => {
      const result = await testConnector(build(), ctx())
      const [card] = result.streams
      expect(card).toMatchObject({ stream: 'card', pages: 3, records: 3_000, error: null })
      expect(card!.unmappedFields).toEqual(['extra'])
    })
  })

  test('removes spooled temp ZIP file on sync stop during download spooling and during entry reading', async () => {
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
    await expectNoLeakedTempFiles(async () => {
      const stop = new AbortController()
      const reading = read(build(), stop.signal)
      await sentFirst
      stop.abort(new Error('stopped mid-download'))
      const result = await reading
      expect((result.error as Error).message).toBe('stopped mid-download')
      await abortedOnServer
    })

    const many = buildZip([
      {
        name: 'many.jsonl',
        data: jsonLines(Array.from({ length: 3_500 }, (_, i) => ({ id: i + 1, name: `c-${i + 1}` }))),
      },
    ])
    serve = () => new Response(many)
    await expectNoLeakedTempFiles(async () => {
      const connector = build()
      const [stream] = await connector.discover(ctx(), { landed: [] })
      const stop = new AbortController()
      let pages = 0
      const reading = (async () => {
        for await (const msg of connector.read(ctx(stop.signal), { stream: stream!, state: undefined })) {
          if (msg.type !== 'records') continue
          pages++
          stop.abort(new Error('stopped mid-read'))
        }
      })()
      await expect(reading).rejects.toThrow('stopped mid-read')
      expect(pages).toBe(1)
    })
  })
})
