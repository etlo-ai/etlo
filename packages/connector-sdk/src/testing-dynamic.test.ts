import { expect, test } from 'bun:test'
import { noDial, type ConnectorContext } from './connector.ts'
import { connectorFromSpec, parseConnectorSpec } from './declarative/interpreter.ts'
import { testConnector } from './testing.ts'

function context(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
  const ctx: ConnectorContext = {
    config: {},
    secrets: {},
    fetch: fetch as typeof globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
  return ctx
}

function dynamicTestConnector(spec: Record<string, unknown>) {
  const parsed = parseConnectorSpec({
    id: 'dyn',
    name: 'Dynamic',
    hosts: ['dyn.test'],
    baseUrl: 'https://dyn.test',
    ...spec,
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return connectorFromSpec(parsed.spec)
}

test('testConnector runs live discovery for schemaFrom and streamTemplates and reports discoveredStreams and discoveredColumns', async () => {
  const connector = dynamicTestConnector({
    streams: [
      {
        name: 'object_schema',
        hidden: true,
        path: '/schemas',
        records: 'results',
        schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      },
      {
        name: 'object_property',
        hidden: true,
        path: '/properties/{{ partition.object_id }}',
        records: 'results',
        schema: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' } } },
      },
    ],
    streamTemplates: [
      {
        id: 'custom_object',
        from: { type: 'stream', stream: 'object_schema' },
        defaultSelected: true,
        name: '{{ item.name }}',
        sourceId: '{{ item.id }}',
        path: '/objects/{{ item.id }}',
        records: 'results',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'string' } } },
        schemaFrom: {
          stream: 'object_property',
          partition: { object_id: '{{ item.id }}' },
          name: '{{ record.name }}',
          path: 'properties.{{ record.name }}',
          type: '{{ record.type }}',
          typeMap: { number: 'number', datetime: 'date-time' },
        },
      },
    ],
  })

  const ctx = context(async (url) => {
    const path = new URL(url).pathname
    if (path === '/schemas') {
      return Response.json({
        results: [
          { id: 'obj_1', name: 'Vehicles' },
          { id: 'obj_2', name: 'Warehouses' },
        ],
      })
    }
    if (path === '/properties/obj_1') {
      return Response.json({
        results: [
          { name: 'mileage', type: 'number' },
          { name: 'inspected_at', type: 'datetime' },
        ],
      })
    }
    if (path === '/properties/obj_2') {
      return Response.json({ results: [{ name: 'region', type: 'string' }] })
    }
    if (path === '/objects/obj_1') {
      return Response.json({
        results: [{ id: 'v1', properties: { mileage: 1200.5, inspected_at: '2026-05-01T10:00:00Z' } }],
      })
    }
    if (path === '/objects/obj_2') {
      return Response.json({ results: [{ id: 'w1', properties: { region: 'EU' } }] })
    }
    return new Response('not found', { status: 404 })
  })

  const result = await testConnector(connector, ctx)
  expect(result.ok).toBe(true)
  expect(result.discoveredStreams).toBe(2)
  expect(result.streams.map((s) => s.stream)).toEqual(['vehicle', 'warehouse'])
  expect(result.streams[0]!.discoveredColumns).toEqual({
    mileage: 'DOUBLE',
    inspected_at: 'TIMESTAMP',
  })
  expect(result.streams[0]!.evolvedColumns).toEqual({})
  expect(result.streams[1]!.discoveredColumns).toEqual({ region: 'VARCHAR' })
})

test('testConnector reports evolvedColumns and widening warnings for schemaDrift evolve streams', async () => {
  const connector = dynamicTestConnector({
    streams: [
      {
        name: 'event',
        path: '/events',
        primaryKey: ['id'],
        pagination: { type: 'page', param: 'page' },
        schemaDrift: 'evolve',
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })

  const pages: Record<string, unknown[]> = {
    '1': [{ id: 1, score: 10, day: '2026-01-01', meta: { a: 1 } }],
    '2': [{ id: 2, score: 10.5, day: '2026-01-02T12:00:00Z', meta: { a: 2 } }],
    '3': [{ id: 3, score: 'N/A', day: '2026-01-03T12:00:00Z', meta: { a: 3 } }],
  }
  const ctx = context(async (url) => Response.json(pages[new URL(url).searchParams.get('page') ?? '1'] ?? []))

  const result = await testConnector(connector, ctx)
  expect(result.ok).toBe(true)
  expect(result.discoveredStreams).toBe(1)
  const [event] = result.streams
  expect(event!.evolvedColumns).toEqual({
    score: 'VARCHAR',
    day: 'TIMESTAMP',
    meta: 'JSON',
  })
  expect(event!.discoveredColumns).toEqual({})
  expect(event!.unmappedFields).toEqual([])
  expect(event!.warnings).toContain('Evolved column "score" widened from BIGINT to DOUBLE.')
  expect(event!.warnings).toContain('Evolved column "score" widened from DOUBLE to VARCHAR.')
  expect(event!.warnings).toContain('Evolved column "day" widened from DATE to TIMESTAMP.')
})

test('testConnector surfaces clear actionable errors when a dynamic primaryKey or cursorField is missing', async () => {
  const missingSchemaFromKey = dynamicTestConnector({
    streams: [
      {
        name: 'contact_property',
        hidden: true,
        path: '/properties',
        records: 'results',
        schema: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' } } },
      },
      {
        name: 'contact',
        path: '/contacts',
        records: 'results',
        primaryKey: ['contact_id'],
        schema: { type: 'object', properties: {} },
        schemaFrom: { stream: 'contact_property', name: '{{ record.name }}', type: '{{ record.type }}' },
      },
    ],
  })
  const keyCtx = context(async () => Response.json({ results: [{ name: 'email', type: 'string' }] }))
  const keyResult = await testConnector(missingSchemaFromKey, keyCtx)
  expect(keyResult.ok).toBe(false)
  expect(keyResult.discoveredStreams).toBe(0)
  expect(keyResult.streams[0]!.error).toContain('primary key "contact_id"')
  expect(keyResult.streams[0]!.error).toContain('email')

  const missingSchemaFromCursor = dynamicTestConnector({
    streams: [
      {
        name: 'contact_property',
        hidden: true,
        path: '/properties',
        records: 'results',
        schema: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' } } },
      },
      {
        name: 'contact',
        path: '/contacts',
        records: 'results',
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at', param: 'since' },
        schema: { type: 'object', properties: { id: { type: 'string' } } },
        schemaFrom: { stream: 'contact_property', name: '{{ record.name }}', type: '{{ record.type }}' },
      },
    ],
  })
  const cursorCtx = context(async () => Response.json({ results: [{ name: 'email', type: 'string' }] }))
  const cursorResult = await testConnector(missingSchemaFromCursor, cursorCtx)
  expect(cursorResult.ok).toBe(false)
  expect(cursorResult.streams[0]!.error).toContain('incremental.cursorField "updated_at"')
  expect(cursorResult.streams[0]!.error).toContain('not in the discovered or declared schema')

  const missingEvolvedKey = dynamicTestConnector({
    streams: [
      {
        name: 'event',
        path: '/events',
        primaryKey: ['event_id'],
        schemaDrift: 'evolve',
        schema: { type: 'object', properties: {} },
      },
    ],
  })
  const evolveKeyCtx = context(async () => Response.json([{ name: 'click', count: 1 }]))
  const evolveKeyResult = await testConnector(missingEvolvedKey, evolveKeyCtx)
  expect(evolveKeyResult.ok).toBe(false)
  expect(evolveKeyResult.streams[0]!.error).toContain('Primary key "event_id"')
  expect(evolveKeyResult.streams[0]!.error).toContain('name, count')

  const missingEvolvedCursor = dynamicTestConnector({
    streams: [
      {
        name: 'event',
        path: '/events',
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at', param: 'since' },
        schemaDrift: 'evolve',
        schema: { type: 'object', properties: {} },
      },
    ],
  })
  const evolveCursorCtx = context(async () => Response.json([{ id: 1, name: 'click' }]))
  const evolveCursorResult = await testConnector(missingEvolvedCursor, evolveCursorCtx)
  expect(evolveCursorResult.ok).toBe(false)
  expect(evolveCursorResult.streams[0]!.error).toContain('Incremental cursorField "updated_at"')
  expect(evolveCursorResult.streams[0]!.error).toContain('id, name')
})
