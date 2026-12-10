import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { noDial, type ConnectorContext, type LandedNames } from '../connector.ts'
import { landedOf } from '../landed-names.ts'
import { connectorFromSpec, parseConnectorSpec, type HttpConnectorSpecInput } from './interpreter.ts'

let server: ReturnType<typeof Bun.serve>
let base: string
let hits: string[] = []
let schemasPayload: Record<string, unknown>[] = []
let propertiesByObject: Record<string, Record<string, unknown>[]> = {}

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      hits.push(`${url.pathname}${url.search}`)
      if (url.pathname === '/schemas') return Response.json({ results: schemasPayload })
      if (url.pathname.startsWith('/properties/')) {
        const object = url.pathname.slice('/properties/'.length)
        return Response.json({ results: propertiesByObject[object] ?? [] })
      }
      return Response.json({ results: [] })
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

function hubspotLikeSpec(overrides: Partial<HttpConnectorSpecInput> = {}): HttpConnectorSpecInput {
  return {
    id: 'crm',
    name: 'CRM',
    hosts: ['127.0.0.1'],
    baseUrl: base,
    config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'object_schema',
        hidden: true,
        path: '/schemas',
        records: 'results',
        schema: {
          type: 'object',
          properties: { objectTypeId: { type: 'string' }, name: { type: 'string' } },
        },
      },
      {
        name: 'object_property',
        hidden: true,
        path: '/properties/{{ partition.object_type }}',
        records: 'results',
        schema: {
          type: 'object',
          properties: { name: { type: 'string' }, type: { type: 'string' } },
        },
      },
      {
        name: 'contact',
        path: '/objects/contacts',
        records: 'results',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'string' } } },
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
    ...overrides,
  }
}

describe('streamTemplates discovery', () => {
  test('expands stream-fed templates, normalizes names to singular snake_case, pins across renames, and resolves collisions with log notes', async () => {
    hits = []
    schemasPayload = [
      { objectTypeId: '2-101', name: 'Custom Cars' },
      { objectTypeId: '2-102', name: 'Contacts' },
      { objectTypeId: '2-103', name: 'Q1 Sales!' },
      { objectTypeId: '2-104', name: 'Q1 Sales?' },
    ]
    propertiesByObject = {
      '2-101': [{ name: 'vin', type: 'string' }],
      '2-102': [{ name: 'tier', type: 'string' }],
      '2-103': [{ name: 'amount', type: 'number' }],
      '2-104': [{ name: 'margin', type: 'number' }],
    }

    const connector = connectorFor(hubspotLikeSpec())
    const logs: string[] = []
    const first = await connector.discover(makeCtx({}, { token: 'SECRETTOKEN99' }, logs), { landed: [] })
    expect(first.map((s) => s.name)).toEqual(['contact', 'custom_car', 'contact_2', 'q1_sales', 'q1_sales_2'])
    expect(first.find((s) => s.name === 'custom_car')).toMatchObject({
      sourceNames: { stream: 'custom_object:2-101', columnSources: { vin: 'vin' } },
      columns: { id: 'VARCHAR', vin: 'VARCHAR' },
    })
    expect(logs).toEqual([
      'Streams contact and custom_object:2-102 would both land as contact, so custom_object:2-102 lands as contact_2',
      'Streams custom_object:2-103 and custom_object:2-104 would both land as q1_sales, so custom_object:2-104 lands as q1_sales_2',
    ])

    const landed = landedOf(first)
    schemasPayload = [
      { objectTypeId: '2-101', name: 'Fleet Vehicles' },
      { objectTypeId: '2-102', name: 'VIP Contacts' },
      { objectTypeId: '2-104', name: 'Q1 Sales?' },
      { objectTypeId: '2-105', name: 'Q1 Sales*' },
    ]
    propertiesByObject['2-105'] = [{ name: 'net', type: 'number' }]
    const second = await connector.discover(makeCtx(), { landed })
    expect(second.filter((s) => !s.unavailable).map((s) => s.name)).toEqual([
      'contact',
      'custom_car',
      'contact_2',
      'q1_sales_2',
      'q1_sales_3',
    ])
    const gone = second.find((s) => s.name === 'q1_sales')
    expect(gone?.unavailable).toContain('2-103')
  })

  test('expands config-fed templates from structured_list settings, omits them when empty, and never emits unavailable when removed', async () => {
    hits = []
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
            { key: 'metrics', label: 'Metrics', type: 'list', required: true },
          ],
        },
      ],
      streams: [
        {
          name: 'campaign',
          path: '/campaigns',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
      streamTemplates: [
        {
          id: 'custom_report',
          from: { type: 'config', key: 'custom_reports' },
          name: '{{ item.name }}',
          sourceId: '{{ item.name }}',
          path: '/reports',
          schema: { type: 'object', properties: { day: { type: 'string', format: 'date' } } },
          schemaFrom: {
            from: '{{ item.metrics }}',
            name: '{{ record }}',
            type: 'number',
          },
        },
      ],
    })

    const empty = await connector.discover(makeCtx({}), { landed: [] })
    expect(empty.map((s) => s.name)).toEqual(['campaign'])

    const two = await connector.discover(
      makeCtx({
        custom_reports: [
          { name: 'Campaigns', metrics: ['clicks'] },
          { name: 'Ad Spend', metrics: ['spend', 'impressions'] },
        ],
      }),
      { landed: [] },
    )
    expect(two.map((s) => s.name)).toEqual(['campaign', 'campaign_2', 'ad_spend'])
    expect(two.find((s) => s.name === 'ad_spend')?.columns).toEqual({
      day: 'DATE',
      spend: 'DOUBLE',
      impressions: 'DOUBLE',
    })

    const landed = landedOf(two)
    const afterRemove = await connector.discover(
      makeCtx({
        custom_reports: [{ name: 'Campaigns', metrics: ['clicks'] }],
      }),
      { landed },
    )
    expect(afterRemove.map((s) => s.name)).toEqual(['campaign', 'campaign_2'])
    expect(afterRemove.every((s) => s.unavailable === undefined)).toBe(true)
  })

  test('propagates defaultSelected: false and emits unavailable for vanished landed or explicitly selected endpoint streams', async () => {
    schemasPayload = [
      { objectTypeId: 'tab-1', name: 'Orders' },
      { objectTypeId: 'tab-2', name: 'Invoices' },
    ]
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
          defaultSelected: false,
          name: '{{ item.name }}',
          sourceId: '{{ item.objectTypeId }}',
          path: '/tabs/{{ item.objectTypeId }}',
          schema: { type: 'object', properties: { row: { type: 'string' } } },
        },
      ],
    })

    const initial = await connector.discover(makeCtx(), { landed: [] })
    expect(initial.map((s) => ({ name: s.name, defaultSelected: s.defaultSelected }))).toEqual([
      { name: 'order', defaultSelected: false },
      { name: 'invoice', defaultSelected: false },
    ])

    schemasPayload = [{ objectTypeId: 'tab-2', name: 'Invoices' }]
    const withSelected = await connector.discover(makeCtx(), { landed: [], selected: ['order'] })
    expect(withSelected.map((s) => ({ name: s.name, unavailable: Boolean(s.unavailable) }))).toEqual([
      { name: 'invoice', unavailable: false },
      { name: 'order', unavailable: true },
    ])

    const landedOrder: LandedNames[] = [
      { name: 'order', source: 'tab:tab-1', columns: [{ name: 'row', source: 'row' }] },
    ]
    const withLanded = await connector.discover(makeCtx(), { landed: landedOrder })
    expect(withLanded.find((s) => s.name === 'order')?.unavailable).toContain('tab-1')
  })

  test('enforces the 500-stream cap across templates with a clear error', async () => {
    schemasPayload = Array.from({ length: 501 }, (_, i) => ({
      objectTypeId: `obj-${i}`,
      name: `Table ${i}`,
    }))
    const connector = connectorFor({
      id: 'many',
      name: 'Many',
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
            properties: { objectTypeId: { type: 'string' }, name: { type: 'string' } },
          },
        },
      ],
      streamTemplates: [
        {
          id: 'custom_object',
          from: { type: 'stream', stream: 'object_schema' },
          defaultSelected: false,
          name: '{{ item.name }}',
          sourceId: '{{ item.objectTypeId }}',
          path: '/objects/{{ item.objectTypeId }}',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })

    await expect(connector.discover(makeCtx(), { landed: [] })).rejects.toThrow(/500/)
  })

  test('refuses any expanded stream name containing a secret value (raw or lowercased) and masks it', async () => {
    const secret = 'STREAMNAMESECRET42'
    const connector = connectorFor({
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: base,
      config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      streams: [
        {
          name: 'object_schema',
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
          id: 'custom_object',
          from: { type: 'stream', stream: 'object_schema' },
          defaultSelected: true,
          name: '{{ item.name }}',
          sourceId: '{{ item.objectTypeId }}',
          path: '/objects/{{ item.objectTypeId }}',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })

    for (const badName of [`tbl_${secret}`, `tbl_${secret.toLowerCase()}`]) {
      schemasPayload = [{ objectTypeId: '2-1', name: badName }]
      let caught = ''
      try {
        await connector.discover(makeCtx({}, { token: secret }), { landed: [] })
      } catch (error) {
        caught = error instanceof Error ? error.message : String(error)
      }
      expect(caught).toContain('secret value')
      expect(caught).not.toContain(secret)
      expect(caught).not.toContain(secret.toLowerCase())
    }
  })
})
