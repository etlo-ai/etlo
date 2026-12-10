import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  noDial,
  type ColumnType,
  type Connector,
  type ConnectorContext,
  type ReadMessage,
  type TraceEvent,
} from '../connector.ts'
import { testConnector } from '../testing.ts'
import { connectorFromSpec, parseConnectorSpec, type ConnectorSpecInput } from './interpreter.ts'
import { inferColumnType, MAX_EVOLVED_COLUMNS, widenColumnType } from './schema-evolve.ts'

function baseSpec(stream: ConnectorSpecInput['streams'][number]): ConnectorSpecInput {
  return {
    id: 'evolve_test',
    name: 'Evolve Test',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    streams: [stream],
  }
}

describe('schemaDrift: evolve static validation', () => {
  test('allows empty schema.properties and dynamic primaryKey/cursorField when schemaDrift is evolve', () => {
    const parsed = parseConnectorSpec(
      baseSpec({
        name: 'event',
        path: '/events',
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at', param: 'since', order: 'asc' },
        schemaDrift: 'evolve',
        schema: { type: 'object', properties: {} },
      }),
    )
    expect('problems' in parsed).toBe(false)
  })

  test('still rejects empty schema.properties when schemaDrift is not evolve', () => {
    for (const rule of [undefined, 'drop', 'keep', 'fail'] as const) {
      const parsed = parseConnectorSpec(
        baseSpec({
          name: 'event',
          path: '/events',
          ...(rule ? { schemaDrift: rule } : {}),
          schema: { type: 'object', properties: {} },
        }),
      )
      expect('problems' in parsed).toBe(true)
    }
  })

  test('still validates declared cursorField type under schemaDrift evolve', () => {
    const parsed = parseConnectorSpec(
      baseSpec({
        name: 'event',
        path: '/events',
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at', param: 'since', order: 'asc' },
        schemaDrift: 'evolve',
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, updated_at: { type: 'string' } },
        },
      }),
    )
    expect('problems' in parsed).toBe(true)
  })
})

describe('evolved column inference and widening lattice', () => {
  test('infers ColumnType from first non-null value and defers null/undefined', () => {
    expect(inferColumnType(null)).toBeNull()
    expect(inferColumnType(undefined)).toBeNull()
    expect(inferColumnType(true)).toBe('BOOLEAN')
    expect(inferColumnType(42)).toBe('BIGINT')
    expect(inferColumnType(-7)).toBe('BIGINT')
    expect(inferColumnType(3.14)).toBe('DOUBLE')
    expect(inferColumnType('2026-01-15')).toBe('DATE')
    expect(inferColumnType('2026-01-15T10:30:00Z')).toBe('TIMESTAMP')
    expect(inferColumnType('2026-01-15T10:30:00.123+02:00')).toBe('TIMESTAMP')
    expect(inferColumnType('2026-02-30')).toBe('VARCHAR')
    expect(inferColumnType('hello')).toBe('VARCHAR')
    expect(inferColumnType('')).toBe('VARCHAR')
    expect(inferColumnType({ nested: 1 })).toBe('JSON')
    expect(inferColumnType([1, 2, 3])).toBe('JSON')
  })

  test('widens along the safe lattice symmetrically', () => {
    expect(widenColumnType('BIGINT', 'BIGINT')).toBe('BIGINT')
    expect(widenColumnType('BIGINT', 'DOUBLE')).toBe('DOUBLE')
    expect(widenColumnType('DOUBLE', 'BIGINT')).toBe('DOUBLE')
    expect(widenColumnType('DOUBLE', 'VARCHAR')).toBe('VARCHAR')
    expect(widenColumnType('BIGINT', 'VARCHAR')).toBe('VARCHAR')
    expect(widenColumnType('DATE', 'TIMESTAMP')).toBe('TIMESTAMP')
    expect(widenColumnType('TIMESTAMP', 'DATE')).toBe('TIMESTAMP')
    expect(widenColumnType('DATE', 'VARCHAR')).toBe('VARCHAR')
    expect(widenColumnType('TIMESTAMP', 'VARCHAR')).toBe('VARCHAR')
    expect(widenColumnType('BOOLEAN', 'VARCHAR')).toBe('VARCHAR')
    expect(widenColumnType('BIGINT', 'BOOLEAN')).toBe('VARCHAR')
    expect(widenColumnType('BIGINT', 'DATE')).toBe('VARCHAR')
    expect(widenColumnType('BOOLEAN', 'TIMESTAMP')).toBe('VARCHAR')
    expect(widenColumnType('BIGINT', 'JSON')).toBe('JSON')
    expect(widenColumnType('JSON', 'BIGINT')).toBe('JSON')
    expect(widenColumnType('VARCHAR', 'JSON')).toBe('JSON')
    expect(widenColumnType('DATE', 'JSON')).toBe('JSON')
    expect(widenColumnType('BOOLEAN', 'JSON')).toBe('JSON')
  })
})

describe('declarative read() under schemaDrift: evolve', () => {
  type Handler = (url: URL) => Response
  let handler: Handler = () => Response.json([])
  let server: ReturnType<typeof Bun.serve>
  let base: string

  beforeAll(() => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => handler(new URL(request.url)),
    })
    base = `http://127.0.0.1:${server.port}`
  })

  afterAll(() => server.stop(true))

  function build(stream: ConnectorSpecInput['streams'][number], config: ConnectorSpecInput['config'] = []) {
    const parsed = parseConnectorSpec({
      id: 'evolving',
      name: 'Evolving',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      config,
      streams: [stream],
    })
    if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
    return connectorFromSpec(parsed.spec)
  }

  async function readAll(
    connector: Connector,
    options: {
      secrets?: Record<string, string>
      evolvedColumns?: Record<string, ColumnType>
      evolvedColumnSources?: Record<string, string>
    } = {},
  ) {
    const logged: string[] = []
    const traced: TraceEvent[] = []
    const ctx: ConnectorContext = {
      config: {},
      secrets: options.secrets ?? {},
      fetch: globalThis.fetch,
      dial: noDial,
      log: (line) => logged.push(line),
      debug: () => {},
      signal: new AbortController().signal,
      trace: (event) => traced.push(event),
    }
    const [stream] = await connector.discover(ctx, { landed: [] })
    const messages: ReadMessage[] = []
    let error: unknown = null
    try {
      for await (const message of connector.read(ctx, {
        stream: stream!,
        state: undefined,
        ...(options.evolvedColumns ? { evolvedColumns: options.evolvedColumns } : {}),
        ...(options.evolvedColumnSources ? { evolvedColumnSources: options.evolvedColumnSources } : {}),
      })) {
        messages.push(message)
      }
    } catch (caught) {
      error = caught
    }
    return { stream: stream!, messages, logged, traced, error, ctx }
  }

  test('defers null/undefined fields, infers types on first non-null value, and emits schema before records', async () => {
    const pages: Record<string, unknown[]> = {
      '1': [{ id: 1, flag: null, count: 10, day: '2026-01-15', tags: ['a', 'b'], meta: { k: 1 } }],
      '2': [{ id: 2, flag: true, ratio: 2.5, created: '2026-01-15T10:30:00Z', note: 'ok' }],
    }
    handler = (url) => Response.json(pages[url.searchParams.get('page') ?? '1'] ?? [])
    const connector = build({
      name: 'event',
      path: '/events',
      primaryKey: ['id'],
      pagination: { type: 'page', param: 'page' },
      schemaDrift: 'evolve',
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    })

    const { messages, error } = await readAll(connector)
    expect(error).toBeNull()
    expect(messages).toEqual([
      {
        type: 'schema',
        addColumns: { count: 'BIGINT', day: 'DATE', tags: 'JSON', meta: 'JSON' },
        columnSources: { count: 'count', day: 'day', tags: 'tags', meta: 'meta' },
      },
      {
        type: 'records',
        records: [{ id: 1, count: 10, day: '2026-01-15', tags: ['a', 'b'], meta: { k: 1 } }],
      },
      {
        type: 'schema',
        addColumns: { flag: 'BOOLEAN', ratio: 'DOUBLE', created: 'TIMESTAMP', note: 'VARCHAR' },
        columnSources: { flag: 'flag', ratio: 'ratio', created: 'created', note: 'note' },
      },
      {
        type: 'records',
        records: [{ id: 2, flag: true, ratio: 2.5, created: '2026-01-15T10:30:00Z', note: 'ok' }],
      },
      { type: 'records', records: [] },
    ])
  })

  test('widens evolved columns across pages while keeping declared columns strictly typed as misfits', async () => {
    const pages: Record<string, unknown[]> = {
      '1': [{ id: 1, points: 3, score: 10, when: '2026-01-01', active: true, payload: 1 }],
      '2': [
        {
          id: 2,
          points: 'lots',
          score: 10.5,
          when: '2026-01-02T12:00:00Z',
          active: 'yes',
          payload: { a: 1 },
        },
      ],
      '3': [{ id: 3, points: 5, score: 'N/A', when: 'tbd', active: false, payload: 'text' }],
    }
    handler = (url) => Response.json(pages[url.searchParams.get('page') ?? '1'] ?? [])
    const connector = build({
      name: 'ticket',
      path: '/tickets',
      primaryKey: ['id'],
      pagination: { type: 'page', param: 'page' },
      schemaDrift: 'evolve',
      schema: {
        type: 'object',
        properties: { id: { type: 'integer' }, points: { type: 'integer' } },
      },
    })

    const { messages, error } = await readAll(connector)
    expect(error).toBeNull()
    const schemaMessages = messages.filter((m) => m.type === 'schema')
    expect(schemaMessages).toEqual([
      {
        type: 'schema',
        addColumns: { score: 'BIGINT', when: 'DATE', active: 'BOOLEAN', payload: 'BIGINT' },
        columnSources: { score: 'score', when: 'when', active: 'active', payload: 'payload' },
      },
      {
        type: 'schema',
        widenColumns: { score: 'DOUBLE', when: 'TIMESTAMP', active: 'VARCHAR', payload: 'JSON' },
      },
      {
        type: 'schema',
        widenColumns: { score: 'VARCHAR', when: 'VARCHAR' },
      },
    ])
    const recordPages = messages.filter((m) => m.type === 'records').map((m) => m.records)
    expect(recordPages[1]).toEqual([
      {
        id: 2,
        points: null,
        score: 10.5,
        when: '2026-01-02T12:00:00Z',
        active: 'yes',
        payload: { a: 1 },
        _sync_errors: [{ column: 'points', value: 'lots', error: 'BIGINT: not a number' }],
      },
    ])
  })

  test('normalizes evolved field names, resolves collisions deterministically, and never collides with declared columns', async () => {
    handler = (url) =>
      Response.json(
        url.searchParams.get('page') === '1'
          ? [{ id: 1, 'Q1 Sales!': 100, 'Q1 Sales?': 200, ID: 'shadow' }]
          : [],
      )
    const connector = build({
      name: 'sheet',
      path: '/sheet',
      primaryKey: ['id'],
      pagination: { type: 'page', param: 'page' },
      schemaDrift: 'evolve',
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    })

    const { messages, error } = await readAll(connector)
    expect(error).toBeNull()
    expect(messages[0]).toEqual({
      type: 'schema',
      addColumns: { q1_sales: 'BIGINT', q1_sales_2: 'BIGINT', id_2: 'VARCHAR' },
      columnSources: { q1_sales: 'Q1 Sales!', q1_sales_2: 'Q1 Sales?', id_2: 'ID' },
    })
    expect(messages[1]).toEqual({
      type: 'records',
      records: [{ id: 1, q1_sales: 100, q1_sales_2: 200, id_2: 'shadow' }],
    })
  })

  test('caps evolved columns at 500 and routes overflow into _extra with a single warning', async () => {
    const first: Record<string, unknown> = { id: 1 }
    for (let i = 1; i <= MAX_EVOLVED_COLUMNS + 3; i++) first[`f_${i}`] = i
    const second: Record<string, unknown> = { id: 2, f_501: 999, f_504: 'more' }
    const pages: Record<string, unknown[]> = { '1': [first], '2': [second] }
    handler = (url) => Response.json(pages[url.searchParams.get('page') ?? '1'] ?? [])
    const connector = build({
      name: 'wide',
      path: '/wide',
      primaryKey: ['id'],
      pagination: { type: 'page', param: 'page' },
      schemaDrift: 'evolve',
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    })

    const { messages, logged, error } = await readAll(connector)
    expect(error).toBeNull()
    const schemas = messages.filter((m) => m.type === 'schema')
    expect(schemas).toHaveLength(1)
    const added = Object.keys(schemas[0]!.addColumns ?? {})
    expect(added).toHaveLength(MAX_EVOLVED_COLUMNS + 1)
    expect(added).toContain('_extra')
    expect(schemas[0]!.addColumns!._extra).toBe('JSON')
    const recordPages = messages.filter((m) => m.type === 'records').map((m) => m.records)
    expect(recordPages[0]![0]!._extra).toEqual({ f_501: 501, f_502: 502, f_503: 503 })
    expect(recordPages[1]![0]!._extra).toEqual({ f_501: 999, f_504: 'more' })
    const capLogs = logged.filter((line) => line.includes('500') && line.includes('_extra'))
    expect(capLogs).toHaveLength(1)
  })

  test('refuses an evolved field name containing a source secret value without leaking it', async () => {
    const secret = 'SUPERSECRETKEY123'
    handler = () => Response.json([{ id: 1, [`token_${secret}`]: 'oops' }])
    const connector = build(
      {
        name: 'item',
        path: '/items',
        primaryKey: ['id'],
        schemaDrift: 'evolve',
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
      [{ key: 'key', label: 'Key', type: 'secret', required: true }],
    )

    const { error, messages } = await readAll(connector, { secrets: { key: secret } })
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toContain('secret')
    expect(message).not.toContain(secret)
    expect(messages).toEqual([])
  })

  test('supports empty schema.properties with dynamic primaryKey and incremental cursorField, rejecting bad cursor types', async () => {
    handler = (url) =>
      Response.json(
        url.searchParams.get('page') === '1'
          ? [
              { id: 1, updated_at: '2026-01-01T00:00:00Z', title: 'First' },
              { id: 2, updated_at: '2026-01-02T00:00:00Z', title: 'Second' },
            ]
          : [],
      )
    const connector = build({
      name: 'event',
      path: '/events',
      primaryKey: ['id'],
      incremental: { cursorField: 'updated_at', param: 'since', order: 'asc' },
      pagination: { type: 'page', param: 'page' },
      schemaDrift: 'evolve',
      schema: { type: 'object', properties: {} },
    })

    const { messages, error } = await readAll(connector)
    expect(error).toBeNull()
    expect(messages.some((m) => m.type === 'checkpoint')).toBe(true)
    expect(messages[0]).toEqual({
      type: 'schema',
      addColumns: { id: 'BIGINT', updated_at: 'TIMESTAMP', title: 'VARCHAR' },
      columnSources: { id: 'id', updated_at: 'updated_at', title: 'title' },
    })

    handler = () => Response.json([{ id: 1, updated_at: 'not-a-timestamp' }])
    const bad = await readAll(connector)
    expect(bad.error).toBeInstanceOf(Error)
    expect((bad.error as Error).message).toContain('updated_at')
  })

  test('starts from existing evolvedColumns passed in ReadRequest and widens from them', async () => {
    handler = (url) =>
      Response.json(url.searchParams.get('page') === '1' ? [{ id: 2, score: 'N/A', tag: 5 }] : [])
    const connector = build({
      name: 'event',
      path: '/events',
      primaryKey: ['id'],
      pagination: { type: 'page', param: 'page' },
      schemaDrift: 'evolve',
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    })

    const { messages, error } = await readAll(connector, {
      evolvedColumns: { score: 'BIGINT', tag: 'VARCHAR' },
    })
    expect(error).toBeNull()
    expect(messages[0]).toEqual({
      type: 'schema',
      widenColumns: { score: 'VARCHAR' },
    })
  })

  test('keeps colliding evolved fields pinned to their landed columns across runs even when field order reverses', async () => {
    handler = (url) =>
      Response.json(url.searchParams.get('page') === '1' ? [{ id: 1, 'Cost?': 10, 'Cost!': 20 }] : [])
    const connector = build({
      name: 'metric',
      path: '/metrics',
      primaryKey: ['id'],
      pagination: { type: 'page', param: 'page' },
      schemaDrift: 'evolve',
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    })

    const first = await readAll(connector)
    expect(first.error).toBeNull()
    expect(first.messages[0]).toEqual({
      type: 'schema',
      addColumns: { cost: 'BIGINT', cost_2: 'BIGINT' },
      columnSources: { cost: 'Cost?', cost_2: 'Cost!' },
    })

    handler = (url) =>
      Response.json(url.searchParams.get('page') === '1' ? [{ id: 2, 'Cost!': 40, 'Cost?': 30 }] : [])
    const second = await readAll(connector, {
      evolvedColumns: { cost: 'BIGINT', cost_2: 'BIGINT' },
      evolvedColumnSources: { cost: 'Cost?', cost_2: 'Cost!' },
    })
    expect(second.error).toBeNull()
    expect(second.messages.filter((m) => m.type === 'schema')).toEqual([])
    expect(second.messages[0]).toEqual({
      type: 'records',
      records: [{ id: 2, cost_2: 40, cost: 30 }],
    })
  })

  test('testConnector reports evolved columns in result.tables', async () => {
    handler = () => Response.json([{ id: 1, custom_score: 42 }])
    const connector = build({
      name: 'event',
      path: '/events',
      primaryKey: ['id'],
      schemaDrift: 'evolve',
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    })
    const ctx: ConnectorContext = {
      config: {},
      secrets: {},
      fetch: globalThis.fetch,
      dial: noDial,
      log: () => {},
      debug: () => {},
      signal: new AbortController().signal,
    }
    const [result] = (await testConnector(connector, ctx)).streams
    expect(result!.error).toBeNull()
    expect(result!.tables).toEqual({ event: ['id', 'custom_score'] })
  })
})
