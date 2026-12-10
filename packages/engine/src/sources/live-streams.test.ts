import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { localServer } from '../security/fixtures.ts'

afterEach(cleanup)

describe('live stream discovery (POST /api/sources/streams)', () => {
  test('static-only declarative connectors return their static stream list with zero network calls', async () => {
    let hits = 0
    const server = localServer(() => {
      hits++
      return Response.json([{ id: 1 }])
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, {
      id: 'static_only',
      name: 'Static Only',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      streams: [
        {
          name: 'contact',
          path: '/contacts',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
        {
          name: 'deal',
          path: '/deals',
          primaryKey: ['id'],
          incremental: { cursorField: 'updated_at' },
          schema: {
            type: 'object',
            properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
          },
        },
      ],
    })

    const listed = await engine.connectorList(owner)
    expect(listed.find((c) => c.id === 'static_only')?.hasStreamTemplates).toBe(false)

    const outcome = await engine.sourceStreams(owner, { connector: 'static_only', config: {} })
    expect(hits).toBe(0)
    expect(outcome).toEqual({
      status: 'loaded',
      streams: [
        {
          name: 'contact',
          syncMode: 'snapshot',
          primaryKey: ['id'],
          columns: 1,
          defaultSelected: true,
          enabled: true,
          templateId: null,
          unavailable: null,
        },
        {
          name: 'deal',
          syncMode: 'incremental',
          primaryKey: ['id'],
          columns: 2,
          defaultSelected: true,
          enabled: true,
          templateId: null,
          unavailable: null,
        },
      ],
    })
  })

  test('endpoint-discovered templates return static and discovered streams with defaultSelected and error states', async () => {
    let failTabs = false
    const server = localServer((request) => {
      if (request.headers.get('authorization') !== 'Bearer good-token') {
        return new Response('unauthorized', { status: 401 })
      }
      const url = new URL(request.url)
      if (url.pathname === '/tabs') {
        if (failTabs) return new Response('tabs endpoint missing', { status: 404 })
        return Response.json({
          tabs: [
            { id: 't1', title: 'Orders' },
            { id: 't2', title: 'Drafts' },
          ],
        })
      }
      return Response.json([{ id: 1 }])
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, {
      id: 'sheets',
      name: 'Sheets',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      streams: [
        {
          name: 'sheet_tab',
          hidden: true,
          path: '/tabs',
          records: 'tabs',
          schema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
        },
        {
          name: 'summary',
          path: '/summary',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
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
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' }, total: { type: 'number' } } },
        },
      ],
    })

    const listed = await engine.connectorList(owner)
    expect(listed.find((c) => c.id === 'sheets')?.hasStreamTemplates).toBe(true)

    const loaded = await engine.sourceStreams(owner, {
      connector: 'sheets',
      config: { token: 'good-token' },
    })
    expect(loaded).toEqual({
      status: 'loaded',
      streams: [
        {
          name: 'summary',
          syncMode: 'snapshot',
          primaryKey: ['id'],
          columns: 1,
          defaultSelected: true,
          enabled: true,
          templateId: null,
          unavailable: null,
        },
        {
          name: 'order',
          syncMode: 'snapshot',
          primaryKey: ['id'],
          columns: 2,
          defaultSelected: false,
          enabled: false,
          templateId: 'tab',
          unavailable: null,
        },
        {
          name: 'draft',
          syncMode: 'snapshot',
          primaryKey: ['id'],
          columns: 2,
          defaultSelected: false,
          enabled: false,
          templateId: 'tab',
          unavailable: null,
        },
      ],
    })

    const refused = await engine.sourceStreams(owner, {
      connector: 'sheets',
      config: { token: 'wrong-token' },
    })
    expect(refused).toMatchObject({ status: 'refused', httpStatus: 401 })

    failTabs = true
    const failed = await engine.sourceStreams(owner, {
      connector: 'sheets',
      config: { token: 'good-token' },
    })
    expect(failed).toMatchObject({ status: 'failed' })
  })

  test('config-driven streamTemplates expand valid draft structured_list entries and skip incomplete ones', async () => {
    const server = localServer(() => Response.json([]))
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, {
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
            { key: 'metrics', label: 'Metrics', type: 'list', required: true },
          ],
        },
      ],
      streams: [
        {
          name: 'campaign',
          path: '/campaigns',
          primaryKey: ['id'],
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

    const outcome = await engine.sourceStreams(owner, {
      connector: 'ads',
      config: {
        custom_reports: [
          { name: 'Daily ROAS', metrics: ['clicks', 'spend'] },
          { name: '', metrics: [] },
        ],
      },
    })
    expect(outcome).toEqual({
      status: 'loaded',
      streams: [
        {
          name: 'campaign',
          syncMode: 'snapshot',
          primaryKey: ['id'],
          columns: 1,
          defaultSelected: true,
          enabled: true,
          templateId: null,
          unavailable: null,
        },
        {
          name: 'daily_roa',
          syncMode: 'snapshot',
          primaryKey: [],
          columns: 3,
          defaultSelected: true,
          enabled: true,
          templateId: 'custom_report',
          unavailable: null,
        },
      ],
    })
  })

  test('saved source discovery uses saved credentials, pins renamed landed tables, and computes saved enabled state', async () => {
    let schemas = [
      { id: 'obj-1', name: 'Cars' },
      { id: 'obj-2', name: 'Boats' },
    ]
    const server = localServer((request) => {
      if (request.headers.get('authorization') !== 'Bearer saved-tok') {
        return new Response('unauthorized', { status: 401 })
      }
      const url = new URL(request.url)
      if (url.pathname === '/schemas') return Response.json({ results: schemas })
      return Response.json({ results: [{ id: '1' }] })
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, {
      id: 'crm',
      name: 'CRM',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      streams: [
        {
          name: 'object_schema',
          hidden: true,
          path: '/schemas',
          records: 'results',
          schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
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
        },
      ],
    })

    await engine.createSource(owner, {
      id: 'crm',
      name: 'CRM',
      connector: 'crm',
      config: { token: 'saved-tok' },
      streams: { boat: { enabled: false } },
    })
    expect((await engine.sync(owner, 'crm')).status).toBe('succeeded')

    schemas = [
      { id: 'obj-1', name: 'Fleet Vehicles' },
      { id: 'obj-2', name: 'Boats' },
    ]
    const outcome = await engine.sourceStreams(owner, {
      connector: 'crm',
      source: 'crm',
      config: {},
    })
    expect(outcome).toEqual({
      status: 'loaded',
      streams: [
        {
          name: 'car',
          syncMode: 'snapshot',
          primaryKey: ['id'],
          columns: 1,
          defaultSelected: true,
          enabled: true,
          templateId: 'custom_object',
          unavailable: null,
        },
        {
          name: 'boat',
          syncMode: 'snapshot',
          primaryKey: ['id'],
          columns: 1,
          defaultSelected: true,
          enabled: false,
          templateId: 'custom_object',
          unavailable: null,
        },
      ],
    })
  })

  test('built-in connectors without declarative streams refuse live stream discovery', async () => {
    const engine = await openTestEngine({ blank: false })
    await expect(engine.sourceStreams(owner, { connector: 'demo', config: {} })).rejects.toThrow(
      'Demo CRM has no stream list to discover',
    )
    expect(await workspaceOf(engine).source('demo')).toBeDefined()
  })
})

describe('source lifecycle stream selection with streamTemplates', () => {
  test('opt-in (defaultSelected: false) source creation and editing syncs only ticked streams, refuses turning off the last stream, and preserves landed DuckDB tables', async () => {
    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === '/tabs') {
        return Response.json({
          tabs: [
            { id: 't1', title: 'Orders' },
            { id: 't2', title: 'Drafts' },
          ],
        })
      }
      if (url.pathname === '/tabs/t1') return Response.json([{ id: 1, total: 50 }])
      if (url.pathname === '/tabs/t2') return Response.json([{ id: 2, total: 99 }])
      return new Response('not found', { status: 404 })
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, {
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
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' }, total: { type: 'number' } } },
        },
      ],
    })

    await expect(
      engine.createSource(owner, {
        id: 'sheets',
        name: 'Sheets',
        connector: 'sheets',
        config: {},
        streams: { order: { enabled: false } },
      }),
    ).rejects.toThrow('Turn on at least one stream of Sheets.')

    await engine.createSource(owner, {
      id: 'sheets',
      name: 'Sheets',
      connector: 'sheets',
      config: {},
      streams: { order: { enabled: true } },
    })
    expect((await workspaceOf(engine).source('sheets'))?.streams).toEqual({ order: { enabled: true } })
    expect((await engine.sync(owner, 'sheets')).status).toBe('succeeded')

    const tablesAfterFirst = await duckdbOf(engine).select(
      `select table_name from information_schema.tables where table_schema = 'sheets' order by table_name`,
      100,
    )
    expect(tablesAfterFirst.rows.map((r) => r.table_name)).toEqual(['order'])
    expect((await engine.query(owner, 'select id, total from sheets."order"')).rows).toEqual([
      { id: 1, total: 50 },
    ])

    await expect(
      engine.editSource(owner, 'sheets', { config: {}, streams: { order: { enabled: false } } }),
    ).rejects.toThrow('Turn on at least one stream of Sheets.')

    await engine.editSource(owner, 'sheets', {
      config: {},
      streams: { order: { enabled: false }, draft: { enabled: true } },
    })
    expect((await engine.sync(owner, 'sheets')).status).toBe('succeeded')
    expect((await engine.query(owner, 'select id, total from sheets."order"')).rows).toEqual([
      { id: 1, total: 50 },
    ])
    expect((await engine.query(owner, 'select id, total from sheets.draft')).rows).toEqual([
      { id: 2, total: 99 },
    ])
  })

  test('removing a custom report or unticking a stream keeps its landed DuckDB table untouched even when source.streams referenced it', async () => {
    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === '/campaigns') return Response.json([{ id: 'c1', name: 'Launch' }])
      if (url.pathname === '/reports/daily_roas') return Response.json([{ day: '2026-06-01', clicks: 100 }])
      if (url.pathname === '/reports/weekly_ltv') return Response.json([{ day: '2026-06-01', clicks: 25 }])
      return new Response('not found', { status: 404 })
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, {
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
          fields: [{ key: 'name', label: 'Name', type: 'string', required: true, unique: true }],
        },
      ],
      streams: [
        {
          name: 'campaign',
          path: '/campaigns',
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
          path: '/reports/{{ item.name }}',
          schema: {
            type: 'object',
            properties: { day: { type: 'string', format: 'date' }, clicks: { type: 'integer' } },
          },
        },
      ],
    })

    await engine.createSource(owner, {
      id: 'ads',
      name: 'Ads',
      connector: 'ads',
      config: { custom_reports: [{ name: 'daily_roas' }, { name: 'weekly_ltv' }] },
      streams: { campaign: { enabled: false } },
    })
    expect((await engine.sync(owner, 'ads')).status).toBe('succeeded')
    expect((await engine.query(owner, 'select clicks from ads.daily_roa')).rows).toEqual([{ clicks: 100 }])
    expect((await engine.query(owner, 'select clicks from ads.weekly_ltv')).rows).toEqual([{ clicks: 25 }])

    await engine.editSource(owner, 'ads', {
      config: { custom_reports: [{ name: 'weekly_ltv' }] },
      streams: { daily_roa: { enabled: false } },
    })
    expect((await engine.sync(owner, 'ads')).status).toBe('succeeded')
    expect((await engine.query(owner, 'select clicks from ads.daily_roa')).rows).toEqual([{ clicks: 100 }])
    expect((await engine.query(owner, 'select clicks from ads.weekly_ltv')).rows).toEqual([{ clicks: 25 }])
  })
})
