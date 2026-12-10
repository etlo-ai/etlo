import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { noDial, type ConnectorContext, type LandedNames } from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec, type HttpConnectorSpecInput } from './interpreter.ts'

let server: ReturnType<typeof Bun.serve>
let base: string
let hits: string[] = []
let metadataPayload: Record<string, unknown>[] = []
let recordsPayload: Record<string, unknown>[] = []

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      hits.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/properties/contacts') {
        return Response.json({ results: metadataPayload })
      }
      if (url.pathname.startsWith('/properties/')) {
        const object = url.pathname.slice('/properties/'.length)
        return Response.json({
          results: metadataPayload.filter((item) => item.object === object),
        })
      }
      if (
        url.pathname === '/objects/contacts' ||
        url.pathname === '/objects/leads' ||
        url.pathname === '/report'
      ) {
        return Response.json({ results: recordsPayload })
      }
      return new Response('not found', { status: 404 })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

function makeCtx(
  config: Record<string, unknown> = {},
  secrets: Record<string, string> = { token: 'SECRETTOKEN99' },
  logs: string[] = [],
): ConnectorContext {
  return {
    config,
    secrets,
    fetch: globalThis.fetch,
    dial: noDial,
    log: (message) => logs.push(message),
    debug: () => {},
    signal: new AbortController().signal,
  }
}

function connectorFor(input: HttpConnectorSpecInput) {
  const parsed = parseConnectorSpec(input)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return connectorFromSpec(parsed.spec)
}

async function readAll(
  connector: ReturnType<typeof connectorFromSpec>,
  ctx: ConnectorContext,
  stream: Awaited<ReturnType<typeof connector.discover>>[number],
) {
  const rows: Record<string, unknown>[] = []
  for await (const message of connector.read(ctx, { stream, state: undefined })) {
    if (message.type === 'records') rows.push(...message.records)
  }
  return rows
}

describe('schemaFrom discovery', () => {
  test('discovers columns from a hidden metadata stream, merges onto static properties, and reads mapped records', async () => {
    hits = []
    metadataPayload = [
      { name: 'id', type: 'string', label: 'Ignored by static' },
      { name: 'Favorite Color', type: 'enumeration', label: 'Preferred color' },
      { name: 'deal_score', type: 'number', label: 'Lead score' },
      { name: 'last_seen', type: 'datetime', label: 'Last seen at' },
      { name: 'mystery', type: 'unknown_kind', label: 'Falls back to default' },
    ]
    recordsPayload = [
      {
        id: 7,
        properties: {
          'Favorite Color': 'teal',
          deal_score: '42.5',
          last_seen: '2026-05-01T12:00:00Z',
          mystery: 'abc',
        },
      },
    ]

    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      streams: [
        {
          name: 'contact_property',
          hidden: true,
          path: '/properties/contacts',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/objects/contacts',
          records: 'results',
          primaryKey: ['id'],
          schemaDrift: 'keep',
          schema: {
            type: 'object',
            properties: { id: { type: 'integer', description: 'Static primary key' } },
          },
          schemaFrom: {
            stream: 'contact_property',
            name: '{{ record.name }}',
            path: 'properties.{{ record.name }}',
            type: '{{ record.type }}',
            typeMap: {
              datetime: 'date-time',
              number: { type: 'number' },
              enumeration: 'string',
            },
            defaultType: 'string',
            description: '{{ record.label }}',
          },
        },
      ],
    })

    const ctx = makeCtx()
    const [contact] = await connector.discover(ctx, { landed: [] })
    expect(contact).toBeDefined()
    expect(contact!.onShapeChange).toBe('read-again')
    expect(contact!.columns).toEqual({
      id: 'BIGINT',
      favorite_color: 'VARCHAR',
      deal_score: 'DOUBLE',
      last_seen: 'TIMESTAMP',
      mystery: 'VARCHAR',
      extra: 'JSON',
    })
    expect(contact!.jsonSchema?.properties.favorite_color?.description).toBe('Preferred color')
    expect(contact!.jsonSchema?.properties.id?.description).toBe('Static primary key')
    expect(contact!.sourceNames).toEqual({
      stream: 'contact',
      columnSources: {
        favorite_color: 'Favorite Color',
        deal_score: 'deal_score',
        last_seen: 'last_seen',
        mystery: 'mystery',
      },
    })

    const rows = await readAll(connector, ctx, contact!)
    expect(rows).toEqual([
      {
        id: 7,
        favorite_color: 'teal',
        deal_score: 42.5,
        last_seen: '2026-05-01T12:00:00.000000Z',
        mystery: 'abc',
        extra: null,
      },
    ])
    expect(hits).toEqual(['/properties/contacts', '/objects/contacts'])
  })

  test('caches a shared metadata stream once per run and separates cached entries by schemaFrom.partition', async () => {
    hits = []
    metadataPayload = [
      { object: 'shared', name: 'tier', type: 'string' },
      { object: 'deals', name: 'amount', type: 'number' },
    ]
    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'object_property',
          hidden: true,
          path: '/properties/{{ partition.object }}',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/objects/contacts',
          records: 'results',
          schema: { type: 'object', properties: {} },
          schemaFrom: {
            stream: 'object_property',
            partition: { object: 'shared' },
            name: '{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
        {
          name: 'lead',
          path: '/objects/leads',
          records: 'results',
          schema: { type: 'object', properties: {} },
          schemaFrom: {
            stream: 'object_property',
            partition: { object: 'shared' },
            name: '{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
        {
          name: 'deal',
          path: '/objects/contacts',
          records: 'results',
          schema: { type: 'object', properties: {} },
          schemaFrom: {
            stream: 'object_property',
            partition: { object: 'deals' },
            name: '{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
      ],
    })

    const streams = await connector.discover(makeCtx(), { landed: [] })
    expect(streams.map((s) => ({ name: s.name, cols: Object.keys(s.columns) }))).toEqual([
      { name: 'contact', cols: ['tier'] },
      { name: 'lead', cols: ['tier'] },
      { name: 'deal', cols: ['amount'] },
    ])
    expect(hits).toEqual(['/properties/shared', '/properties/deals'])
  })

  test('builds discovered columns from a config expression without any HTTP request', async () => {
    hits = []
    recordsPayload = [{ day: '2026-05-01', clicks: 120, spend: 45.5 }]
    const connector = connectorFor({
      id: 'adjust',
      name: 'Adjust',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      config: [{ key: 'metrics', label: 'Metrics', type: 'list', required: true }],
      streams: [
        {
          name: 'report',
          path: '/report',
          records: 'results',
          schema: { type: 'object', properties: { day: { type: 'string', format: 'date' } } },
          schemaFrom: {
            from: '{{ config.metrics }}',
            name: '{{ record }}',
            type: 'number',
          },
        },
      ],
    })

    const ctx = makeCtx({ metrics: ['clicks', 'spend'] })
    const [report] = await connector.discover(ctx, { landed: [] })
    expect(hits).toEqual([])
    expect(report!.columns).toEqual({
      day: 'DATE',
      clicks: 'DOUBLE',
      spend: 'DOUBLE',
    })
    const rows = await readAll(connector, ctx, report!)
    expect(rows).toEqual([{ day: '2026-05-01', clicks: 120, spend: 45.5 }])
  })

  test('pins landed column names across syncs, suffixes collisions with log notes, and refuses secret names', async () => {
    hits = []
    metadataPayload = [
      { name: 'Q1 Sales!', type: 'number' },
      { name: 'Q1 Sales?', type: 'number' },
      { name: '2faEnabled', type: 'boolean' },
    ]
    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      streams: [
        {
          name: 'contact_property',
          hidden: true,
          path: '/properties/contacts',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/objects/contacts',
          records: 'results',
          schema: { type: 'object', properties: {} },
          schemaFrom: {
            stream: 'contact_property',
            name: '{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
      ],
    })

    const logs: string[] = []
    const [first] = await connector.discover(makeCtx({}, { token: 'SECRETTOKEN99' }, logs), { landed: [] })
    expect(first!.columns).toEqual({
      q1_sales: 'DOUBLE',
      q1_sales_2: 'DOUBLE',
      _2fa_enabled: 'BOOLEAN',
    })
    expect(logs).toEqual([
      'Columns Q1 Sales! and Q1 Sales? of streams.contact would both land as q1_sales, so Q1 Sales? lands as q1_sales_2',
    ])

    const landed: LandedNames[] = [
      {
        name: 'contact',
        source: 'contact',
        columns: [
          { name: 'q1_sales', source: 'Q1 Sales!' },
          { name: 'q1_sales_2', source: 'Q1 Sales?' },
          { name: '_2fa_enabled', source: '2faEnabled' },
        ],
      },
    ]
    metadataPayload = [
      { name: 'Q1 Sales?', type: 'number' },
      { name: 'Q1 Sales*', type: 'number' },
    ]
    const [second] = await connector.discover(makeCtx({}, { token: 'SECRETTOKEN99' }), { landed })
    expect(second!.columns).toEqual({
      q1_sales_2: 'DOUBLE',
      q1_sales_3: 'DOUBLE',
    })

    metadataPayload = [{ name: 'col_SECRETTOKEN99', type: 'string' }]
    await expect(connector.discover(makeCtx({}, { token: 'SECRETTOKEN99' }), { landed: [] })).rejects.toThrow(
      /col_\*\*\*/,
    )

    metadataPayload = [{ name: 'col_secrettoken99', type: 'string' }]
    await expect(connector.discover(makeCtx({}, { token: 'SECRETTOKEN99' }), { landed: [] })).rejects.toThrow(
      /secret value/,
    )
  })

  test('validates deferred primaryKey, cursorField, and fields at discover time', async () => {
    metadataPayload = [{ name: 'updated_at', type: 'string' }]
    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'contact_property',
          hidden: true,
          path: '/properties/contacts',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/objects/contacts',
          records: 'results',
          primaryKey: ['id'],
          incremental: { cursorField: 'updated_at', param: 'since' },
          schema: { type: 'object', properties: {} },
          schemaFrom: {
            stream: 'contact_property',
            name: '{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
      ],
    })

    await expect(connector.discover(makeCtx(), { landed: [] })).rejects.toThrow(/primary key "id"/)

    metadataPayload = [
      { name: 'id', type: 'integer' },
      { name: 'updated_at', type: 'string' },
    ]
    await expect(connector.discover(makeCtx(), { landed: [] })).rejects.toThrow(/cursorField/)
  })

  test('resolves schemaFrom on demand when read() runs on a fresh context without prior discover()', async () => {
    hits = []
    metadataPayload = [
      { name: 'Q1 Sales!', type: 'number' },
      { name: 'Q1 Sales?', type: 'number' },
    ]
    recordsPayload = [{ 'Q1 Sales!': 10, 'Q1 Sales?': 20 }]
    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'contact_property',
          hidden: true,
          path: '/properties/contacts',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/objects/contacts',
          records: 'results',
          schema: { type: 'object', properties: {} },
          schemaFrom: {
            stream: 'contact_property',
            name: '{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
      ],
    })

    const [discovered] = await connector.discover(makeCtx(), { landed: [] })
    metadataPayload = [{ name: 'Q1 Sales?', type: 'number' }]
    recordsPayload = [{ 'Q1 Sales?': 25 }]
    const rows = await readAll(connector, makeCtx(), discovered!)
    expect(rows).toEqual([{ q1_sales_2: 25 }])
  })

  test('does not let a previously landed pin override a newly added static column', async () => {
    hits = []
    metadataPayload = [
      { name: 'foo', type: 'string' },
      { name: 'Foo!', type: 'number' },
    ]
    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'contact_property',
          hidden: true,
          path: '/properties/contacts',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/objects/contacts',
          records: 'results',
          schema: {
            type: 'object',
            properties: {
              foo: { type: 'integer', description: 'Declared static foo' },
            },
          },
          schemaFrom: {
            stream: 'contact_property',
            name: '{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
      ],
    })

    const landed: LandedNames[] = [
      {
        name: 'contact',
        source: 'contact',
        columns: [{ name: 'foo', source: 'Foo!' }],
      },
    ]
    const [contact] = await connector.discover(makeCtx(), { landed })
    expect(contact!.columns).toEqual({
      foo: 'BIGINT',
      foo_2: 'DOUBLE',
    })
    expect(contact!.jsonSchema?.properties.foo?.description).toBe('Declared static foo')
    expect(contact!.sourceNames?.columnSources).toEqual({
      foo_2: 'Foo!',
    })
  })

  test('does not drop a punctuation-differing metadata field when a static column shares its normalized name', async () => {
    hits = []
    metadataPayload = [{ name: 'Foo!', type: 'number' }]
    recordsPayload = [{ foo: 1, 'Foo!': 2.5 }]
    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'contact_property',
          hidden: true,
          path: '/properties/contacts',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/objects/contacts',
          records: 'results',
          schema: {
            type: 'object',
            properties: {
              foo: { type: 'integer', description: 'Declared static foo' },
            },
          },
          schemaFrom: {
            stream: 'contact_property',
            name: '{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
      ],
    })

    const ctx = makeCtx()
    const [contact] = await connector.discover(ctx, { landed: [] })
    expect(contact!.columns).toEqual({ foo: 'BIGINT', foo_2: 'DOUBLE' })

    const records: Record<string, unknown>[] = []
    for await (const msg of connector.read(ctx, { stream: contact!, state: undefined })) {
      if (msg.type === 'records') records.push(...msg.records)
    }
    expect(records).toEqual([{ foo: 1, foo_2: 2.5 }])
  })

  test('does not drop a dynamic field whose name matches a static fields path when schemaFrom.path points elsewhere', async () => {
    hits = []
    metadataPayload = [{ name: 'legacy.id', type: 'string' }]
    recordsPayload = [{ legacy: { id: 'old-1' }, current: { 'legacy.id': 'new-2' } }]
    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'contact_property',
          hidden: true,
          path: '/properties/contacts',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/objects/contacts',
          records: 'results',
          fields: { customer_id: 'legacy.id' },
          schema: {
            type: 'object',
            properties: {
              customer_id: { type: 'string' },
            },
          },
          schemaFrom: {
            stream: 'contact_property',
            name: '{{ record.name }}',
            path: 'current.{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
      ],
    })

    const ctx = makeCtx()
    const [contact] = await connector.discover(ctx, { landed: [] })
    expect(contact!.columns).toEqual({ customer_id: 'VARCHAR', legacy_id: 'VARCHAR' })
  })
})
