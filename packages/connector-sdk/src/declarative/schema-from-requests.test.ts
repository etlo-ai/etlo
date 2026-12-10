import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { noDial, type ConnectorContext } from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec, type HttpConnectorSpecInput } from './interpreter.ts'
import { plannedRequests } from './planned-requests.ts'

interface SeenRequest {
  method: string
  path: string
  search: string
  headers: Record<string, string>
  body: unknown
}

let server: ReturnType<typeof Bun.serve>
let base: string
let seen: SeenRequest[] = []

const METADATA = [
  { name: 'email', type: 'string' },
  { name: 'Deal Score', type: 'number' },
  { name: 'created_at', type: 'datetime' },
]

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = request.method === 'POST' ? await request.json() : undefined
      seen.push({
        method: request.method,
        path: url.pathname,
        search: url.search,
        headers: Object.fromEntries(request.headers),
        body,
      })
      if (url.pathname === '/properties') return Response.json({ results: METADATA })
      return Response.json({
        results: [
          {
            id: 1,
            properties: {
              email: 'ada@example.com',
              'Deal Score': 99.5,
              created_at: '2026-06-01T10:00:00Z',
            },
          },
        ],
      })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

function makeCtx(): ConnectorContext {
  return {
    config: {},
    secrets: {},
    fetch: globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
}

function connectorFor(input: HttpConnectorSpecInput, scripts: Record<string, string> = {}) {
  const parsed = parseConnectorSpec(input, scripts)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return { spec: parsed.spec, connector: connectorFromSpec(parsed.spec, scripts) }
}

const PROPERTY_STREAM = {
  name: 'contact_property',
  hidden: true,
  path: '/properties',
  records: 'results',
  schema: { type: 'object' as const, properties: { name: { type: 'string' as const } } },
}

const SCHEMA_FROM = {
  stream: 'contact_property',
  name: '{{ record.name }}',
  path: 'properties.{{ record.name }}',
  type: '{{ record.type }}',
  typeMap: { datetime: 'date-time' as const, number: 'number' as const },
}

describe('discovered.fields in requests and stream scripts', () => {
  test('exposes discovered.fields to path, params, and headers, and supports check()', async () => {
    seen = []
    const { connector } = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'contact',
          path: '/objects/{{ $count(discovered.fields) }}/contacts',
          params: { properties: "{{ $join(discovered.fields.source, ',') }}" },
          headers: { 'x-columns': "{{ $join(discovered.fields.column, ',') }}" },
          records: 'results',
          primaryKey: ['id'],
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              email: { type: 'string' },
            },
          },
          fields: { email: 'properties.email' },
          schemaFrom: SCHEMA_FROM,
        },
        PROPERTY_STREAM,
      ],
    })

    const ctx = makeCtx()
    const [contact] = await connector.discover(ctx, { landed: [] })
    const rows: Record<string, unknown>[] = []
    for await (const msg of connector.read(ctx, { stream: contact!, state: undefined })) {
      if (msg.type === 'records') rows.push(...msg.records)
    }

    expect(seen).toHaveLength(2)
    expect(seen[1]!.path).toBe('/objects/3/contacts')
    expect(seen[1]!.search).toBe('?properties=email%2CDeal+Score%2Ccreated_at')
    expect(seen[1]!.headers['x-columns']).toBe('email,deal_score,created_at')
    expect(rows).toEqual([
      {
        id: 1,
        email: 'ada@example.com',
        deal_score: 99.5,
        created_at: '2026-06-01T10:00:00.000000Z',
      },
    ])

    seen = []
    await connector.check?.(makeCtx())
    expect(seen.map((req) => req.path)).toEqual(['/properties', '/objects/3/contacts'])
  })

  test('exposes discovered.fields to POST request body templates', async () => {
    seen = []
    const { spec, connector } = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        PROPERTY_STREAM,
        {
          name: 'contact',
          method: 'POST',
          path: '/search',
          body: {
            properties: '{{ [discovered.fields.source] }}',
            numeric: "{{ [discovered.fields[type = 'DOUBLE'].column] }}",
          },
          records: 'results',
          schema: { type: 'object', properties: {} },
          schemaFrom: SCHEMA_FROM,
        },
      ],
    })

    const ctx = makeCtx()
    const [contact] = await connector.discover(ctx, { landed: [] })
    for await (const _ of connector.read(ctx, { stream: contact!, state: undefined })) {
    }

    expect(seen[1]!.method).toBe('POST')
    expect(seen[1]!.body).toEqual({
      properties: ['email', 'Deal Score', 'created_at'],
      numeric: ['deal_score'],
    })

    const planned = await plannedRequests(spec, {})
    expect(planned.find((entry) => entry.stream === 'contact')).not.toHaveProperty('error')
  })

  test('hands discovered.fields to stream scripts', async () => {
    seen = []
    const script = [
      'export default async function* read({ request, discovered }) {',
      "  const names = discovered.fields.map((f) => f.source).join(',')",
      "  const types = discovered.fields.map((f) => `${f.column}:${f.type}`).join(',')",
      "  const res = await request('GET', '/contacts', { params: { properties: names }, headers: { 'x-types': types } })",
      '  yield res.body',
      '}',
    ].join('\n')
    const { connector } = connectorFor(
      {
        id: 'crm',
        name: 'CRM',
        hosts: ['127.0.0.1'],
        baseUrl: base,
        streams: [
          PROPERTY_STREAM,
          {
            name: 'contact',
            script: 'contact.js',
            records: 'results',
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
            schemaFrom: SCHEMA_FROM,
          },
        ],
      },
      { 'contact.js': script },
    )

    const ctx = makeCtx()
    const [contact] = await connector.discover(ctx, { landed: [] })
    const rows: Record<string, unknown>[] = []
    for await (const msg of connector.read(ctx, { stream: contact!, state: undefined })) {
      if (msg.type === 'records') rows.push(...msg.records)
    }

    expect(seen[1]!.search).toBe('?properties=email%2CDeal+Score%2Ccreated_at')
    expect(seen[1]!.headers['x-types']).toBe('email:VARCHAR,deal_score:DOUBLE,created_at:TIMESTAMP')
    expect(rows).toEqual([
      {
        id: 1,
        email: 'ada@example.com',
        deal_score: 99.5,
        created_at: '2026-06-01T10:00:00.000000Z',
      },
    ])
  })
})
