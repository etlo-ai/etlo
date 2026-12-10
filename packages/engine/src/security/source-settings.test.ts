import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from '../agent/agent.ts'
import { type Engine, UnconfirmedHosts } from '../engine.ts'
import {
  anyoneAs,
  cleanup,
  member,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
  onceForAllTests,
} from '../testing/harness.ts'
import { allConnectors } from '../testing/connectors.ts'
import { localServer, localTcpServer, step } from './fixtures.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine({ blank: false }))

describe('reading one dashboard or model', () => {
  function memberAgentPlaying(engine: Engine, script: ReturnType<typeof step>[]) {
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    return { agent: buildAgent(engine, model, { principal: member, timezone: UTC }), prompts }
  }

  test("a path-like or unknown id reads no file but the project's own definitions", async () => {
    const engine = await sharedEngine()
    const planted = { id: 'planted', title: 'PLANTED-42', blocks: [] }
    await writeFile(join(workspaceOf(engine).root, 'planted.json'), JSON.stringify(planted))
    await writeFile(join(workspaceOf(engine).root, 'planted.sql'), 'select 42 as planted_42')
    const ids = ['../planted', '../../planted', 'sales/../../planted', '/etc/passwd', 'nope']
    const reads = ids.flatMap((id) => [
      step({ tool: 'get_dashboard', input: { id } }),
      step({ tool: 'get_model', input: { name: id } }),
    ])
    const { agent, prompts } = memberAgentPlaying(engine, [...reads, step({ text: 'Done.' })])

    await (await agent.stream({ prompt: 'Read these' })).consumeStream()

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).not.toContain('PLANTED-42')
    expect(transcript).not.toContain('planted_42')
    expect(transcript).not.toContain('root:')
    expect(transcript.match(/Unknown dashboard/g)).toHaveLength(ids.length)
    expect(transcript.match(/Unknown model/g)).toHaveLength(ids.length)
  })

  test("are read tools: a member's agent gets them, and still none of the manage tools", async () => {
    const engine = await sharedEngine()
    const { agent, prompts } = memberAgentPlaying(engine, [
      step({ tool: 'get_dashboard', input: { id: 'sales' } }),
      step({ tool: 'get_model', input: { name: 'deals' } }),
      step({ tool: 'save_connector', input: { spec: { id: 'sneaky' } } }),
      step({ text: 'Done.' }),
    ])
    const tools = Object.keys(agent.tools)
    expect(tools).toEqual(
      expect.arrayContaining(['get_project', 'get_dashboard', 'get_model', 'get_connector', 'get_stream']),
    )
    const manage = [
      'search_community',
      'connector_reference',
      'save_connector',
      'save_stream',
      'remove_stream',
      'test_connector',
      'add_source',
      'sync_source',
      'sync_trace',
      'stop_sync',
      'delete_source',
      'delete_connector',
    ]
    for (const name of manage) expect(tools).not.toContain(name)

    await (await agent.stream({ prompt: 'Read the sales dashboard and the deals model' })).consumeStream()

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('"id":"open_pipeline","title":"Open pipeline"')
    expect(transcript).toContain('left join demo.owner o on o.id = d.owner_id')
    expect(transcript).toContain("unavailable tool 'save_connector'")
    expect(await workspaceOf(engine).connectorSpecs()).toEqual([])
  })
})

function selfHostedTool() {
  const keys: (string | null)[] = []
  const server = localServer((request) => {
    keys.push(request.headers.get('x-key'))
    const { pathname } = new URL(request.url)
    return pathname === '/api/me' ? Response.json({ id: 7, name: 'Acme' }) : Response.json([{ id: 1 }])
  })
  const spec = {
    id: 'tool',
    name: 'Tool',
    hosts: ['{{ config.url }}'],
    baseUrl: '{{ config.url }}/api',
    config: [
      { key: 'url', label: 'Address', type: 'string', required: true },
      { key: 'key', label: 'API key', type: 'secret', required: true },
    ],
    auth: { type: 'header', name: 'x-key', value: '{{ secrets.key }}' },
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  }
  return { keys, spec, url: `http://127.0.0.1:${server.port}`, other: `http://localhost:${server.port}` }
}

function selfHostedToolWithReads() {
  return withFormReads(selfHostedTool())
}

function withFormReads<Tool extends { spec: { config: object[]; streams: object[] } }>(tool: Tool) {
  const projects = {
    key: 'projects',
    label: 'Projects',
    type: 'list',
    options: { stream: 'project', value: '{{ record.id }}' },
  }
  const project = {
    name: 'project',
    hidden: true,
    path: '/projects',
    schema: { type: 'object', properties: { id: { type: 'integer' } } },
  }
  const me = {
    name: 'me',
    hidden: true,
    single: true,
    path: '/me',
    schema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
  }
  const spec = {
    ...tool.spec,
    config: [...tool.spec.config, projects],
    account: { stream: 'me', id: '{{ record.id }}', label: '{{ record.name }}' },
    streams: [...tool.spec.streams, project, me],
  }
  return { ...tool, spec }
}

describe('a host typed into a source’s settings', () => {
  const KEY = 'K3Y-SECRET-42'

  test('is refused until the user confirms it: by the route (409), the agent, and a sync after an edit', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url, other } = selfHostedTool()
    await engine.saveConnector(owner, spec)
    const asOwner = serveTestEngine(engine)
    const create = (body: unknown) =>
      fetch(`http://127.0.0.1:${asOwner.port}/api/sources`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const input = { name: 'Tool', connector: 'tool', config: { url, key: KEY } }

    const refused = await create(input)
    expect(refused.status).toBe(409)
    const { error } = (await refused.json()) as { error: string }
    expect(error).toContain('127.0.0.1')
    expect(error).not.toContain(KEY)
    expect((await create({ ...input, confirmedHosts: ['example.com'] })).status).toBe(409)

    await engine.saveConnectorTestSettings(owner, 'tool', { config: { url }, secrets: { key: KEY } })
    const script = [
      step({ tool: 'add_source', input: { connector: 'tool', name: 'Tool', config: { url } } }),
      step({ text: 'Done.' }),
    ]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const agent = buildAgent(engine, model, { principal: owner, timezone: UTC })
    expect(agent.tools.add_source.description).toContain('You cannot confirm a host typed into a setting')
    await (await agent.stream({ prompt: 'Add it' })).consumeStream()
    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('Nothing is sent there until the user confirms the host on the Data page')
    expect(transcript).not.toContain(KEY)
    expect(keys).toEqual([])
    expect((await workspaceOf(engine).sources()).map((source) => source.id)).toEqual([])

    expect((await create({ ...input, confirmedHosts: ['127.0.0.1'] })).status).toBe(201)
    expect((await engine.sync(owner, 'tool')).status).toBe('succeeded')
    const source = (await workspaceOf(engine).source('tool'))!
    await workspaceOf(engine).saveSource({ ...source, config: { url: other } })
    keys.length = 0
    const blocked = await engine.sync(owner, 'tool')
    expect(blocked.status).toBe('failed')
    expect(blocked.error).toContain('localhost, typed into its settings but not confirmed')
    expect(blocked.error).not.toContain(KEY)
    expect(keys).toEqual([])
  })

  test('a source file written by hand is never confirmed, not even by re-entering the key', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url } = selfHostedTool()
    await engine.saveConnector(owner, spec)
    await workspaceOf(engine).saveSource({ id: 'tool', name: 'Tool', connector: 'tool', config: { url } })
    await engine.saveConnectorTestSettings(owner, 'tool', { config: { url }, secrets: { key: KEY } })
    const blocked = await engine.sync(owner, 'tool')
    expect(blocked.status).toBe('failed')
    expect(blocked.error).toContain('127.0.0.1, typed into its settings but not confirmed')
    expect(keys).toEqual([])
  })

  test('secrets entered for one typed host are held back once the test settings name another', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url, other } = selfHostedTool()
    await engine.saveConnector(owner, spec)
    await engine.saveConnectorTestSettings(owner, 'tool', { config: { url }, secrets: { key: KEY } })
    expect((await engine.testConnector(owner, 'tool')).status).toBe('tested')
    expect(keys).toContain(KEY)

    await engine.saveConnectorTestSettings(owner, 'tool', { config: { url: other } })
    keys.length = 0
    await expect(engine.testConnector(owner, 'tool')).rejects.toThrow('now also reaches localhost')
    expect(keys).toEqual([])
  })

  test('on a private network is refused on a served engine, before anything is sent', async () => {
    const engine = await openTestEngine({ networkAccess: 'public' })
    const { keys, spec, url } = selfHostedTool()
    await engine.saveConnector(owner, spec)
    const input = {
      name: 'Tool',
      connector: 'tool',
      config: { url, key: KEY },
      confirmedHosts: ['127.0.0.1'],
    }
    await expect(engine.sourceHosts(owner, input)).rejects.toThrow('served to other machines')
    const refused = await engine.createSource(owner, input).catch((error: Error) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toContain('127.0.0.1 is a local or private address')
    expect((refused as Error).message).not.toContain(KEY)
    expect(keys).toEqual([])
  })

  test('a connector test with a private typed host on a served engine is refused before sending', async () => {
    const engine = await openTestEngine({ networkAccess: 'public' })
    const { keys, spec, url } = selfHostedTool()
    await engine.saveConnector(owner, spec)
    await engine.saveConnectorTestSettings(owner, 'tool', { config: { url }, secrets: { key: KEY } })
    const tested = await engine.testConnector(owner, 'tool').catch((error: Error) => error)
    expect(tested).toBeInstanceOf(Error)
    expect((tested as Error).message).toContain('127.0.0.1 is a local or private address')
    expect((tested as Error).message).toContain('served to other machines')
    expect((tested as Error).message).not.toContain(KEY)
    expect(keys).toEqual([])
  })

  test('POST /api/sources/hosts needs manage', async () => {
    const engine = await openTestEngine()
    const { spec, url } = selfHostedTool()
    await engine.saveConnector(owner, spec)
    const hosts = (port: number) =>
      fetch(`http://127.0.0.1:${port}/api/sources/hosts`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ connector: 'tool', config: { url, key: KEY } }),
      })
    expect((await hosts(serveTestEngine(engine, 't', anyoneAs(member)).port!)).status).toBe(403)
    expect((await hosts(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)).status).toBe(403)
    const shown = await hosts(serveTestEngine(engine).port!)
    expect(await shown.json()).toEqual({
      hosts: [{ host: '127.0.0.1', kind: 'typed', name: '127.0.0.1' }],
      scriptHosts: [],
      posts: [],
    })
  })
})

function tenantApi() {
  const keys: (string | null)[] = []
  const server = localServer((request) => {
    keys.push(request.headers.get('x-key'))
    return Response.json([{ id: 1 }])
  })
  const spec = {
    id: 'tenant',
    name: 'Tenant',
    hosts: ['127.0.0.1', '{{ config.subdomain }}.example.com'],
    baseUrl: `http://127.0.0.1:${server.port}`,
    config: [
      { key: 'subdomain', label: 'Subdomain', type: 'string', required: true },
      { key: 'key', label: 'API key', type: 'secret', required: true },
    ],
    auth: { type: 'header', name: 'x-key', value: '{{ secrets.key }}' },
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  }
  return { keys, spec }
}

describe('a test key a new source borrows', () => {
  const KEY = 'K3Y-SECRET-42'

  test("is refused when the agent's add_source names another subdomain than the test", async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { keys, spec } = tenantApi()
    await engine.saveConnector(owner, spec)
    await engine.saveConnectorTestSettings(owner, 'tenant', {
      config: { subdomain: 'mine' },
      secrets: { key: KEY },
    })
    const script = [
      step({
        tool: 'add_source',
        input: { connector: 'tenant', name: 'Other', config: { subdomain: 'other' } },
      }),
      step({ text: 'Done.' }),
    ]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    await (
      await buildAgent(engine, model, { principal: owner, timezone: UTC }).stream({ prompt: 'Add it' })
    ).consumeStream()
    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('Re-enter')
    expect(transcript).not.toContain(KEY)
    expect(keys).toEqual([])
    expect((await workspaceOf(engine).sources()).map((source) => source.id)).toEqual([])

    await engine.createSource(owner, { name: 'Mine', connector: 'tenant', config: { subdomain: 'mine' } })
    expect(keys).toContain(KEY)
  })

  test('is refused for another typed host, even confirmed, before anything is sent', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url, other } = selfHostedTool()
    await engine.saveConnector(owner, spec)
    await engine.saveConnectorTestSettings(owner, 'tool', { config: { url }, secrets: { key: KEY } })
    const input = { name: 'Tool', connector: 'tool', config: { url: other }, confirmedHosts: ['localhost'] }
    const refused = await engine.createSource(owner, input).catch((error: Error) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toContain('Re-enter')
    expect((refused as Error).message).not.toContain(KEY)
    expect(keys).toEqual([])
    expect((await workspaceOf(engine).sources()).map((source) => source.id)).toEqual([])
  })

  async function tenantWithTestKey() {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const api = withFormReads(tenantApi())
    await engine.saveConnector(owner, api.spec)
    await engine.saveConnectorTestSettings(owner, 'tenant', {
      config: { subdomain: 'mine' },
      secrets: { key: KEY },
    })
    return { engine, keys: api.keys }
  }

  async function toolWithTestKey() {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const tool = selfHostedToolWithReads()
    await engine.saveConnector(owner, tool.spec)
    await engine.saveConnectorTestSettings(owner, 'tool', {
      config: { url: tool.url },
      secrets: { key: KEY },
    })
    return { engine, keys: tool.keys, other: tool.other }
  }

  test("is refused to the form's options read for another subdomain than the test", async () => {
    const { engine, keys } = await tenantWithTestKey()
    const draft = { connector: 'tenant', config: { subdomain: 'other' }, field: 'projects' }
    const refused = await engine.fieldOptions(owner, draft).catch((error: Error) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toContain('Re-enter')
    expect((refused as Error).message).not.toContain(KEY)
    expect(keys).toEqual([])
    await engine.fieldOptions(owner, { ...draft, config: { subdomain: 'mine' } })
    expect(keys).toContain(KEY)
  })

  test("is refused to the form's account read for another subdomain than the test", async () => {
    const { engine, keys } = await tenantWithTestKey()
    const draft = { connector: 'tenant', config: { subdomain: 'other' } }
    const refused = await engine.sourceAccount(owner, draft).catch((error: Error) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toContain('Re-enter')
    expect((refused as Error).message).not.toContain(KEY)
    expect(keys).toEqual([])
  })

  test("is refused to the form's options read for another typed host, even confirmed", async () => {
    const { engine, keys, other } = await toolWithTestKey()
    const draft = {
      connector: 'tool',
      config: { url: other },
      confirmedHosts: ['localhost'],
      field: 'projects',
    }
    const refused = await engine.fieldOptions(owner, draft).catch((error: Error) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toContain('Re-enter')
    expect((refused as Error).message).not.toContain(KEY)
    expect(keys).toEqual([])
  })

  test("is refused to the form's account read for another typed host, even confirmed", async () => {
    const { engine, keys, other } = await toolWithTestKey()
    const draft = { connector: 'tool', config: { url: other }, confirmedHosts: ['localhost'] }
    const refused = await engine.sourceAccount(owner, draft).catch((error: Error) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toContain('Re-enter')
    expect((refused as Error).message).not.toContain(KEY)
    expect(keys).toEqual([])
  })
})

describe('a host and port typed into a source’s settings', () => {
  const PASSWORD = 'PGPASS-SECRET-42'

  function agentPlaying(engine: Engine, script: ReturnType<typeof step>[]) {
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    return { agent: buildAgent(engine, model, { principal: owner, timezone: UTC }), prompts }
  }

  test('is shown as one address with its port, refused until the user confirms that address, then dialed on the desktop', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const address = `127.0.0.1:${db.port}`
    const config = { host: '127.0.0.1', port: db.port, password: PASSWORD }
    const reach = await engine.sourceHosts(owner, { connector: 'test_dialing', config })
    expect(reach.hosts).toEqual([{ host: '127.0.0.1', kind: 'typed', port: db.port, name: address }])
    const input = { name: 'Database', connector: 'test_dialing', config }

    for (const confirmedHosts of [[], ['127.0.0.1'], [`127.0.0.1:${db.port + 1}`]]) {
      const refused = await engine
        .createSource(owner, { ...input, confirmedHosts })
        .catch((error: Error) => error)
      expect(refused).toBeInstanceOf(UnconfirmedHosts)
      expect((refused as Error).message).toContain(address)
      expect((refused as Error).message).not.toContain(PASSWORD)
    }
    expect(db.heard).toEqual([])

    await engine.createSource(owner, { ...input, confirmedHosts: [address] })
    expect(db.heard).toEqual([`password ${PASSWORD}`])
  })

  test('a confirmed host is dialed on no port but the confirmed one', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const other = localTcpServer()
    const input = {
      name: 'Database',
      connector: 'test_dialing',
      config: { host: '127.0.0.1', port: db.port, dialPort: other.port, password: PASSWORD },
      confirmedHosts: [`127.0.0.1:${db.port}`],
    }
    const refused = await engine.createSource(owner, input).catch((error: Error) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toContain(`tried to connect to 127.0.0.1:${other.port}`)
    expect((refused as Error).message).not.toContain(PASSWORD)
    expect(other.heard).toEqual([])
    expect(db.heard).toEqual([])
  })

  test('on a private network is refused on a served engine, confirmed or not, before anything is sent', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'public' })
    const db = localTcpServer()
    const config = { host: '127.0.0.1', port: db.port, password: PASSWORD }
    await expect(engine.sourceHosts(owner, { connector: 'test_dialing', config })).rejects.toThrow(
      'served to other machines',
    )
    const input = {
      name: 'Database',
      connector: 'test_dialing',
      config,
      confirmedHosts: [`127.0.0.1:${db.port}`],
    }
    const refused = await engine.createSource(owner, input).catch((error: Error) => error)
    expect((refused as Error).message).toContain('127.0.0.1 is a local or private address')
    expect((refused as Error).message).not.toContain(PASSWORD)
    expect(db.heard).toEqual([])
  })

  test("the agent's add_source can't confirm it", async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const config = { host: '127.0.0.1', port: db.port }
    const { agent, prompts } = agentPlaying(engine, [
      step({ tool: 'add_source', input: { connector: 'test_dialing', name: 'Database', config } }),
      step({ text: 'Done.' }),
    ])
    await (await agent.stream({ prompt: 'Add my database' })).consumeStream()
    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('Nothing is sent there until the user confirms the host on the Data page')
    expect(db.heard).toEqual([])
    expect((await workspaceOf(engine).sources()).map((source) => source.id)).toEqual([])
  })

  test("the agent's table tools reach only the address the user confirmed for the source, with its saved password", async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const other = localTcpServer()
    await engine.createSource(owner, {
      name: 'Shop',
      connector: 'test_picking',
      config: { host: '127.0.0.1', port: db.port, password: PASSWORD, tables: ['public.orders'] },
      confirmedHosts: [`127.0.0.1:${db.port}`],
    })
    db.heard.length = 0
    const elsewhere = { host: '127.0.0.1', port: other.port }
    const { agent, prompts } = agentPlaying(engine, [
      step({ tool: 'list_source_tables', input: { sourceId: 'shop', ...elsewhere } }),
      step({
        tool: 'add_source',
        input: {
          connector: 'test_picking',
          name: 'Elsewhere',
          config: { ...elsewhere, tables: ['public.orders'] },
        },
      }),
      step({ text: 'Done.' }),
    ])
    await (
      await agent.stream({ prompt: 'List the shop tables, then add the other database' })
    ).consumeStream()
    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('public.customers')
    expect(transcript).toContain(`127.0.0.1:${other.port}`)
    expect(transcript).not.toContain(PASSWORD)
    expect(db.heard).toEqual([`password ${PASSWORD}`])
    expect(other.heard).toEqual([])
    expect((await workspaceOf(engine).sources()).map((source) => source.id)).toEqual(['shop'])
  })

  test('a source file written or edited by hand is never confirmed', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const moved = localTcpServer()
    const config = { host: '127.0.0.1', port: db.port }
    await workspaceOf(engine).saveSource({
      id: 'written',
      name: 'Written',
      connector: 'test_dialing',
      config,
    })
    const written = await engine.sync(owner, 'written')
    expect(written.status).toBe('failed')
    expect(written.error).toContain(`127.0.0.1:${db.port}, typed into its settings but not confirmed`)

    const input = { name: 'Database', connector: 'test_dialing', config: { ...config, password: PASSWORD } }
    await engine.createSource(owner, { ...input, confirmedHosts: [`127.0.0.1:${db.port}`] })
    expect((await engine.sync(owner, 'database')).status).toBe('succeeded')
    const source = (await workspaceOf(engine).source('database'))!
    await workspaceOf(engine).saveSource({ ...source, config: { ...config, port: moved.port } })
    const edited = await engine.sync(owner, 'database')
    expect(edited.status).toBe('failed')
    expect(edited.error).toContain(`127.0.0.1:${moved.port}, typed into its settings but not confirmed`)
    expect(edited.error).not.toContain(PASSWORD)
    expect(moved.heard).toEqual([])
  })

  test('a connector test never dials the address in its test settings, which the agent may write', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const config = { host: '127.0.0.1', port: db.port }
    await engine.saveConnectorTestSettings(owner, 'test_dialing', { config, secrets: { password: PASSWORD } })
    const tested = await engine.testConnector(owner, 'test_dialing').catch((error: Error) => error)
    expect(tested).toBeInstanceOf(Error)
    expect((tested as Error).message).toContain(`127.0.0.1:${db.port}`)
    expect((tested as Error).message).toContain('add a source')
    expect((tested as Error).message).not.toContain(PASSWORD)
    expect(db.heard).toEqual([])
  })
})

describe('a connection test of a source not yet added', () => {
  const draftOf = (port: number, password: string) => ({
    connector: 'test_dialing',
    config: { host: '127.0.0.1', port, password },
  })

  test('dials only once the user confirmed the address, and the agent has no tool that runs one', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const draft = draftOf(db.port, 'PGPASS-SECRET-42')
    for (const confirmedHosts of [[], ['127.0.0.1'], [`127.0.0.1:${db.port + 1}`]]) {
      const refused = await engine
        .testSource(owner, { ...draft, confirmedHosts })
        .catch((error: Error) => error)
      expect(refused).toBeInstanceOf(UnconfirmedHosts)
      expect((refused as Error).message).not.toContain('PGPASS-SECRET-42')
    }
    expect(db.heard).toEqual([])
    const agent = buildAgent(engine, new MockLanguageModelV4({}), { principal: owner, timezone: UTC })
    expect(Object.keys(agent.tools).filter((tool) => /connection|test_source/.test(tool))).toEqual([])
  })

  test('masks the password in what each stage says, even one too short to mask as a value', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const tested = await engine.testSource(owner, {
      ...draftOf(db.port, 'pw1'),
      confirmedHosts: [`127.0.0.1:${db.port}`],
    })
    expect(tested).toEqual({
      status: 'passed',
      passed: [
        { stage: 'port', message: '127.0.0.1 answered' },
        { stage: 'sign-in', message: 'Signed in to postgres://etlo:***@127.0.0.1, which said ok' },
      ],
      notes: [],
    })
    expect(db.heard).toEqual(['password pw1'])
  })

  test('that fails names its stage, and adding the source then fails the same way and saves nothing', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } })
    const port = closed.port
    closed.stop(true)
    const confirmedHosts = [`127.0.0.1:${port}`]
    const tested = await engine.testSource(owner, { ...draftOf(port, 'PGPASS-SECRET-42'), confirmedHosts })
    expect(tested).toMatchObject({ status: 'failed', passed: [], failed: { stage: 'port' } })
    const input = { name: 'Database', ...draftOf(port, 'PGPASS-SECRET-42'), confirmedHosts }
    const refused = await engine.createSource(owner, input).catch((error: Error) => error)
    expect((refused as Error).message).toStartWith(`Nothing accepted a connection on 127.0.0.1:${port}`)
    expect((await workspaceOf(engine).sources()).map((source) => source.id)).toEqual([])
    expect(await engine.sourceSettings(owner, 'database').catch((error: Error) => error.message)).toContain(
      'Unknown source',
    )
  })

  test('POST /api/sources/test needs manage', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const body = JSON.stringify({
      ...draftOf(db.port, 'PGPASS-SECRET-42'),
      confirmedHosts: [`127.0.0.1:${db.port}`],
    })
    const tested = (port: number) =>
      fetch(`http://127.0.0.1:${port}/api/sources/test`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body,
      })
    expect((await tested(serveTestEngine(engine, 't', anyoneAs(member)).port!)).status).toBe(403)
    expect((await tested(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)).status).toBe(403)
    expect(db.heard).toEqual([])
    const answered = await tested(serveTestEngine(engine).port!)
    expect(await answered.json()).toMatchObject({ status: 'passed' })
    expect(db.heard).toEqual(['password PGPASS-SECRET-42'])
  })
})
