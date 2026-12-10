import { afterEach, describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { crc32, deflateRawSync } from 'node:zlib'
import { connectorFromSpec, parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import {
  cleanup,
  connectorContext,
  duckdbOf,
  openTestEngine,
  owner,
  testStreamSync,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

describe('csv file stream sync', () => {
  test('lands every row of a gzipped TSV/CSV body into typed columns, committing as pages arrive', async () => {
    const engine = await openTestEngine()
    const dataRows = Array.from({ length: 2_500 }, (_, i) => {
      const id = i + 1
      const amount = id === 2 ? '--' : (id * 1.25).toFixed(2)
      const active = id % 2 === 0 ? 'false' : 'true'
      const day = '2026-01-01'
      const updated = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
      const note = id === 2 ? '' : `item ${id}`
      return `${id}\t${amount}\t${active}\t${day}\t${updated}\t${note}`
    })
    const tsv = `Report Banner\nid\tamount\tactive\tday\tupdated\tnote\n${dataRows.join('\n')}\n`
    const body = Bun.gzipSync(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(tsv)]))
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(body) })
    try {
      const parsed = parseConnectorSpec({
        id: 'orders',
        name: 'Orders',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'order',
            path: '/orders.tsv.gz',
            file: { format: 'csv', delimiter: '\t', skipRows: 1, nullValues: ['', '--'] },
            primaryKey: ['id'],
            incremental: { cursorField: 'updated', order: 'asc' },
            schema: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                amount: { type: ['null', 'number'] },
                active: { type: 'boolean' },
                day: { type: 'string', format: 'date' },
                updated: { type: 'string', format: 'date-time' },
                note: { type: ['null', 'string'] },
              },
            },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(parsed.problems.map((problem) => problem.message).join('\n'))
      const connector = connectorFromSpec(parsed.spec)
      const [order] = await connector.discover(connectorContext(), { landed: [] })
      if (!order) throw new Error('expected order stream')
      const heard: string[] = []
      const sync = testStreamSync(
        engine,
        { stream: order, mode: 'merge' },
        {
          connector,
          tuning: { commit: { bytes: 0 } },
          commitLanded: (tables) => void heard.push(`landed ${tables.join(', ')}`),
          tablesCommitted: async (tables) => void heard.push(`ended ${tables.join(', ')}`),
        },
      )
      await sync.sync()

      const db = duckdbOf(engine)
      const [counts] = await db.rows<{ n: number; last: number; bad: number }>(
        'select count(*)::int as n, max(id)::int as last, count(_sync_errors)::int as bad from test."order"',
      )
      expect(counts).toEqual({ n: 2_500, last: 2_500, bad: 0 })

      const sample = await db.rows<{
        id: number
        amount: number | null
        active: boolean
        day: string
        note: string | null
      }>(
        'select id::int as id, amount, active, day::varchar as day, note from test."order" where id in (1, 2) order by id',
      )
      expect(sample).toEqual([
        { id: 1, amount: 1.25, active: true, day: '2026-01-01', note: 'item 1' },
        { id: 2, amount: null, active: false, day: '2026-01-01', note: null },
      ])
      expect(sync.progress.pages).toBe(3)
      expect(sync.progress.errorRows).toBe(0)
      expect(heard.at(-1)).toBe('ended order')
      expect(heard.filter((told) => told === 'landed order').length).toBeGreaterThanOrEqual(3)
    } finally {
      await server.stop(true)
    }
  })

  test('unpacks a ZIP containing gzipped JSONL entries with entry filtering into DuckDB and removes its temp file', async () => {
    const engine = await openTestEngine()
    const makeLines = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) =>
        JSON.stringify({ id: start + i, label: `event-${start + i}` }),
      ).join('\n') + '\n'
    const zip = buildStreamingZip([
      { name: '__MACOSX/._part1.jsonl.gz', data: new TextEncoder().encode('garbage') },
      { name: 'events/', data: new Uint8Array(0) },
      { name: 'events/readme.txt', data: new TextEncoder().encode('ignore') },
      { name: 'events/2026/part1.jsonl.gz', data: Bun.gzipSync(makeLines(1, 1_200)) },
      { name: 'events/2026/part2.jsonl.gz', data: Bun.gzipSync(makeLines(1_201, 1_300)) },
    ])
    const beforeTmp = new Set((await readdir(tmpdir())).filter((n) => n.startsWith('etlo-zip-')))
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(zip) })
    try {
      const parsed = parseConnectorSpec({
        id: 'events',
        name: 'Events',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'event',
            path: '/events.zip',
            file: { format: 'jsonl', entry: 'events/**/*.jsonl.gz' },
            primaryKey: ['id'],
            schema: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                label: { type: 'string' },
              },
            },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
      const connector = connectorFromSpec(parsed.spec)
      const [event] = await connector.discover(connectorContext(), { landed: [] })
      if (!event) throw new Error('expected event stream')
      const sync = testStreamSync(
        engine,
        { stream: event, mode: 'merge' },
        { connector, tuning: { commit: { bytes: 0 } } },
      )
      await sync.sync()

      const db = duckdbOf(engine)
      const [counts] = await db.rows<{ n: number; minId: number; maxId: number }>(
        'select count(*)::int as n, min(id)::int as minId, max(id)::int as maxId from test.event',
      )
      expect(counts).toEqual({ n: 2_500, minId: 1, maxId: 2_500 })
      expect(sync.progress.pages).toBe(3)
      expect(sync.progress.errorRows).toBe(0)
      const leaked = (await readdir(tmpdir())).filter((n) => n.startsWith('etlo-zip-') && !beforeTmp.has(n))
      expect(leaked).toEqual([])
    } finally {
      await server.stop(true)
    }
  })
})

describe('xml and json_array file stream sync', () => {
  test('lands typed rows and forceArrays child tables from a gzipped XML stream into real DuckDB', async () => {
    const engine = await openTestEngine()
    const messages = Array.from({ length: 2_500 }, (_, i) => {
      const id = i + 1
      const total = (id * 2.5).toFixed(2)
      const updated = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
      const items =
        id === 1
          ? '<Item><SKU>SKU-1A</SKU></Item>'
          : `<Item><SKU>SKU-${id}A</SKU></Item><Item><SKU>SKU-${id}B</SKU></Item>`
      return `<Message><OrderReport id="${id}"><Total currency="USD">${total}</Total><Updated>${updated}</Updated><Items>${items}</Items></OrderReport></Message>`
    }).join('')
    const body = Bun.gzipSync(`<?xml version="1.0"?><AmazonEnvelope>${messages}</AmazonEnvelope>`)
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(body) })
    try {
      const parsed = parseConnectorSpec({
        id: 'sp_orders',
        name: 'SP Orders',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'order',
            path: '/orders.xml.gz',
            file: {
              format: 'xml',
              recordPath: 'AmazonEnvelope.Message.OrderReport',
              forceArrays: ['Item'],
            },
            primaryKey: ['id'],
            incremental: { cursorField: 'updated', order: 'asc' },
            fields: {
              id: '@id',
              total: 'Total.#text',
              currency: 'Total.@currency',
              updated: 'Updated',
              skus: 'Items.Item[*].SKU',
            },
            schema: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                total: { type: 'number' },
                currency: { type: 'string' },
                updated: { type: 'string', format: 'date-time' },
                skus: { type: 'array', items: { type: 'string' }, singular: 'sku' },
              },
            },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(parsed.problems.map((problem) => problem.message).join('\n'))
      const connector = connectorFromSpec(parsed.spec)
      const [order] = await connector.discover(connectorContext(), { landed: [] })
      if (!order) throw new Error('expected order stream')
      const sync = testStreamSync(
        engine,
        { stream: order, mode: 'merge' },
        { connector, tuning: { commit: { bytes: 0 } } },
      )
      await sync.sync()

      const db = duckdbOf(engine)
      const [counts] = await db.rows<{ n: number; last: number; bad: number }>(
        'select count(*)::int as n, max(id)::int as last, count(_sync_errors)::int as bad from test."order"',
      )
      expect(counts).toEqual({ n: 2_500, last: 2_500, bad: 0 })

      const sample = await db.rows<{ id: number; total: number; currency: string }>(
        'select id::int as id, total, currency from test."order" where id in (1, 2) order by id',
      )
      expect(sample).toEqual([
        { id: 1, total: 2.5, currency: 'USD' },
        { id: 2, total: 5, currency: 'USD' },
      ])

      const skus = await db.rows<{ order_id: number; value: string }>(
        'select order_id::int as order_id, value from test.order_sku where order_id in (1, 2) order by order_id, value',
      )
      expect(skus).toEqual([
        { order_id: 1, value: 'SKU-1A' },
        { order_id: 2, value: 'SKU-2A' },
        { order_id: 2, value: 'SKU-2B' },
      ])
      expect(sync.progress.pages).toBe(3)
      expect(sync.progress.errorRows).toBe(0)
    } finally {
      await server.stop(true)
    }
  })

  test('lands typed rows from a streaming nested JSON array into real DuckDB across pages', async () => {
    const engine = await openTestEngine()
    const items = Array.from({ length: 2_500 }, (_, i) => {
      const id = i + 1
      return {
        id,
        amount: id * 1.5,
        active: id % 2 === 1,
        updated: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      }
    })
    const body = Bun.gzipSync(JSON.stringify({ meta: { total: 2_500 }, results: items }))
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(body) })
    try {
      const parsed = parseConnectorSpec({
        id: 'bulk_json',
        name: 'Bulk JSON',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'event',
            path: '/events.json.gz',
            file: { format: 'json_array', recordsPath: 'results' },
            primaryKey: ['id'],
            incremental: { cursorField: 'updated', order: 'asc' },
            schema: {
              type: 'object',
              properties: {
                id: { type: 'integer' },
                amount: { type: 'number' },
                active: { type: 'boolean' },
                updated: { type: 'string', format: 'date-time' },
              },
            },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(parsed.problems.map((problem) => problem.message).join('\n'))
      const connector = connectorFromSpec(parsed.spec)
      const [event] = await connector.discover(connectorContext(), { landed: [] })
      if (!event) throw new Error('expected event stream')
      const sync = testStreamSync(
        engine,
        { stream: event, mode: 'merge' },
        { connector, tuning: { commit: { bytes: 0 } } },
      )
      await sync.sync()

      const db = duckdbOf(engine)
      const [counts] = await db.rows<{ n: number; last: number; bad: number }>(
        'select count(*)::int as n, max(id)::int as last, count(_sync_errors)::int as bad from test.event',
      )
      expect(counts).toEqual({ n: 2_500, last: 2_500, bad: 0 })
      expect(sync.progress.pages).toBe(3)
      expect(sync.progress.errorRows).toBe(0)
    } finally {
      await server.stop(true)
    }
  })

  test('engine.testConnector cancels XML and JSON array downloads cleanly after its page budget', async () => {
    const encoder = new TextEncoder()
    let xmlAbort = () => {}
    let jsonAbort = () => {}
    const xmlCancelled = new Promise<void>((resolve) => (xmlAbort = resolve))
    const jsonCancelled = new Promise<void>((resolve) => (jsonAbort = resolve))

    const xmlPayload = encoder.encode(
      `<rss><channel>${Array.from({ length: 4_500 }, (_, i) => `<item><id>${i + 1}</id></item>`).join('')}`,
    )
    const jsonPayload = encoder.encode(
      `[${Array.from({ length: 4_500 }, (_, i) => `{"id":${i + 1}}`).join(',')}`,
    )

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        if (path === '/feed.xml') {
          request.signal.addEventListener('abort', xmlAbort)
          return new Response(new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(xmlPayload) }))
        }
        request.signal.addEventListener('abort', jsonAbort)
        return new Response(new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(jsonPayload) }))
      },
    })
    try {
      const engine = await openTestEngine({ allowPrivateNetwork: true, subprocess: true })
      const workspace = workspaceOf(engine)
      await workspace.saveConnectorSpec('bulk_feeds', {
        id: 'bulk_feeds',
        name: 'Bulk Feeds',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'xml_item',
            path: '/feed.xml',
            file: { format: 'xml', recordPath: 'rss.channel.item' },
            primaryKey: ['id'],
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
          },
          {
            name: 'json_item',
            path: '/items.json',
            file: { format: 'json_array' },
            primaryKey: ['id'],
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
          },
        ],
      })

      const tested = await engine.testConnector(owner, 'bulk_feeds')
      expect(tested.status).toBe('tested')
      if (tested.status !== 'tested') return
      expect(tested.result.streams).toMatchObject([
        { stream: 'xml_item', pages: 3, records: 3_000, error: null },
        { stream: 'json_item', pages: 3, records: 3_000, error: null },
      ])
      await Promise.all([xmlCancelled, jsonCancelled])
    } finally {
      await server.stop(true)
    }
  })
})

function buildStreamingZip(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0
  const encoder = new TextEncoder()
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const compressed = new Uint8Array(deflateRawSync(entry.data))
    const crc = crc32(entry.data)
    const flags = 0x0008 | 0x0800
    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, flags, true)
    lv.setUint16(8, 8, true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)
    const dd = new Uint8Array(16)
    const dv = new DataView(dd.buffer)
    dv.setUint32(0, 0x08074b50, true)
    dv.setUint32(4, crc, true)
    dv.setUint32(8, compressed.length, true)
    dv.setUint32(12, entry.data.length, true)
    localParts.push(lfh, compressed, dd)

    const cdh = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, flags, true)
    cv.setUint16(10, 8, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, compressed.length, true)
    cv.setUint32(24, entry.data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    cdh.set(nameBytes, 46)
    centralParts.push(cdh)
    offset += lfh.length + compressed.length + dd.length
  }
  const cdSize = centralParts.reduce((s, p) => s + p.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  const all = [...localParts, ...centralParts, eocd]
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0))
  let pos = 0
  for (const part of all) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}
