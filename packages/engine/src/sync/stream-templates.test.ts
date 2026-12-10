import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { localServer } from '../security/fixtures.ts'

afterEach(cleanup)

describe('declarative streamTemplates on real DuckDB', () => {
  test('endpoint-discovered templates sync custom objects, pin renamed tables across syncs, and fail vanished streams alone while keeping their rows', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    let schemas: Record<string, unknown>[] = [
      { objectTypeId: '2-101', name: 'Cars' },
      { objectTypeId: '2-102', name: 'Boats' },
    ]
    const properties: Record<string, Record<string, unknown>[]> = {
      '2-101': [{ name: 'vin', type: 'string' }],
      '2-102': [{ name: 'hull', type: 'string' }],
    }
    let data: Record<string, Record<string, unknown>[]> = {
      contacts: [{ id: 'u1', email: 'ada@example.com' }],
      '2-101': [{ id: 'c1', properties: { vin: 'VIN-1' } }],
      '2-102': [{ id: 'b1', properties: { hull: 'HULL-1' } }],
    }
    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === '/schemas') return Response.json({ results: schemas })
      if (url.pathname.startsWith('/properties/')) {
        return Response.json({ results: properties[url.pathname.slice('/properties/'.length)] ?? [] })
      }
      if (url.pathname.startsWith('/objects/')) {
        return Response.json({ results: data[url.pathname.slice('/objects/'.length)] ?? [] })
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
          schema: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/objects/contacts',
          records: 'results',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'string' }, email: { type: 'string' } } },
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
    expect(saved.result).toMatchObject({ saved: true })
    await workspaceOf(engine).saveSource({ id: 'crm', name: 'CRM', connector: 'crm', config: {} })

    const first = await engine.sync(owner, 'crm')
    expect(first.status).toBe('succeeded')
    expect((await engine.query(owner, 'select id, vin from crm.car order by id')).rows).toEqual([
      { id: 'c1', vin: 'VIN-1' },
    ])
    expect((await engine.query(owner, 'select id, hull from crm.boat order by id')).rows).toEqual([
      { id: 'b1', hull: 'HULL-1' },
    ])

    schemas = [{ objectTypeId: '2-101', name: 'Fleet Vehicles' }]
    data = {
      contacts: [{ id: 'u1', email: 'ada@example.com' }],
      '2-101': [
        { id: 'c1', properties: { vin: 'VIN-1' } },
        { id: 'c2', properties: { vin: 'VIN-2' } },
      ],
    }

    const second = await engine.sync(owner, 'crm')
    expect(second.status).toBe('partial')
    expect(second.error).toContain('boat')
    expect(second.error).toContain('2-102')

    expect((await engine.query(owner, 'select id, vin from crm.car order by id')).rows).toEqual([
      { id: 'c1', vin: 'VIN-1' },
      { id: 'c2', vin: 'VIN-2' },
    ])
    expect((await engine.query(owner, 'select id, hull from crm.boat order by id')).rows).toEqual([
      { id: 'b1', hull: 'HULL-1' },
    ])
    const tables = await duckdbOf(engine).select(
      `select table_name from information_schema.tables where table_schema = 'crm' order by table_name`,
      100,
    )
    expect(tables.rows.map((r) => r.table_name)).toEqual(['boat', 'car', 'contact'])
  })

  test('opt-in endpoint template (defaultSelected: false) syncs only enabled streams and marks a vanished enabled stream unavailable', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    let tabs: Record<string, unknown>[] = [
      { id: 't1', title: 'Orders' },
      { id: 't2', title: 'Drafts' },
    ]
    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === '/tabs') return Response.json({ tabs })
      if (url.pathname === '/tabs/t1') return Response.json({ rows: [{ id: 1, total: 50 }] })
      if (url.pathname === '/tabs/t2') return Response.json({ rows: [{ id: 2, total: 99 }] })
      return new Response('not found', { status: 404 })
    })

    const saved = await engine.saveConnector(owner, {
      id: 'sheets',
      name: 'Sheets',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      streams: [
        {
          name: 'sheet_tab',
          hidden: true,
          path: '/tabs',
          records: 'tabs',
          schema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
        },
      ],
      streamTemplates: [
        {
          id: 'tab',
          from: { type: 'stream', stream: 'sheet_tab' },
          defaultSelected: false,
          name: '{{ item.title }}',
          sourceId: '{{ item.id }}',
          path: '/tabs/{{ item.id }}',
          records: 'rows',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' }, total: { type: 'number' } } },
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })
    await workspaceOf(engine).saveSource({
      id: 'sheets',
      name: 'Sheets',
      connector: 'sheets',
      config: {},
      streams: { order: { enabled: true } },
    })

    const first = await engine.sync(owner, 'sheets')
    expect(first.status).toBe('succeeded')
    const tables = await duckdbOf(engine).select(
      `select table_name from information_schema.tables where table_schema = 'sheets' order by table_name`,
      100,
    )
    expect(tables.rows.map((r) => r.table_name)).toEqual(['order'])

    tabs = [{ id: 't2', title: 'Drafts' }]
    const second = await engine.sync(owner, 'sheets')
    expect(second.status).toBe('failed')
    expect(second.error).toContain('order')
    expect((await engine.query(owner, 'select id, total from sheets."order"')).rows).toEqual([
      { id: 1, total: 50 },
    ])
  })

  test('standard preset streams alongside structured_list custom reports sync end to end and preserve removed report tables', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const server = localServer(async (request) => {
      const url = new URL(request.url)
      if (url.pathname === '/campaigns') {
        return Response.json({ results: [{ id: 'cmp-1', name: 'Launch' }] })
      }
      if (url.pathname === '/reports/campaign') {
        const body = (await request.json()) as { metrics: string[]; dimensions: string[] }
        if (body.dimensions.includes('placement')) {
          return Response.json({
            rows: [{ day: '2026-06-01', placement: 'feed', clicks: 100, spend: 42.5, bonus_note: 'promo' }],
          })
        }
        return Response.json({
          rows: [{ day: '2026-06-01', country: 'DE', clicks: 20, spend: 8.5 }],
        })
      }
      return new Response('not found', { status: 404 })
    })

    const saved = await engine.saveConnector(owner, {
      id: 'ads',
      name: 'Ads',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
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
      streams: [
        {
          name: 'campaign',
          path: '/campaigns',
          records: 'results',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
        },
      ],
      streamTemplates: [
        {
          id: 'custom_report',
          from: { type: 'config', key: 'custom_reports' },
          name: '{{ item.name }}',
          sourceId: '{{ item.name }}',
          path: '/reports/{{ item.level }}',
          method: 'POST',
          body: {
            dimensions: '{{ item.dimensions }}',
            metrics: '{{ item.metrics }}',
          },
          records: 'rows',
          schemaDrift: 'evolve',
          schema: { type: 'object', properties: { day: { type: 'string', format: 'date' } } },
          schemaFrom: {
            from: '{{ $append(item.dimensions, item.metrics) }}',
            name: '{{ record }}',
            type: "{{ record in item.metrics ? 'number' : 'string' }}",
          },
        },
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    await workspaceOf(engine).saveSource({
      id: 'ads',
      name: 'Ads',
      connector: 'ads',
      config: {
        custom_reports: [
          { name: 'Campaigns', level: 'campaign', dimensions: ['country'], metrics: ['clicks', 'spend'] },
          {
            name: 'Ad Placements',
            level: 'campaign',
            dimensions: ['placement'],
            metrics: ['clicks', 'spend'],
          },
        ],
      },
    })

    const first = await engine.sync(owner, 'ads')
    expect(first.status).toBe('succeeded')
    expect((await engine.query(owner, 'select id, name from ads.campaign')).rows).toEqual([
      { id: 'cmp-1', name: 'Launch' },
    ])
    expect(
      (await engine.query(owner, 'select day::varchar as day, country, clicks, spend from ads.campaign_2'))
        .rows,
    ).toEqual([{ day: '2026-06-01', country: 'DE', clicks: 20, spend: 8.5 }])
    expect(
      (
        await engine.query(
          owner,
          'select day::varchar as day, placement, clicks, spend, bonus_note from ads.ad_placement',
        )
      ).rows,
    ).toEqual([{ day: '2026-06-01', placement: 'feed', clicks: 100, spend: 42.5, bonus_note: 'promo' }])

    await workspaceOf(engine).saveSource({
      id: 'ads',
      name: 'Ads',
      connector: 'ads',
      config: {
        custom_reports: [
          { name: 'Campaigns', level: 'campaign', dimensions: ['country'], metrics: ['clicks', 'spend'] },
        ],
      },
    })

    const second = await engine.sync(owner, 'ads')
    expect(second.status).toBe('succeeded')
    expect((await engine.query(owner, 'select placement, bonus_note from ads.ad_placement')).rows).toEqual([
      { placement: 'feed', bonus_note: 'promo' },
    ])
  })
})
