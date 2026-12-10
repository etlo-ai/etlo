import { afterEach, describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { cleanup, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { localServer } from '../security/fixtures.ts'
import { converse, step, toolOutput, user } from './agent-fixtures.ts'

afterEach(cleanup)

describe('agent add_source and set_source_streams with streamTemplates', () => {
  test('add_source and set_source_streams work on opt-in discovered streams and preserve turned-off tables', async () => {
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

    const script = [
      step({ tool: 'add_source', input: { connector: 'sheets', name: 'Sheets', streams: ['order'] } }),
      step({
        tool: 'set_source_streams',
        input: { sourceId: 'sheets', on: ['draft'], off: ['order'] },
      }),
      step({ tool: 'sync_source', input: { sourceId: 'sheets' } }),
      step({ text: 'Switched to draft.' }),
    ]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true, languageModel: async () => model })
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

    await converse(engine, { messages: [user('Add Sheets orders, then switch to drafts')] })

    expect(toolOutput(prompts[1], 'add_source').value).toMatchObject({
      status: 'added',
      id: 'sheets',
      streams: ['order'],
      streamsOff: [],
      firstSync: { status: 'succeeded', tables: ['sheets.order'] },
    })
    expect(toolOutput(prompts[2], 'set_source_streams').value).toMatchObject({
      id: 'sheets',
      streamsOn: ['draft'],
      streamsOff: ['order'],
    })
    await engine.sync(owner, 'sheets')
    expect((await engine.query(owner, 'select id, total from sheets."order"')).rows).toEqual([
      { id: 1, total: 50 },
    ])
    expect((await engine.query(owner, 'select id, total from sheets.draft')).rows).toEqual([
      { id: 2, total: 99 },
    ])
  })

  test('add_source with picked streams turns off unpicked opt-out discovered streams and static streams', async () => {
    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === '/schemas') {
        return Response.json({
          results: [
            { id: 'o1', name: 'Cars' },
            { id: 'o2', name: 'Boats' },
          ],
        })
      }
      if (url.pathname === '/contacts') return Response.json([{ id: 'u1' }])
      if (url.pathname === '/objects/o1') return Response.json([{ id: 'c1' }])
      if (url.pathname === '/objects/o2') return Response.json([{ id: 'b1' }])
      return new Response('not found', { status: 404 })
    })

    const script = [
      step({ tool: 'add_source', input: { connector: 'crm', name: 'CRM', streams: ['car'] } }),
      step({ text: 'Only car synced.' }),
    ]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true, languageModel: async () => model })
    await engine.saveConnector(owner, {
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
          schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/contacts',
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
          sourceId: '{{ item.id }}',
          path: '/objects/{{ item.id }}',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })

    await converse(engine, { messages: [user('Sync only cars from CRM')] })

    expect(toolOutput(prompts[1], 'add_source').value).toMatchObject({
      status: 'added',
      id: 'crm',
      streams: ['car'],
      streamsOff: ['contact', 'boat'],
      firstSync: { status: 'succeeded', tables: ['crm.car'] },
    })
  })

  test('add_source and set_source_streams work on structured_list custom report streams', async () => {
    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === '/campaigns') return Response.json([{ id: 'c1' }])
      if (url.pathname === '/reports/ad_placement') return Response.json([{ day: '2026-06-01', clicks: 42 }])
      return new Response('not found', { status: 404 })
    })

    const script = [
      step({
        tool: 'add_source',
        input: {
          connector: 'ads',
          name: 'Ads',
          config: { custom_reports: [{ name: 'ad_placement' }] },
          streams: ['ad_placement'],
        },
      }),
      step({
        tool: 'set_source_streams',
        input: { sourceId: 'ads', on: ['campaign'], off: ['ad_placement'] },
      }),
      step({ text: 'Updated ads streams.' }),
    ]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const engine = await openTestEngine({ allowPrivateNetwork: true, languageModel: async () => model })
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
          schema: { type: 'object', properties: { id: { type: 'string' } } },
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

    await converse(engine, { messages: [user('Add custom report then switch to campaign')] })

    expect(toolOutput(prompts[1], 'add_source').value).toMatchObject({
      status: 'added',
      id: 'ads',
      streams: ['ad_placement'],
      streamsOff: ['campaign'],
      firstSync: { status: 'succeeded', tables: ['ads.ad_placement'] },
    })
    expect(toolOutput(prompts[2], 'set_source_streams').value).toMatchObject({
      id: 'ads',
      streamsOff: ['ad_placement'],
    })
    expect((await engine.sync(owner, 'ads')).status).toBe('succeeded')
    expect((await engine.query(owner, 'select clicks from ads.ad_placement')).rows).toEqual([{ clicks: 42 }])
    expect((await engine.query(owner, 'select id from ads.campaign')).rows).toEqual([{ id: 'c1' }])
  })

  test('add_source with picked streams on a typed-host template connector refuses before any discovery request', async () => {
    const secret = 'AGENT_HOST_SECRET_77'
    const hits: string[] = []
    const server = localServer((request) => {
      hits.push(request.url)
      return Response.json([{ id: 't1', title: 'Orders' }])
    })
    const url = `http://127.0.0.1:${server.port}`
    const script = [
      step({
        tool: 'add_source',
        input: { connector: 'hosted', name: 'Hosted', config: { url }, streams: ['order'] },
      }),
      step({ text: 'Needs user confirmation.' }),
    ]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const engine = await openTestEngine({
      networkAccess: 'private',
      languageModel: async () => model,
      blank: false,
    })
    await engine.saveConnector(owner, {
      id: 'hosted',
      name: 'Hosted',
      hosts: ['{{ config.url }}'],
      baseUrl: '{{ config.url }}',
      config: [
        { key: 'url', label: 'URL', type: 'string', required: true },
        { key: 'key', label: 'Key', type: 'secret', required: true },
      ],
      auth: { type: 'bearer', token: '{{ secrets.key }}' },
      streams: [
        {
          name: 'tab_meta',
          hidden: true,
          path: '/tabs',
          schema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
        },
      ],
      streamTemplates: [
        {
          id: 'tab',
          from: { type: 'stream', stream: 'tab_meta' },
          defaultSelected: false,
          name: '{{ item.title }}',
          sourceId: '{{ item.id }}',
          path: '/tabs/{{ item.id }}',
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
    await engine.saveConnectorTestSettings(owner, 'hosted', { config: { url }, secrets: { key: secret } })

    await converse(engine, { messages: [user('Add hosted orders')] })

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('Nothing is sent there until the user confirms the host on the Data page')
    expect(transcript).not.toContain(secret)
    expect(hits).toEqual([])
    expect((await workspaceOf(engine).sources()).map((s) => s.id)).toEqual(['demo'])
  })
})
