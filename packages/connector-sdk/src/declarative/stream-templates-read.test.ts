import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { noDial, type ConnectorContext, type ReadMessage } from '../connector.ts'
import { connectorFromSpec, parseConnectorSpec, type HttpConnectorSpecInput } from './interpreter.ts'

let server: ReturnType<typeof Bun.serve>
let base: string
let hits: { method: string; path: string; header: string | null; body: unknown }[] = []
let schemasPayload: Record<string, unknown>[] = []
let propertiesByObject: Record<string, Record<string, unknown>[]> = {}
let recordsByPath: Record<string, unknown> = {}
let customRoute: ((url: URL, request: Request) => Response | null) | null = null

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = request.method === 'POST' ? await request.json().catch(() => null) : null
      hits.push({
        method: request.method,
        path: `${url.pathname}${url.search}`,
        header: request.headers.get('x-object-id'),
        body,
      })
      if (customRoute) {
        const handled = customRoute(url, request)
        if (handled) return handled
      }
      if (url.pathname === '/schemas') return Response.json({ results: schemasPayload })
      if (url.pathname.startsWith('/properties/')) {
        const object = url.pathname.slice('/properties/'.length)
        return Response.json({ results: propertiesByObject[object] ?? [] })
      }
      if (url.pathname === '/csv/tab-1') {
        return new Response('row_id,amount,note\n1,10,ok\n2,20.5,later\n', {
          headers: { 'content-type': 'text/csv' },
        })
      }
      if (url.pathname === '/file-link/tab-1') {
        return Response.json({ download_url: `${base}/csv/tab-1` })
      }
      if (Object.hasOwn(recordsByPath, url.pathname)) {
        return Response.json(recordsByPath[url.pathname])
      }
      return new Response('not found', { status: 404 })
    },
  })
  base = `http://127.0.0.1:${server.port}`
})

afterAll(() => server.stop(true))

function makeCtx(config: Record<string, unknown> = {}): ConnectorContext {
  return {
    config,
    secrets: { token: 'tok-1' },
    fetch: globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
}

function connectorFor(input: HttpConnectorSpecInput) {
  const parsed = parseConnectorSpec(input)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return connectorFromSpec(parsed.spec)
}

async function readMessages(
  connector: ReturnType<typeof connectorFromSpec>,
  ctx: ConnectorContext,
  stream: Awaited<ReturnType<typeof connector.discover>>[number],
): Promise<ReadMessage[]> {
  const messages: ReadMessage[] = []
  for await (const message of connector.read(ctx, { stream, state: undefined })) {
    messages.push(message)
  }
  return messages
}

describe('streamTemplates read and composition', () => {
  test('reads endpoint-discovered streams with schemaFrom, discovered.fields, item in path/headers/computed/filter', async () => {
    hits = []
    schemasPayload = [{ objectTypeId: '2-101', name: 'Cars', kind: 'vehicle' }]
    propertiesByObject = {
      '2-101': [
        { name: 'vin', type: 'string' },
        { name: 'mileage', type: 'integer' },
      ],
    }
    recordsByPath = {
      '/objects/2-101': {
        results: [
          { id: 'c1', active: true, properties: { vin: 'V1', mileage: 12000 } },
          { id: 'c2', active: false, properties: { vin: 'V2', mileage: 500 } },
        ],
      },
    }

    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'object_schema',
          hidden: true,
          path: '/schemas',
          records: 'results',
          schema: { type: 'object', properties: { objectTypeId: { type: 'string' } } },
        },
        {
          name: 'object_property',
          hidden: true,
          path: '/properties/{{ partition.object_type }}',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
      ],
      streamTemplates: [
        {
          id: 'custom_object',
          from: { type: 'stream', stream: 'object_schema' },
          defaultSelected: true,
          name: '{{ item.name }}',
          sourceId: '{{ item.objectTypeId }}',
          path: '/objects/{{ item.objectTypeId }}',
          headers: { 'x-object-id': '{{ item.objectTypeId }}' },
          params: { properties: "{{ $join(discovered.fields.source, ',') }}" },
          records: 'results',
          primaryKey: ['id'],
          filter: '{{ record.active }}',
          computed: { entity_kind: '{{ item.kind }}' },
          schema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              entity_kind: { type: 'string' },
            },
          },
          schemaFrom: {
            stream: 'object_property',
            partition: { object_type: '{{ item.objectTypeId }}' },
            name: '{{ record.name }}',
            path: 'properties.{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
      ],
    })

    const ctx = makeCtx()
    const [car] = await connector.discover(ctx, { landed: [] })
    const messages = await readMessages(connector, ctx, car!)
    const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
    expect(records).toEqual([{ id: 'c1', entity_kind: 'vehicle', vin: 'V1', mileage: 12000 }])
    const dataHit = hits.find((h) => h.path.startsWith('/objects/2-101'))
    expect(dataHit).toEqual({
      method: 'POST' === dataHit?.method ? 'POST' : 'GET',
      path: '/objects/2-101?properties=vin%2Cmileage',
      header: '2-101',
      body: null,
    })
  })

  test('reads config-driven custom reports with POST body arrays, schemaFrom over item, and records hook reading item', async () => {
    hits = []
    recordsByPath = {
      '/reports/campaign': {
        rows: [
          { placement: 'feed', clicks: 40, spend: 12.5 },
          { placement: 'story', clicks: 15, spend: 4.25 },
        ],
      },
    }

    const connector = connectorFor({
      id: 'ads',
      name: 'Ads',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      config: [
        {
          key: 'custom_reports',
          label: 'Custom reports',
          type: 'structured_list',
          itemLabel: 'Custom report',
          fields: [
            { key: 'name', label: 'Report name', type: 'string', required: true, unique: true },
            { key: 'level', label: 'Level', type: 'string', required: true },
            { key: 'dimensions', label: 'Dimensions', type: 'list', required: true },
            { key: 'metrics', label: 'Metrics', type: 'list', required: true },
          ],
        },
      ],
      streams: [],
      streamTemplates: [
        {
          id: 'custom_report',
          from: { type: 'config', key: 'custom_reports' },
          name: '{{ item.name }}',
          sourceId: '{{ item.name }}',
          path: '/reports/{{ item.level }}',
          method: 'POST',
          body: {
            level: '{{ item.level }}',
            dimensions: '{{ item.dimensions }}',
            metrics: '{{ item.metrics }}',
          },
          records: '{{ ($lvl := item.level; response.rows.($merge([$, { "report_level": $lvl }]))) }}',
          schema: { type: 'object', properties: { report_level: { type: 'string' } } },
          schemaFrom: {
            from: '{{ $append(item.dimensions, item.metrics) }}',
            name: '{{ record }}',
            type: "{{ record in item.metrics ? 'number' : 'string' }}",
          },
        },
      ],
    })

    const ctx = makeCtx({
      custom_reports: [
        {
          name: 'Campaign Placements',
          level: 'campaign',
          dimensions: ['placement'],
          metrics: ['clicks', 'spend'],
        },
      ],
    })
    const [report] = await connector.discover(ctx, { landed: [] })
    expect(report!.name).toBe('campaign_placement')
    expect(report!.columns).toEqual({
      report_level: 'VARCHAR',
      placement: 'VARCHAR',
      clicks: 'DOUBLE',
      spend: 'DOUBLE',
    })
    const messages = await readMessages(connector, ctx, report!)
    const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
    expect(records).toEqual([
      { report_level: 'campaign', placement: 'feed', clicks: 40, spend: 12.5 },
      { report_level: 'campaign', placement: 'story', clicks: 15, spend: 4.25 },
    ])
    expect(hits[0]?.body).toEqual({
      level: 'campaign',
      dimensions: ['placement'],
      metrics: ['clicks', 'spend'],
    })
  })

  test('composes schemaDrift: evolve and CSV file streams inside templates', async () => {
    hits = []
    schemasPayload = [{ objectTypeId: 'tab-1', name: 'Quarterly Sheet' }]
    const connector = connectorFor({
      id: 'sheets',
      name: 'Sheets',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'sheet_tab',
          hidden: true,
          path: '/schemas',
          records: 'results',
          schema: {
            type: 'object',
            properties: { objectTypeId: { type: 'string' }, name: { type: 'string' } },
          },
        },
      ],
      streamTemplates: [
        {
          id: 'tab',
          from: { type: 'stream', stream: 'sheet_tab' },
          defaultSelected: true,
          name: '{{ item.name }}',
          sourceId: '{{ item.objectTypeId }}',
          path: '/file-link/{{ item.objectTypeId }}',
          file: { format: 'csv', url: '{{ response.download_url }}' },
          schemaDrift: 'evolve',
          schema: { type: 'object', properties: {} },
        },
      ],
    })

    const ctx = makeCtx()
    const [tab] = await connector.discover(ctx, { landed: [] })
    expect(tab!.name).toBe('quarterly_sheet')
    expect(tab!.evolvesColumns).toBe(true)
    const messages = await readMessages(connector, ctx, tab!)
    const schemaMessages = messages.filter((m) => m.type === 'schema')
    const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
    expect(schemaMessages).toEqual([
      {
        type: 'schema',
        addColumns: { row_id: 'VARCHAR', amount: 'VARCHAR', note: 'VARCHAR' },
        columnSources: { row_id: 'row_id', amount: 'amount', note: 'note' },
      },
    ])
    expect(records).toEqual([
      { row_id: '1', amount: '10', note: 'ok' },
      { row_id: '2', amount: '20.5', note: 'later' },
    ])
  })

  test('reads a template stream on a fresh ConnectorContext without prior discover(), resolving only that stream schemaFrom and preserving pinned colliding names', async () => {
    hits = []
    schemasPayload = [
      { objectTypeId: '2-a', name: 'Q1 Sales!' },
      { objectTypeId: '2-b', name: 'Q1 Sales?' },
    ]
    propertiesByObject = {
      '2-a': [{ name: 'alpha', type: 'string' }],
      '2-b': [{ name: 'beta', type: 'integer' }],
    }
    recordsByPath = {
      '/objects/2-b': { results: [{ id: '1', properties: { beta: 99 } }] },
    }

    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      streams: [
        {
          name: 'object_schema',
          hidden: true,
          path: '/schemas',
          records: 'results',
          schema: { type: 'object', properties: { objectTypeId: { type: 'string' } } },
        },
        {
          name: 'object_property',
          hidden: true,
          path: '/properties/{{ partition.object_type }}',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
      ],
      streamTemplates: [
        {
          id: 'custom_object',
          from: { type: 'stream', stream: 'object_schema' },
          defaultSelected: true,
          name: '{{ item.name }}',
          sourceId: '{{ item.objectTypeId }}',
          path: '/objects/{{ item.objectTypeId }}',
          records: 'results',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'string' } } },
          schemaFrom: {
            stream: 'object_property',
            partition: { object_type: '{{ item.objectTypeId }}' },
            name: '{{ record.name }}',
            path: 'properties.{{ record.name }}',
            type: '{{ record.type }}',
          },
        },
      ],
    })

    const discovered = await connector.discover(makeCtx(), { landed: [] })
    const second = discovered.find((s) => s.name === 'q1_sales_2')!
    expect(second.sourceNames?.stream).toBe('custom_object:2-b')

    hits = []
    schemasPayload = [{ objectTypeId: '2-b', name: 'Q1 Sales?' }]
    const messages = await readMessages(connector, makeCtx(), second)
    const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
    expect(records).toEqual([{ id: '1', beta: 99 }])
    expect(hits.map((h) => h.path)).toEqual(['/schemas', '/properties/2-b', '/objects/2-b'])

    await expect(
      readMessages(connector, makeCtx(), {
        name: 'nonexistent',
        primaryKey: [],
        columns: {},
        syncMode: 'snapshot',
      }),
    ).rejects.toThrow(/Unknown stream nonexistent/)
  })

  test('preserves item and refreshed export result in file.url and stream headers across pre-first-byte 403 refresh', async () => {
    schemasPayload = [{ objectTypeId: 'exp-42', name: 'Exported Orders', slug: 'orders-42' }]
    let polls = 0
    const seen: { method: string; path: string; objectId: string | null; exportVersion: string | null }[] = []
    customRoute = (url, request) => {
      if (url.pathname === '/schemas') return null
      seen.push({
        method: request.method,
        path: `${url.pathname}${url.search}`,
        objectId: request.headers.get('x-object-id'),
        exportVersion: request.headers.get('x-export-version'),
      })
      if (url.pathname === '/exports/exp-42') {
        return Response.json({ id: 'job-9', status: 'PENDING' })
      }
      if (url.pathname === '/exports/exp-42/jobs/job-9') {
        polls++
        const version = polls === 1 ? 'v1' : 'v2'
        const sig = polls === 1 ? 'expired' : 'fresh'
        return Response.json({
          status: 'DONE',
          fileId: `file-${version}`,
          sig,
          version,
        })
      }
      if (url.pathname === '/downloads/orders-42/file-v1' && url.searchParams.get('sig') === 'expired') {
        return new Response('Expired', { status: 403 })
      }
      if (url.pathname === '/downloads/orders-42/file-v2' && url.searchParams.get('sig') === 'fresh') {
        return new Response('row_id,total\n1,12.5\n2,30\n', {
          headers: { 'content-type': 'text/csv' },
        })
      }
      return null
    }

    try {
      const connector = connectorFor({
        id: 'exports',
        name: 'Exports',
        hosts: ['127.0.0.1'],
        baseUrl: base,
        streams: [
          {
            name: 'object_schema',
            hidden: true,
            path: '/schemas',
            records: 'results',
            schema: {
              type: 'object',
              properties: {
                objectTypeId: { type: 'string' },
                name: { type: 'string' },
                slug: { type: 'string' },
              },
            },
          },
        ],
        streamTemplates: [
          {
            id: 'exported_object',
            from: { type: 'stream', stream: 'object_schema' },
            defaultSelected: true,
            name: '{{ item.name }}',
            sourceId: '{{ item.objectTypeId }}',
            headers: {
              'x-object-id': '{{ item.objectTypeId }}',
              'x-export-version': '{{ export.version }}',
            },
            export: {
              create: { path: '/exports/{{ item.objectTypeId }}' },
              poll: { path: '/exports/{{ item.objectTypeId }}/jobs/{{ job.id }}' },
              status: 'status',
              done: 'DONE',
              interval: 'PT0.005S',
            },
            file: {
              format: 'csv',
              url: `${base}/downloads/{{ item.slug }}/{{ export.fileId }}?sig={{ export.sig }}`,
            },
            primaryKey: ['row_id'],
            schema: {
              type: 'object',
              properties: {
                row_id: { type: 'integer' },
                total: { type: 'number' },
              },
            },
          },
        ],
      })

      const ctx = makeCtx()
      const [stream] = await connector.discover(ctx, { landed: [] })
      const messages = await readMessages(connector, ctx, stream!)
      const records = messages.flatMap((m) => (m.type === 'records' ? m.records : []))
      expect(records).toEqual([
        { row_id: 1, total: 12.5 },
        { row_id: 2, total: 30 },
      ])
      expect(seen).toEqual([
        { method: 'POST', path: '/exports/exp-42', objectId: null, exportVersion: null },
        { method: 'GET', path: '/exports/exp-42/jobs/job-9', objectId: null, exportVersion: null },
        {
          method: 'GET',
          path: '/downloads/orders-42/file-v1?sig=expired',
          objectId: 'exp-42',
          exportVersion: 'v1',
        },
        { method: 'GET', path: '/exports/exp-42/jobs/job-9', objectId: null, exportVersion: null },
        {
          method: 'GET',
          path: '/downloads/orders-42/file-v2?sig=fresh',
          objectId: 'exp-42',
          exportVersion: 'v2',
        },
      ])
    } finally {
      customRoute = null
    }
  })
})
