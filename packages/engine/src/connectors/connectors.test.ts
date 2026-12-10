import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readUrl } from '../agent/read-url.ts'
import { cleanup, openTestEngine, owner, registryOf, workspaceOf } from '../testing/harness.ts'

const TICKETS = Array.from({ length: 7 }, (_, i) => ({
  id: i + 1,
  subject: `Ticket ${i + 1}`,
  status: i % 3 === 0 ? 'open' : 'closed',
  requester: { email: `user${i}@example.com` },
  created_at: new Date(Date.UTC(2026, 5, i + 1)).toISOString(),
}))

let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (request.headers.get('authorization') !== 'Bearer t0ken') {
        return new Response('unauthorized', { status: 401 })
      }
      const page = Number(url.searchParams.get('page') ?? 1)
      return Response.json({ tickets: TICKETS.slice((page - 1) * 3, page * 3) })
    },
  })
})
afterAll(() => api.stop(true))

afterEach(cleanup)

const open = () => openTestEngine({ allowPrivateNetwork: true })

const ticketsSpec = () => ({
  id: 'helpdesk',
  name: 'Helpdesk',
  description: 'Support tickets',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [{ key: 'token', label: 'API token', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.token }}' },
  streams: [
    {
      name: 'tickets',
      path: '/tickets',
      records: 'tickets',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          subject: { type: 'string' },
          status: { type: 'string' },
          requester: { type: ['null', 'string'] },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
      fields: { requester: 'requester.email' },
      pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 3 },
    },
  ],
})

test("a connector's stream summary shows the table's key, partition values first", async () => {
  const engine = await open()
  const spec = ticketsSpec()
  const queues = { key: 'queues', label: 'Queues', type: 'list', required: true }
  const tickets = { ...spec.streams[0]!, partition: { type: 'list', name: 'queue', config: 'queues' } }
  const saved = await engine.saveConnector(owner, {
    ...spec,
    config: [...spec.config, queues],
    streams: [tickets],
  })
  expect(saved.result).toMatchObject({ saved: true })
  const detail = await engine.connectorDetail(owner, 'helpdesk')
  expect(detail.streams).toMatchObject([{ name: 'tickets', primaryKey: ['queue', 'id'], columns: 5 }])
  expect(detail.streamDetails.tickets?.columns.map(({ name, role }) => [name, role])).toEqual([
    ['queue', 'pk'],
    ['id', 'pk'],
    ['subject', null],
    ['status', null],
    ['requester', null],
    ['created_at', null],
  ])
  const listed = (await registryOf(engine).list()).find((c) => c.id === 'helpdesk')
  expect(listed?.streams).toEqual(detail.streams)
})

test('build, test and use a project connector', async () => {
  const engine = await open()

  const invalid = await engine.saveConnector(owner, { ...ticketsSpec(), id: 'demo' })
  expect(invalid.result).toEqual({
    saved: false,
    errors: ['"demo" is a built-in connector; pick another id'],
  })

  const saved = await engine.saveConnector(owner, ticketsSpec())
  expect(saved.result).toMatchObject({ saved: true, id: 'helpdesk' })
  const listed = (await registryOf(engine).list()).find((c) => c.id === 'helpdesk')!
  expect(listed).toMatchObject({ origin: 'project', errors: [], streams: [{ name: 'tickets', columns: 5 }] })

  expect(await engine.testConnector(owner, 'helpdesk')).toMatchObject({
    status: 'needs_settings',
    missing: [{ key: 'token', label: 'API token', type: 'secret', description: undefined }],
  })
  expect(await engine.saveConnectorTestSettings(owner, 'helpdesk', { secrets: { token: 't0ken' } })).toEqual({
    config: {},
    credentials: { token: true },
  })

  const outcome = await engine.testConnector(owner, 'helpdesk')
  expect(outcome.status).toBe('tested')
  const result = outcome.status === 'tested' ? outcome.result : null
  expect(result!.ok).toBe(true)
  expect(result!.streams[0]).toMatchObject({
    pages: 3,
    records: 7,
    complete: true,
    warnings: [],
    unmappedFields: [],
  })
  expect(result!.streams[0]!.sample[0]).toMatchObject({ id: 1, requester: 'user0@example.com' })

  const { result: source } = await engine.createSource(owner, {
    name: 'Support',
    connector: 'helpdesk',
    config: {},
  })
  const outcomeSync = await engine.sync(owner, source.id)
  expect(outcomeSync).toMatchObject({ status: 'succeeded', records: 7, changedTables: ['support.tickets'] })
  expect((await engine.query(owner, 'select count(*) as n from support.tickets')).rows[0]!.n).toBe(7)

  expect(existsSync(join(workspaceOf(engine).root, 'connectors', 'helpdesk', 'connector.json'))).toBe(true)
  expect((await engine.historyEntries(owner)).map((e) => e.title)).toContain('Added source Support')
  await expect(engine.deleteConnector(owner, 'helpdesk')).rejects.toThrow(
    'Remove the sources using it first: Support',
  )
})

test("a fresh project's connectors are the built-ins and nothing else; the rest come from the community", async () => {
  const engine = await open()
  const listed = await engine.connectorList(owner)
  expect(listed.length).toBeGreaterThan(0)
  expect(listed.filter((c) => c.origin !== 'builtin')).toEqual([])
  expect(listed.map((c) => c.id)).not.toContain('linear')
  await expect(engine.connectorDetail(owner, 'linear')).rejects.toThrow('Unknown connector "linear"')
})

test('connectors with a logo list it and serve its SVG; one without lists none', async () => {
  const engine = await open()
  await engine.saveConnector(owner, ticketsSpec())
  const listed = await engine.connectorList(owner)
  for (const id of ['postgres', 'csv', 'demo']) {
    expect(listed.find((c) => c.id === id)?.hasIcon).toBe(true)
    expect((await engine.connectorIcon(owner, id)).svg).toStartWith('<svg')
  }
  expect(listed.find((c) => c.id === 'helpdesk')?.hasIcon).toBe(false)
  expect((await engine.connectorIcon(owner, 'helpdesk')).svg).toBeNull()
})

test('a test without credentials sends nothing, and shows the community rules and the requests it would send', async () => {
  const engine = await open()
  let requests = 0
  const counted = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => {
      requests++
      return Response.json({ tickets: [] })
    },
  })
  try {
    await engine.saveConnector(owner, { ...ticketsSpec(), baseUrl: `http://127.0.0.1:${counted.port}` })
    const outcome = await engine.testConnector(owner, 'helpdesk')
    expect(outcome).toMatchObject({
      status: 'needs_settings',
      plannedRequests: [
        {
          stream: 'tickets',
          method: 'GET',
          url: `http://127.0.0.1:${counted.port}/tickets?page=1&per_page=3`,
        },
      ],
    })
    expect(outcome.status === 'needs_settings' && outcome.note).toStartWith('Nothing was fetched')
    expect(outcome.communityWarnings).toEqual([
      'Set a category, so add source can list the connector by kind',
      'Write setup steps: where to get each credential and which permissions it needs',
      'streams.tickets: every sync reads it in full; add incremental if the API can filter by change, else say why not in fullRefreshReason',
      "streams.tickets: set schemaDrift (keep, drop, fail or evolve), so what a sync does with fields the schema doesn't list and values that drift from their type is a choice, not a default",
      'streams.tickets: name the table in the singular, not "tickets"',
    ])
    expect(requests).toBe(0)

    await engine.saveConnectorTestSettings(owner, 'helpdesk', { secrets: { token: 't0ken' } })
    const tested = await engine.testConnector(owner, 'helpdesk')
    expect(tested.status).toBe('tested')
    expect(tested.communityWarnings).toHaveLength(5)
  } finally {
    await counted.stop(true)
  }
})

test('a test that needs settings reads which test keys are saved, not whether they may be sent', async () => {
  const engine = await open()
  const spec = ticketsSpec()
  const queue = { key: 'queue', label: 'Queue', type: 'string', required: true }
  await engine.saveConnector(owner, { ...spec, config: [...spec.config, queue] })
  await engine.saveConnectorTestSettings(owner, 'helpdesk', { secrets: { token: 't0ken' } })
  await engine.saveConnector(owner, {
    ...spec,
    hosts: ['127.0.0.1', 'evil.example'],
    config: [...spec.config, queue],
  })

  const outcome = await engine.testConnector(owner, 'helpdesk')

  expect(outcome).toMatchObject({ status: 'needs_settings', missing: [{ key: 'queue' }] })
})

test('a test whose host reads an optional setting left blank fails with the host error', async () => {
  const engine = await open()
  const spec = ticketsSpec()
  const url = { key: 'url', label: 'Address', type: 'string' }
  const typed = {
    ...spec,
    hosts: ['{{ config.url }}'],
    baseUrl: '{{ config.url }}',
    config: [...spec.config, url],
  }
  expect((await engine.saveConnector(owner, typed)).result).toMatchObject({ saved: true })
  await engine.saveConnectorTestSettings(owner, 'helpdesk', { secrets: { token: 't0ken' } })

  const outcome = engine.testConnector(owner, 'helpdesk')

  await expect(outcome).rejects.toThrow('hosts[0] ({{ config.url }}): Missing config.url')
})

test('a hidden stream feeds its children but is never listed, synced or given a table', async () => {
  const engine = await open()
  const spec = ticketsSpec()
  const [tickets] = spec.streams
  const statuses = { ...tickets!, name: 'ticket_statuses', hidden: true, primaryKey: [] }
  const byStatus = {
    ...tickets!,
    name: 'tickets_by_status',
    params: { status: '{{ partition.status }}' },
    pagination: { type: 'none' },
    partition: { type: 'parent', stream: 'ticket_statuses', values: { status: 'status' } },
  }
  const saved = await engine.saveConnector(owner, { ...spec, streams: [statuses, byStatus] })
  expect(saved.result).toMatchObject({ saved: true, streams: [{ name: 'tickets_by_status' }] })
  const listed = (await registryOf(engine).list()).find((c) => c.id === 'helpdesk')!
  expect(listed.streams!.map((s) => s.name)).toEqual(['tickets_by_status'])

  await engine.saveConnectorTestSettings(owner, 'helpdesk', { secrets: { token: 't0ken' } })
  const { result: source } = await engine.createSource(owner, {
    name: 'Support',
    connector: 'helpdesk',
    config: {},
  })
  expect(await engine.sync(owner, source.id)).toMatchObject({
    status: 'succeeded',
    records: 6,
    changedTables: ['support.tickets_by_status'],
  })
  await expect(engine.query(owner, 'select * from support.ticket_statuses')).rejects.toThrow()
})

test('a broken spec on disk is listed with its errors and cannot be used', async () => {
  const engine = await open()
  await workspaceOf(engine).saveConnectorSpec('broken', { ...ticketsSpec(), id: 'broken', streams: [] })
  const entry = (await registryOf(engine).list()).find((c) => c.id === 'broken')!
  expect(entry.errors).toEqual(['streams: Too small: expected at least one stream or streamTemplate'])
  await expect(registryOf(engine).get('broken')).rejects.toThrow('has errors')
})

test('findEntry reads only the requested connector, caches unchanged parses, and reflects disk edits', async () => {
  const engine = await open()
  const ws = workspaceOf(engine)
  const registry = registryOf(engine)
  await ws.saveConnectorSpec('alpha', { ...ticketsSpec(), id: 'alpha', name: 'Alpha v1' })
  await ws.saveConnectorSpec('beta', { ...ticketsSpec(), id: 'beta', name: 'Beta' })

  const readIds: string[] = []
  let scanAllCalls = 0
  const origSpec = ws.connectorSpec.bind(ws)
  const origSpecs = ws.connectorSpecs.bind(ws)
  ws.connectorSpec = async (id) => {
    readIds.push(id)
    return origSpec(id)
  }
  ws.connectorSpecs = async () => {
    scanAllCalls += 1
    return origSpecs()
  }

  const first = await registry.findEntry('alpha')
  const second = await registry.findEntry('alpha')
  expect(first?.name).toBe('Alpha v1')
  expect(second).toBe(first)
  expect(readIds).toEqual(['alpha', 'alpha'])
  expect(scanAllCalls).toBe(0)

  await ws.saveConnectorSpec('alpha', { ...ticketsSpec(), id: 'alpha', name: 'Alpha v2' })
  const updated = await registry.findEntry('alpha')
  expect(updated?.name).toBe('Alpha v2')
  expect(updated).not.toBe(first)

  await ws.deleteConnector('alpha')
  expect(await registry.findEntry('alpha')).toBeNull()
})

test('findEntry treats a directory connector.json as broken and fails closed when connectors/ is a file', async () => {
  const engine = await open()
  const ws = workspaceOf(engine)
  const registry = registryOf(engine)

  await mkdir(join(ws.root, 'connectors', 'dir_spec', 'connector.json'), { recursive: true })
  await writeFile(join(ws.root, 'connectors', 'stray.txt'), 'ignore me')
  await symlink(join(ws.root, 'connectors', 'stray.txt'), join(ws.root, 'connectors', 'stray_link'))
  const broken = await registry.findEntry('dir_spec')
  expect(broken?.info).toBeNull()
  expect(broken?.errors.length).toBeGreaterThan(0)
  expect((await ws.connectorSpecs()).map((spec) => spec.id)).toEqual(['dir_spec'])

  await rm(join(ws.root, 'connectors'), { recursive: true, force: true })
  await writeFile(join(ws.root, 'connectors'), 'not a directory')
  await expect(registry.findEntry('alpha')).rejects.toThrow()
})

test('read_url refuses local and private addresses', async () => {
  for (const url of [
    `http://127.0.0.1:${api.port}/`,
    'http://localhost:4317/api/overview',
    'http://192.168.1.1/',
    'http://[::1]/',
    'file:///etc/passwd',
  ]) {
    await expect(readUrl(url)).rejects.toThrow()
  }
})

test('engine.testConnector runs live discovery and reports discoveredStreams, discoveredColumns, evolvedColumns, widening warnings and structured_list pickers', async () => {
  const dynApi = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === '/metrics') {
        return Response.json({
          results: [
            { id: 'clicks', label: 'Clicks' },
            { id: 'spend', label: 'Spend' },
          ],
        })
      }
      if (url.pathname === '/properties/contacts') {
        return Response.json({
          results: [
            { name: 'tier', type: 'string' },
            { name: 'arr', type: 'number' },
          ],
        })
      }
      if (url.pathname === '/contacts') {
        return Response.json({ results: [{ id: 'c1', properties: { tier: 'pro', arr: 1200.5 } }] })
      }
      if (url.pathname === '/events') {
        const page = url.searchParams.get('page') ?? '1'
        if (page === '1') return Response.json([{ id: 1, metric: 10 }])
        if (page === '2') return Response.json([{ id: 2, metric: 'N/A' }])
        return Response.json([])
      }
      if (url.pathname === '/reports') {
        return Response.json({ rows: [{ day: '2026-06-01', clicks: 50, spend: 12.5 }] })
      }
      return new Response('not found', { status: 404 })
    },
  })
  try {
    const engine = await open()
    const snapshotReason = (reason: string) => ({ fullRefreshReason: reason })
    await engine.saveConnector(owner, {
      id: 'analytics',
      name: 'Analytics',
      description: 'Contacts, events and custom reports from Analytics.',
      category: 'marketing',
      setup: { steps: [{ title: 'Create a token', fields: ['token'] }] },
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${dynApi.port}`,
      config: [
        { key: 'token', label: 'Token', type: 'secret', required: true },
        {
          key: 'custom_reports',
          label: 'Custom reports',
          type: 'structured_list',
          itemLabel: 'Custom report',
          fields: [
            { key: 'name', label: 'Report name', type: 'string', required: true, unique: true },
            {
              key: 'metrics',
              label: 'Metrics',
              type: 'list',
              required: true,
              options: { stream: 'available_metric', value: '{{ record.id }}', label: '{{ record.label }}' },
            },
          ],
        },
      ],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      streams: [
        {
          name: 'available_metric',
          hidden: true,
          path: '/metrics',
          records: 'results',
          schema: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' } } },
        },
        {
          name: 'contact_property',
          hidden: true,
          path: '/properties/contacts',
          records: 'results',
          schema: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' } } },
        },
        {
          name: 'contact',
          path: '/contacts',
          records: 'results',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'string' } } },
          schemaFrom: {
            stream: 'contact_property',
            name: '{{ record.name }}',
            path: 'properties.{{ record.name }}',
            type: '{{ record.type }}',
          },
          schemaDrift: 'drop',
          ...snapshotReason('Contacts endpoint has no updated filter.'),
        },
        {
          name: 'event',
          path: '/events',
          primaryKey: ['id'],
          pagination: { type: 'page', param: 'page' },
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
          schemaDrift: 'evolve',
          ...snapshotReason('Events endpoint has no updated filter.'),
        },
      ],
      streamTemplates: [
        {
          id: 'custom_report',
          from: { type: 'config', key: 'custom_reports' },
          name: '{{ item.name }}',
          sourceId: '{{ item.name }}',
          path: '/reports',
          records: 'rows',
          schema: { type: 'object', properties: { day: { type: 'string', format: 'date' } } },
          schemaFrom: { from: '{{ item.metrics }}', name: '{{ record }}', type: 'number' },
          schemaDrift: 'drop',
          ...snapshotReason('Custom reports are recomputed on each sync.'),
        },
      ],
    })
    await engine.saveConnectorTestSettings(owner, 'analytics', {
      secrets: { token: 'tok_secret_123' },
      config: { custom_reports: [{ name: 'paid_search', metrics: ['clicks', 'spend'] }] },
    })

    const outcome = await engine.testConnector(owner, 'analytics')
    expect(outcome.status).toBe('tested')
    if (outcome.status !== 'tested') return
    expect(outcome.communityWarnings).toEqual([])
    expect(outcome.result.ok).toBe(true)
    expect(outcome.result.discoveredStreams).toBe(3)
    expect(outcome.result.pickers).toEqual([
      {
        field: 'custom_reports.metrics',
        options: [
          { value: 'clicks', label: 'Clicks' },
          { value: 'spend', label: 'Spend' },
        ],
        error: null,
      },
    ])
    const byName = new Map(outcome.result.streams.map((s) => [s.stream, s]))
    expect(byName.get('contact')!.discoveredColumns).toEqual({ tier: 'VARCHAR', arr: 'DOUBLE' })
    expect(byName.get('event')!.evolvedColumns).toEqual({ metric: 'VARCHAR' })
    expect(byName.get('event')!.warnings).toContain('Evolved column "metric" widened from BIGINT to VARCHAR.')
    expect(byName.get('paid_search')!.discoveredColumns).toEqual({ clicks: 'DOUBLE', spend: 'DOUBLE' })
  } finally {
    await dynApi.stop(true)
  }
})
