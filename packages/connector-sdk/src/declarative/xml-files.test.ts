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

const itemStream = (extra: Partial<StreamInput> = {}): StreamInput => ({
  name: 'item',
  path: '/feed.xml',
  file: { format: 'xml', recordPath: 'rss.channel.item' },
  primaryKey: ['id'],
  schema: {
    type: 'object',
    properties: {
      id: { type: 'integer' },
      title: { type: 'string' },
      kind: { type: 'string' },
      updated: { type: 'string', format: 'date-time' },
    },
  },
  ...extra,
})

function build(extra: Partial<StreamInput> = {}, baseUrl = base): Connector {
  const parsed = parseConnectorSpec({
    id: 'feeds',
    name: 'Feeds',
    hosts: ['127.0.0.1'],
    baseUrl,
    streams: [itemStream(extra)],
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

const xmlItems = (from: number, count: number) =>
  Array.from(
    { length: count },
    (_, i) =>
      `<item id="${from + i}"><title>Item ${from + i}</title><kind>article</kind><updated>2026-01-01T00:00:00.000Z</updated></item>`,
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

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<!-- feed comment -->
<rss version="2.0">
  <channel>
    <title>Demo Feed</title>
    <item id="1" status="live">
      <title>Alpha &amp; Beta &#65; &#x42;</title>
      <kind>post</kind>
      <summary><![CDATA[<b>Bold</b> & raw]]></summary>
      <price currency="USD">12.50</price>
      <tag>news</tag>
      <updated>2026-01-01T00:00:00.000Z</updated>
      <note/>
    </item>
    <item id="2" status="draft">
      <title>Skip Me</title>
      <kind>draft</kind>
      <price currency="EUR">0</price>
      <updated>2026-01-02T00:00:00.000Z</updated>
    </item>
    <item id="3" status="live">
      <title>Gamma &lt;3&gt;</title>
      <kind>post</kind>
      <summary>Plain &quot;quote&quot; &apos;apos&apos;</summary>
      <price currency="GBP">9.99</price>
      <tag>tech</tag>
      <tag>ai</tag>
      <updated>2026-01-03T00:00:00.000Z</updated>
      <note>ok</note>
    </item>
  </channel>
</rss>`

describe('streaming xml reads', () => {
  test('streams attributes, text, CDATA, entities, forceArrays, filter, computed, lookups, and incremental cursor across tiny chunks', async () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(SAMPLE_RSS)])
    serve = () => new Response(chunkedBytes(withBom, 3), { headers: { 'content-type': 'application/xml' } })

    const connector = build({
      file: { format: 'xml', recordPath: 'rss.channel.item', forceArrays: ['tag'] },
      filter: "{{ record.kind != 'draft' }}",
      fields: {
        id: '@id',
        price: 'price.#text',
        currency: 'price.@currency',
        tags: 'tag',
      },
      computed: { upper_title: '{{ $uppercase(record.title) }}' },
      lookups: [
        {
          field: 'sets',
          path: '/sets',
          ids: '@id',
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
          title: { type: 'string' },
          upper_title: { type: 'string' },
          kind: { type: 'string' },
          summary: { type: 'string' },
          price: { type: 'number' },
          currency: { type: 'string' },
          note: { type: ['null', 'string'] },
          updated: { type: 'string', format: 'date-time' },
          tags: { type: 'array', items: { type: 'string' }, singular: 'tag' },
          sets: { type: 'array', items: { type: 'string' }, singular: 'set' },
        },
      },
    })

    const first = await read(connector)
    expect(first.error).toBeUndefined()
    expect(first.records).toEqual([
      {
        id: 1,
        title: 'Alpha & Beta A B',
        upper_title: 'ALPHA & BETA A B',
        kind: 'post',
        summary: '<b>Bold</b> & raw',
        price: 12.5,
        currency: 'USD',
        note: null,
        updated: '2026-01-01T00:00:00.000000Z',
        tags: ['news'],
        sets: ['set-1'],
      },
      {
        id: 3,
        title: 'Gamma <3>',
        upper_title: 'GAMMA <3>',
        kind: 'post',
        summary: `Plain "quote" 'apos'`,
        price: 9.99,
        currency: 'GBP',
        note: 'ok',
        updated: '2026-01-03T00:00:00.000000Z',
        tags: ['tech', 'ai'],
        sets: ['set-3'],
      },
    ])

    await read(connector, first.checkpoints.at(-1))
    expect(requests.at(-1)).toBe('/feed.xml?since=2026-01-03T00%3A00%3A00.000Z')
  })

  test('streams nested children and forceArrays inside nested elements', async () => {
    const orderXml = `<AmazonEnvelope>
      <Message>
        <OrderReport>
          <AmazonOrderID>100</AmazonOrderID>
          <Buyer><Name>Alice</Name></Buyer>
          <Items><Line><SKU>SKU-1</SKU></Line></Items>
        </OrderReport>
      </Message>
      <Message>
        <OrderReport>
          <AmazonOrderID>101</AmazonOrderID>
          <Buyer><Name>Bob</Name></Buyer>
          <Items><Line><SKU>SKU-2</SKU></Line><Line><SKU>SKU-3</SKU></Line></Items>
        </OrderReport>
      </Message>
    </AmazonEnvelope>`
    serve = () => new Response(orderXml)
    const connector = build({
      file: { format: 'xml', recordPath: 'AmazonEnvelope.Message.OrderReport', forceArrays: ['Line'] },
      fields: { id: 'AmazonOrderID', buyer: 'Buyer.Name', skus: 'Items.Line[*].SKU' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          buyer: { type: 'string' },
          skus: { type: 'array', items: { type: 'string' }, singular: 'sku' },
        },
      },
    })
    const { records, error } = await read(connector)
    expect(error).toBeUndefined()
    expect(records).toEqual([
      { id: 100, buyer: 'Alice', skus: ['SKU-1'] },
      { id: 101, buyer: 'Bob', skus: ['SKU-2', 'SKU-3'] },
    ])
  })

  test('streams plain and gzipped XML via both response body and file.url', async () => {
    const body = `<rss><channel>${xmlItems(1, 3)}</channel></rss>`
    serve = () => new Response(Bun.gzipSync(body), { headers: { 'content-type': 'application/gzip' } })
    const gzipped = await read(build({ fields: { id: '@id' } }))
    expect(gzipped.error).toBeUndefined()
    expect(gzipped.records.map((r) => r.id)).toEqual([1, 2, 3])

    serve = (url) => {
      if (url.pathname === '/bulk/feed') return Response.json({ download_uri: `${base}/files/feed.xml.gz` })
      return new Response(Bun.gzipSync(body))
    }
    const viaUrl = await read(
      build({
        path: '/bulk/feed',
        fields: { id: '@id' },
        file: { format: 'xml', recordPath: 'rss.channel.item', url: '{{ response.download_uri }}' },
      }),
    )
    expect(viaUrl.error).toBeUndefined()
    expect(viaUrl.records).toEqual(gzipped.records)
  })

  test('2,500 XML records arrive as three pages, the first yielded before the server finishes sending', async () => {
    let firstPageSeen = (_: string) => {}
    const rest = new Promise<string>((resolve) => (firstPageSeen = resolve))
    const encoder = new TextEncoder()
    serve = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode(`<rss><channel>${xmlItems(1, 1_200)}`))
            controller.enqueue(encoder.encode(`${await rest}</channel></rss>`))
            controller.close()
          },
        }),
      )
    const connector = build({ fields: { id: '@id' } })
    const [stream] = await connector.discover(ctx(), { landed: [] })

    const pages: number[] = []
    for await (const message of connector.read(ctx(), { stream: stream!, state: undefined })) {
      if (message.type !== 'records') continue
      pages.push(message.records.length)
      if (pages.length === 1) firstPageSeen(xmlItems(1_201, 1_300))
    }
    expect(pages).toEqual([1_000, 1_000, 500])
  })

  test('valid XML with no elements matching recordPath yields zero records cleanly', async () => {
    serve = () => new Response('<rss><channel><title>Empty</title></channel></rss>')
    const { records, error } = await read(build())
    expect(error).toBeUndefined()
    expect(records).toEqual([])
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

async function cutOffXml(body: string) {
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
    return await read(build({ fields: { id: '@id' } }, `http://127.0.0.1:${listener.port}`))
  } finally {
    listener.stop(true)
  }
}

describe('xml security, error handling, and cancellation', () => {
  test('refuses DTDs, XXE, billion-laughs, and custom entities', async () => {
    const payloads = [
      '<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><rss><channel><item><title>&xxe;</title></item></channel></rss>',
      '<!DOCTYPE lolz [ <!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;"> ]><rss><channel><item><title>&lol2;</title></item></channel></rss>',
      '<!DOCTYPE rss SYSTEM "http://127.0.0.1:1/evil.dtd"><rss><channel/></rss>',
      '<rss><channel><item><title>&custom;</title></item></channel></rss>',
    ]
    for (const payload of payloads) {
      serve = () => new Response(payload)
      const { error, records } = await read(build())
      expect(records).toEqual([])
      expect((error as Error).message).toMatch(/DTD|entit/i)
    }
  })

  test('fails cleanly on malformed XML', async () => {
    for (const bad of [
      '',
      '   ',
      '<rss><channel><item><title>A</wrong></item></channel></rss>',
      '<rss><channel><item>',
    ]) {
      serve = () => new Response(bad)
      const { error } = await read(build())
      expect((error as Error).message).toMatch(/malformed XML/i)
    }
  })

  test('an XML record exceeding 16 MB fails naming the record number before holding it whole', async () => {
    const huge = `<item id="2"><title>${'x'.repeat(16 * 1024 * 1024)}</title></item>`
    serve = () => new Response(`<rss><channel>${xmlItems(1, 1)}${huge}</channel></rss>`)
    const { error } = await read(build({ fields: { id: '@id' } }))
    expect((error as Error).message).toBe(
      'streams.item: record 2 of the file is longer than 16 MB, the most a record may hold',
    )
  })

  test('a cut-off XML download, plain or gzipped, fails naming how many records were read', async () => {
    const plain = await cutOffXml(`<rss><channel>${xmlItems(1, 30)}`)
    const gzipped = Bun.gzipSync(`<rss><channel>${xmlItems(1, 3_000)}</channel></rss>`)
    serve = () => new Response(gzipped.slice(0, gzipped.length / 2))
    const shortGzip = await read(build({ fields: { id: '@id' } }))

    expect((plain.error as Error).message).toStartWith('streams.item: the file broke off after 30 records (')
    expect((plain.error as Error).message).toEndWith('); the next sync reads it again from the start.')
    expect((shortGzip.error as Error).message).toMatch(
      /^streams\.item: the file broke off after [\d,]+ records \(/,
    )
    expect(plain.records).toEqual([])
  })

  test('the connector test reads its page budget of an XML file and cancels the remaining download', async () => {
    const items = Array.from(
      { length: 4_500 },
      (_, i) =>
        `<item id="${i + 1}"><title>Item ${i + 1}</title><kind>article</kind><updated>2026-01-01T00:00:00.000Z</updated><extra>x</extra></item>`,
    ).join('')
    const { respond, cancelled } = openDownload(`<rss><channel>${items}`)
    serve = respond
    const result = await testConnector(build({ fields: { id: '@id' } }), ctx())

    const [item] = result.streams
    expect(item).toMatchObject({ stream: 'item', pages: 3, records: 3_000, error: null })
    expect(item!.unmappedFields).toEqual(['extra'])
    expect(item!.sample.map((record) => record.id)).toEqual([1, 2, 3])
    await cancelled
  })

  test('a sync stop aborts an XML download immediately', async () => {
    const { respond, cancelled } = openDownload(`<rss><channel>${xmlItems(1, 4_500)}`)
    serve = respond
    const connector = build({ fields: { id: '@id' } })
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
