import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  noDial,
  RepairNeeded,
  type BrowserPage,
  type ConnectorContext,
  type TraceEvent,
} from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { recordedShape, requireRows, requireShape } from './site-change.ts'

function browserSpec(stream: Record<string, unknown>): ConnectorSpecInput {
  return {
    id: 'site',
    name: 'Site',
    version: '1.0.0',
    description: 'Site data.',
    transport: 'browser',
    browser: { startPage: 'https://example.com/list', delayMs: 250 },
    hosts: ['example.com'],
    baseUrl: 'https://example.com',
    streams: [stream],
  } as ConnectorSpecInput
}

test('a page stream accepts array fields (all: true), loadMore/scroll expansion, and jsonScript with records', async () => {
  const withTagsAndLoadMore = parseConnectorSpec(
    browserSpec({
      name: 'story',
      path: '/list',
      primaryKey: ['id'],
      page: {
        items: 'article',
        fields: { id: 'a.id', tags: { selector: 'span.tag', all: true } },
        loadMore: { selector: 'button.more', maxClicks: 5 },
      },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          tags: { type: ['null', 'array'], singular: 'tag', items: { type: ['null', 'string'] } },
        },
      },
    }),
  )
  expect('spec' in withTagsAndLoadMore).toBe(true)

  const withJsonScript = parseConnectorSpec(
    browserSpec({
      name: 'review',
      path: '/list',
      records: 'props.items',
      primaryKey: ['id'],
      page: { jsonScript: { selector: 'script#__NEXT_DATA__' } },
      schema: {
        type: 'object',
        properties: { id: { type: 'string' }, score: { type: 'number' } },
      },
    }),
  )
  if ('problems' in withJsonScript) throw new Error(withJsonScript.problems.map((p) => p.message).join('\n'))

  const conn = connectorFromSpec(withJsonScript.spec)
  const ctx: ConnectorContext = {
    config: {},
    secrets: {},
    fetch: globalThis.fetch,
    dial: noDial,
    page: {
      navigate: async (url) => ({ url, status: 200 }),
      extract: async () => ({
        items: [],
        json: {
          props: {
            items: [
              { id: 'a', score: 8.6 },
              { id: 'b', score: 9.1 },
            ],
          },
        },
        next: null,
      }),
    },
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
  const [stream] = await conn.discover(ctx, { landed: [] })
  const records: unknown[] = []
  for await (const msg of conn.read(ctx, { stream: stream!, state: undefined })) {
    if (msg.type === 'records') records.push(...msg.records)
  }
  expect(records).toEqual([
    { id: 'a', score: 8.6 },
    { id: 'b', score: 9.1 },
  ])
})

test('a page stream refuses conflicting jsonScript + items or loadMore + scroll', () => {
  const conflictScroll = parseConnectorSpec(
    browserSpec({
      name: 'item',
      path: '/list',
      primaryKey: ['id'],
      page: {
        items: 'tr',
        fields: { id: 'td' },
        loadMore: { selector: 'button.more' },
        scroll: { maxScrolls: 3 },
      },
      schema: { type: 'object', properties: { id: { type: 'string' } } },
    }),
  )
  expect('problems' in conflictScroll && conflictScroll.problems.map((p) => p.path)).toEqual([
    ['streams', 0, 'page', 'scroll'],
  ])

  const conflictJson = parseConnectorSpec(
    browserSpec({
      name: 'item',
      path: '/list',
      primaryKey: ['id'],
      page: { items: 'tr', fields: { id: 'td' }, jsonScript: { selector: 'script#data' } },
      schema: { type: 'object', properties: { id: { type: 'string' } } },
    }),
  )
  expect('problems' in conflictJson && conflictJson.problems.map((p) => p.path)).toEqual([
    ['streams', 0, 'page', 'jsonScript'],
  ])
})

afterEach(() => setSystemTime())

test("each browser request after the start page waits the connector's pace", async () => {
  setSystemTime(new Date('2026-11-06T09:00:00Z'))
  const base = 'https://shop.example.com'
  const parsed = parseConnectorSpec({
    id: 'paced',
    name: 'Paced',
    transport: 'browser',
    browser: { startPage: `${base}/`, delayMs: 250, signedIn: { request: '/api/me' } },
    hosts: ['shop.example.com'],
    baseUrl: base,
    streams: [
      {
        name: 'invoice',
        path: '/api/invoices',
        records: 'invoices',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
        pagination: { type: 'page', param: 'page', size: 2 },
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  const connector = connectorFromSpec(parsed.spec)
  const seen: string[] = []
  const page: BrowserPage = {
    navigate: async (url) => {
      seen.push(`page ${new URL(url).pathname}`)
      return { url, status: 200 }
    },
    extract: async () => ({ items: [], next: null }),
  }
  const ctx: ConnectorContext = {
    config: {},
    secrets: {},
    fetch: (async (input: Request | string | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      seen.push(`request ${url.pathname}${url.search}`)
      if (url.pathname === '/api/me') return Response.json({ me: 'ada' })
      const p = Number(url.searchParams.get('page') ?? 1)
      return Response.json({ invoices: [{ id: 1 }, { id: 2 }, { id: 3 }].slice((p - 1) * 2, p * 2) })
    }) as typeof fetch,
    dial: noDial,
    page,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
    trace: (event: TraceEvent) => {
      if (event.type === 'wait') seen.push(`wait ${event.reason} ${event.ms}`)
    },
  }
  const [stream] = await connector.discover(ctx, { landed: [] })
  for await (const _ of connector.read(ctx, { stream: stream!, state: undefined })) continue
  expect(seen).toEqual([
    'page /',
    'wait pace 250',
    'request /api/me',
    'wait pace 250',
    'request /api/invoices?page=1',
    'wait pace 250',
    'request /api/invoices?page=2',
  ])
})

describe('site shape and row checks', () => {
  type StreamInput = ConnectorSpecInput['streams'][number]
  const specOf = (stream: Partial<StreamInput> = {}) => ({
    id: 'shop',
    name: 'Shop',
    hosts: ['shop.example.com'],
    baseUrl: 'https://shop.example.com',
    config: [],
    streams: [
      {
        name: 'orders',
        path: '/orders',
        records: 'orders',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' }, total: { type: 'string' } } },
        ...stream,
      },
    ],
  })
  const parsed = (stream: Partial<StreamInput> = {}) => {
    const result = parseConnectorSpec(specOf(stream))
    if ('problems' in result) throw new Error(result.problems.map((p) => p.message).join('\n'))
    return result.spec
  }
  const streamOf = (stream: Partial<StreamInput> = {}) => parsed(stream).streams[0]!
  const tested = { fields: { id: 'number', total: 'string' } }
  const reads = ['id', 'total']

  test("an HTTP connector's stream can't mark required columns: an API's records don't change shape the way a page does", () => {
    const result = parseConnectorSpec(specOf({ required: ['total'] }))

    expect('problems' in result ? result.problems.map((p) => p.message) : []).toEqual([
      'streams.orders: required is for a scraper\'s streams, so only a connector with transport "browser" has it',
    ])
  })

  test("an HTTP connector's record without its primary key's value is read, not failed as a changed site", async () => {
    const connector = connectorFromSpec(parsed())
    const ctx: ConnectorContext = {
      config: {},
      secrets: {},
      fetch: (async () => Response.json({ orders: [{ total: '12.00' }] })) as unknown as typeof fetch,
      dial: noDial,
      log: () => {},
      debug: () => {},
      signal: new AbortController().signal,
    }
    const [stream] = await connector.discover(ctx, { landed: [] })

    const messages = await Array.fromAsync(connector.read(ctx, { stream: stream!, state: undefined }))

    expect(messages[0]).toMatchObject({ type: 'records', records: [{ total: '12.00' }] })
  })

  test('a page with no records passes the shape check: it says nothing about their fields', () => {
    expect(() => requireShape(streamOf(), { orders: [] }, tested, reads)).not.toThrow()
  })

  test('a null where the test read a string passes the shape check: a value can be empty without the site changing', () => {
    const body = { orders: [{ id: 1, total: null }] }

    expect(() => requireShape(streamOf(), body, tested, reads)).not.toThrow()
  })

  test('only a stream that reads its records from a path is held to a shape: a records hook or columnar rows make records of their own', () => {
    const moved = { results: { orders: [] } }

    expect(() => requireShape(streamOf(), moved, tested, reads)).toThrow(RepairNeeded)
    const hook = streamOf({ records: '{{ response.results.orders }}' })
    expect(() => requireShape(hook, moved, tested, reads)).not.toThrow()
    const columnar = streamOf({ records: 'rows', columnar: {} })
    expect(() => requireShape(columnar, moved, tested, reads)).not.toThrow()
  })

  test('records with none of the paths the mapping reads record no shape, which would hold a response to nothing', () => {
    expect(recordedShape([{ name: 'Ada' }], { id: ['id'], total: ['total'] })).toBeNull()
    expect(recordedShape([{ id: 1, name: 'Ada' }], { id: ['id'], total: ['total'] })).toEqual({
      fields: { id: 'number' },
    })
  })

  test('a read that skipped a partition or a parent may rightly find no rows, where it found some before', () => {
    const read = { expected: { rows: 40 }, records: 0, full: true, skipped: false }

    expect(() => requireRows(streamOf(), read)).toThrow('it read no rows')
    expect(() => requireRows(streamOf(), { ...read, skipped: true })).not.toThrow()
  })
})
