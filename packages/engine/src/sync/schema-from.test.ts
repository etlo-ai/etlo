import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { localServer } from '../security/fixtures.ts'

afterEach(cleanup)

describe('declarative schemaFrom on real DuckDB', () => {
  test('lands discovered custom fields, rebuilds cleanly on upstream type change, keeps dropped columns nullable, and pins colliding names across syncs', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    let metadata: Record<string, unknown>[] = [
      { name: 'deal_score', type: 'integer' },
      { name: 'legacy_flag', type: 'bool' },
      { name: 'Q1 Sales!', type: 'number' },
      { name: 'Q1 Sales?', type: 'number' },
    ]
    let records: Record<string, unknown>[] = [
      {
        id: 1,
        updated_at: '2026-06-01T10:00:00Z',
        properties: { deal_score: 42, legacy_flag: true, 'Q1 Sales!': 10.5, 'Q1 Sales?': 20.5 },
      },
    ]
    const requestedProperties: string[] = []
    const requestedSince: (string | null)[] = []
    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === '/properties/contacts') return Response.json({ results: metadata })
      if (url.pathname === '/objects/contacts') {
        requestedProperties.push(url.searchParams.get('properties') ?? '')
        requestedSince.push(url.searchParams.get('since'))
        return Response.json({ results: records })
      }
      return new Response('not found', { status: 404 })
    })

    const saved = await engine.saveConnector(owner, {
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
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
          params: { properties: "{{ $join(discovered.fields.source, ',') }}" },
          records: 'results',
          primaryKey: ['id'],
          incremental: { cursorField: 'updated_at', param: 'since' },
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              updated_at: { type: 'string', format: 'date-time' },
            },
          },
          schemaFrom: {
            stream: 'contact_property',
            name: '{{ record.name }}',
            path: 'properties.{{ record.name }}',
            type: '{{ record.type }}',
            typeMap: {
              integer: 'integer',
              bool: 'boolean',
              number: 'number',
              text: 'string',
            },
          },
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })
    await workspaceOf(engine).saveSource({ id: 'crm', name: 'CRM', connector: 'crm', config: {} })

    const first = await engine.sync(owner, 'crm')
    expect(first.status).toBe('succeeded')
    expect(first.warnings).toEqual([])
    expect(requestedProperties).toEqual(['deal_score,legacy_flag,Q1 Sales!,Q1 Sales?'])
    expect(requestedSince).toEqual([null])

    const firstTypes = await duckdbOf(engine).select(
      `select column_name, data_type from information_schema.columns where table_schema = 'crm' and table_name = 'contact' order by column_name`,
      100,
    )
    expect(Object.fromEntries(firstTypes.rows.map((row) => [row.column_name, row.data_type]))).toMatchObject({
      id: 'BIGINT',
      deal_score: 'BIGINT',
      legacy_flag: 'BOOLEAN',
      q1_sales: 'DOUBLE',
      q1_sales_2: 'DOUBLE',
    })

    metadata = [
      { name: 'deal_score', type: 'text' },
      { name: 'Q1 Sales?', type: 'number' },
      { name: 'Q1 Sales*', type: 'number' },
    ]
    records = [
      {
        id: 1,
        updated_at: '2026-06-02T10:00:00Z',
        properties: { deal_score: 'high', 'Q1 Sales?': 30.25, 'Q1 Sales*': 40.75 },
      },
    ]

    const second = await engine.sync(owner, 'crm')
    expect(second.status).toBe('succeeded')
    expect(second.warnings).toEqual([])
    expect(requestedSince).toEqual([null, null])

    const secondTypes = await duckdbOf(engine).select(
      `select column_name, data_type from information_schema.columns where table_schema = 'crm' and table_name = 'contact' order by column_name`,
      100,
    )
    expect(Object.fromEntries(secondTypes.rows.map((row) => [row.column_name, row.data_type]))).toMatchObject(
      {
        id: 'BIGINT',
        deal_score: 'VARCHAR',
        legacy_flag: 'BOOLEAN',
        q1_sales: 'DOUBLE',
        q1_sales_2: 'DOUBLE',
        q1_sales_3: 'DOUBLE',
      },
    )

    const rows = await engine.query(
      owner,
      `select id, deal_score, legacy_flag, q1_sales, q1_sales_2, q1_sales_3, _sync_errors from crm.contact`,
    )
    expect(rows.rows).toEqual([
      {
        id: 1,
        deal_score: 'high',
        legacy_flag: null,
        q1_sales: null,
        q1_sales_2: 30.25,
        q1_sales_3: 40.75,
        _sync_errors: null,
      },
    ])

    const [latest] = await engine.syncHistory(owner, 'crm', 1)
    expect(latest?.notes).toContain(
      'contact: the column deal_score changed from BIGINT to VARCHAR, so the stream is read again whole into a ' +
        'table of its new shape. The table keeps its rows until that read completes.',
    )
  })

  test('lands config-driven schemaFrom columns without any metadata HTTP request', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const paths: string[] = []
    const server = localServer((request) => {
      const url = new URL(request.url)
      paths.push(`${url.pathname}${url.search}`)
      return Response.json({ results: [{ day: '2026-06-01', clicks: 15, spend: 9.5 }] })
    })

    const saved = await engine.saveConnector(owner, {
      id: 'adjust',
      name: 'Adjust',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      config: [{ key: 'metrics', label: 'Metrics', type: 'list', required: true }],
      streams: [
        {
          name: 'report',
          path: '/report',
          params: { metrics: "{{ $join(discovered.fields.source, ',') }}" },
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
    expect(saved.result).toMatchObject({ saved: true })
    await workspaceOf(engine).saveSource({
      id: 'adjust',
      name: 'Adjust',
      connector: 'adjust',
      config: { metrics: ['clicks', 'spend'] },
    })

    const outcome = await engine.sync(owner, 'adjust')
    expect(outcome.status).toBe('succeeded')
    expect(paths).toEqual(['/report?metrics=clicks%2Cspend'])
    const rows = await engine.query(owner, 'select day::varchar as day, clicks, spend from adjust.report')
    expect(rows.rows).toEqual([{ day: '2026-06-01', clicks: 15, spend: 9.5 }])
  })
})
