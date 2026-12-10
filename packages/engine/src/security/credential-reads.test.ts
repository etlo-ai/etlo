import { afterEach, describe, expect, test } from 'bun:test'
import { type Principal } from '../auth/principal.ts'
import { type Engine } from '../engine.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  member,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
} from '../testing/harness.ts'
import { allConnectors, PICKABLE_TABLES } from '../testing/connectors.ts'
import { localServer, localTcpServer } from './fixtures.ts'

afterEach(cleanup)

describe("loading a setting's options", () => {
  const KEY = 'K3Y-SECRET-42'

  function pickerTool() {
    const keys: (string | null)[] = []
    const server = localServer((request) => {
      const key = request.headers.get('x-key')
      keys.push(key)
      if (key !== KEY) return new Response(`unknown key ${key}`, { status: 401 })
      return Response.json([{ id: 'p1' }])
    })
    const spec = {
      id: 'tool',
      name: 'Tool',
      hosts: ['{{ config.url }}'],
      baseUrl: '{{ config.url }}/api',
      config: [
        { key: 'url', label: 'Address', type: 'string', required: true },
        { key: 'key', label: 'API key', type: 'secret', required: true },
        {
          key: 'projects',
          label: 'Projects',
          type: 'list',
          options: { stream: 'project', value: '{{ record.id }}' },
        },
      ],
      auth: { type: 'header', name: 'x-key', value: '{{ secrets.key }}' },
      streams: [
        {
          name: 'project',
          hidden: true,
          path: '/projects',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
        {
          name: 'item',
          path: '/projects/{{ partition.project }}/items',
          partition: { type: 'list', name: 'project', config: 'projects' },
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    }
    return { keys, spec, url: `http://127.0.0.1:${server.port}`, other: `http://localhost:${server.port}` }
  }

  function optionsRoute(engine: Engine, as: Principal, url: string) {
    const served = serveTestEngine(engine, 't', anyoneAs(as))
    return (key: string, confirmedHosts?: string[]) =>
      fetch(`http://127.0.0.1:${served.port}/api/sources/options`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ connector: 'tool', config: { url, key }, field: 'projects', confirmedHosts }),
      })
  }

  test('POST /api/sources/options needs manage', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url } = pickerTool()
    await engine.saveConnector(owner, spec)
    expect((await optionsRoute(engine, member, url)(KEY, ['127.0.0.1'])).status).toBe(403)
    expect((await optionsRoute(engine, viewer, url)(KEY, ['127.0.0.1'])).status).toBe(403)
    expect(keys).toEqual([])
    const loaded = await optionsRoute(engine, admin, url)(KEY, ['127.0.0.1'])
    expect(await loaded.json()).toEqual({
      status: 'loaded',
      options: [{ value: 'p1', label: 'p1' }],
      complete: true,
    })
  })

  test('a host typed into the settings is refused (409) until confirmed, before the key is sent', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url } = pickerTool()
    await engine.saveConnector(owner, spec)
    const load = optionsRoute(engine, owner, url)
    const refused = await load(KEY)
    expect(refused.status).toBe(409)
    const { error } = (await refused.json()) as { error: string }
    expect(error).toContain('127.0.0.1')
    expect(error).not.toContain(KEY)
    expect((await load(KEY, ['example.com'])).status).toBe(409)
    expect(keys).toEqual([])
    const hosts = await engine.sourceHosts(owner, { connector: 'tool', config: { url } })
    expect(hosts).toEqual({
      hosts: [{ host: '127.0.0.1', kind: 'typed', name: '127.0.0.1' }],
      scriptHosts: [],
      posts: [],
    })
  })

  test("a saved source's key is never answered, and goes only to the hosts it was entered for", async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url, other } = pickerTool()
    await engine.saveConnector(owner, spec)
    const config = { url, key: KEY }
    await engine.createSource(owner, {
      name: 'Tool',
      connector: 'tool',
      config,
      confirmedHosts: ['127.0.0.1'],
    })
    await engine.sync(owner, 'tool')
    keys.length = 0
    const load = (body: object) =>
      engine.fieldOptions(owner, {
        connector: 'tool',
        source: 'tool',
        field: 'projects',
        config: {},
        ...body,
      })
    const served = serveTestEngine(engine, 't', anyoneAs(owner))
    const loaded = await fetch(`http://127.0.0.1:${served.port}/api/sources/options`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ connector: 'tool', source: 'tool', field: 'projects', config: {} }),
    })
    const text = await loaded.text()
    expect(JSON.parse(text)).toMatchObject({ status: 'loaded' })
    expect(text).not.toContain(KEY)
    expect(keys).toEqual([KEY])
    keys.length = 0

    const moved = load({ config: { url: other }, confirmedHosts: ['localhost'] })
    await expect(moved).rejects.toThrow('Re-enter')
    await expect(moved).rejects.not.toThrow(KEY)
    expect(keys).toEqual([])
    const reentered = await load({ config: { url: other, key: KEY }, confirmedHosts: ['localhost'] })
    expect(reentered).toMatchObject({ status: 'loaded' })
    expect(keys).toEqual([KEY])
  })

  test('a refused key the API quotes back is masked in the credential error', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { spec, url } = pickerTool()
    await engine.saveConnector(owner, spec)
    const wrong = 'WRONG-K3Y-77'
    const answer = await optionsRoute(engine, owner, url)(wrong, ['127.0.0.1'])
    const outcome = (await answer.json()) as { status: string; message: string }
    expect(outcome.status).toBe('refused')
    expect(outcome.message).toContain('401')
    expect(outcome.message).not.toContain(wrong)
  })
})

describe("reading a credential's account", () => {
  const KEY = 'K3Y-SECRET-43'

  function accountTool() {
    const keys: (string | null)[] = []
    const server = localServer((request) => {
      const key = request.headers.get('x-key')
      keys.push(key)
      if (key !== KEY) return new Response(`unknown key ${key}`, { status: 401 })
      return Response.json({ id: 7, name: 'Acme' })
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
      account: { stream: 'me', id: '{{ record.id }}', label: '{{ record.name }}' },
      streams: [
        {
          name: 'me',
          hidden: true,
          single: true,
          path: '/me',
          schema: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } },
        },
        {
          name: 'item',
          path: '/items',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    }
    return { keys, spec, url: `http://127.0.0.1:${server.port}`, other: `http://localhost:${server.port}` }
  }

  function accountRoute(engine: Engine, as: Principal, url: string) {
    const served = serveTestEngine(engine, 't', anyoneAs(as))
    return (key: string, confirmedHosts?: string[]) =>
      fetch(`http://127.0.0.1:${served.port}/api/sources/account`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ connector: 'tool', config: { url, key }, confirmedHosts }),
      })
  }

  test('POST /api/sources/account needs manage', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url } = accountTool()
    await engine.saveConnector(owner, spec)
    expect((await accountRoute(engine, member, url)(KEY, ['127.0.0.1'])).status).toBe(403)
    expect((await accountRoute(engine, viewer, url)(KEY, ['127.0.0.1'])).status).toBe(403)
    expect(keys).toEqual([])
    const loaded = await accountRoute(engine, admin, url)(KEY, ['127.0.0.1'])
    expect(await loaded.json()).toEqual({ status: 'loaded', account: { id: '7', label: 'Acme' } })
  })

  test('a host typed into the settings is refused (409) until confirmed, before the key is sent', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url } = accountTool()
    await engine.saveConnector(owner, spec)
    const read = accountRoute(engine, owner, url)
    const refused = await read(KEY)
    expect(refused.status).toBe(409)
    const { error } = (await refused.json()) as { error: string }
    expect(error).not.toContain(KEY)
    expect((await read(KEY, ['example.com'])).status).toBe(409)
    expect(keys).toEqual([])
  })

  test("a saved source's key is never answered, and goes only to the hosts it was entered for", async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { keys, spec, url, other } = accountTool()
    await engine.saveConnector(owner, spec)
    const config = { url, key: KEY }
    await engine.createSource(owner, {
      name: 'Tool',
      connector: 'tool',
      config,
      confirmedHosts: ['127.0.0.1'],
    })
    await engine.sync(owner, 'tool')
    keys.length = 0
    const read = (body: object) =>
      engine.sourceAccount(owner, { connector: 'tool', source: 'tool', config: {}, ...body })
    const served = serveTestEngine(engine, 't', anyoneAs(owner))
    const loaded = await fetch(`http://127.0.0.1:${served.port}/api/sources/account`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ connector: 'tool', source: 'tool', config: {} }),
    })
    const text = await loaded.text()
    expect(JSON.parse(text)).toEqual({ status: 'loaded', account: { id: '7', label: 'Acme' } })
    expect(text).not.toContain(KEY)
    keys.length = 0

    const moved = read({ config: { url: other }, confirmedHosts: ['localhost'] })
    await expect(moved).rejects.toThrow('Re-enter')
    await expect(moved).rejects.not.toThrow(KEY)
    expect(keys).toEqual([])
    const reentered = await read({ config: { url: other, key: KEY }, confirmedHosts: ['localhost'] })
    expect(reentered).toMatchObject({ status: 'loaded' })
    expect(keys).toEqual([KEY])
  })

  test('a refused key the API quotes back is masked in the credential error', async () => {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const { spec, url } = accountTool()
    await engine.saveConnector(owner, spec)
    const wrong = 'WRONG-K3Y-78'
    const answer = await accountRoute(engine, owner, url)(wrong, ['127.0.0.1'])
    const outcome = (await answer.json()) as { status: string; message: string }
    expect(outcome.status).toBe('refused')
    expect(outcome.message).toContain('401')
    expect(outcome.message).not.toContain(wrong)
  })
})

describe("listing a database's tables", () => {
  const PASSWORD = 'pg-PASSW0RD-91'

  function tablesRoute(engine: Engine, as: Principal) {
    const served = serveTestEngine(engine, 't', anyoneAs(as))
    return (body: object) =>
      fetch(`http://127.0.0.1:${served.port}/api/sources/tables`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ connector: 'test_picking', ...body }),
      })
  }

  const typed = (port: number) => ({ host: '127.0.0.1', port, password: PASSWORD })

  test('POST /api/sources/tables needs manage', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const body = { config: typed(db.port), confirmedHosts: [`127.0.0.1:${db.port}`] }
    expect((await tablesRoute(engine, member)(body)).status).toBe(403)
    expect((await tablesRoute(engine, viewer)(body)).status).toBe(403)
    expect(db.heard).toEqual([])
    const loaded = await tablesRoute(engine, admin)(body)
    expect(await loaded.json()).toEqual({ status: 'loaded', tables: PICKABLE_TABLES })
    expect(db.heard).toEqual([`password ${PASSWORD}`])
  })

  test('a host and port typed into the settings are refused (409) until confirmed together, before the password is sent', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const list = tablesRoute(engine, owner)
    for (const confirmedHosts of [[], ['127.0.0.1'], [`127.0.0.1:${db.port + 1}`]]) {
      const refused = await list({ config: typed(db.port), confirmedHosts })
      expect(refused.status).toBe(409)
      const { error } = (await refused.json()) as { error: string }
      expect(error).toContain(`127.0.0.1:${db.port}`)
      expect(error).not.toContain(PASSWORD)
    }
    expect(db.heard).toEqual([])
  })

  test('a password the server quotes back is masked in the error', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer('no such role')
    const answer = await tablesRoute(
      engine,
      owner,
    )({
      config: typed(db.port),
      confirmedHosts: [`127.0.0.1:${db.port}`],
    })
    const text = await answer.text()
    expect(JSON.parse(text)).toMatchObject({ status: 'failed' })
    expect(text).toContain('no such role')
    expect(text).not.toContain(PASSWORD)
  })

  test("a saved source's tables are listed with its own password, which goes only to its confirmed address", async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const other = localTcpServer()
    await engine.createSource(owner, {
      name: 'Shop',
      connector: 'test_picking',
      config: { ...typed(db.port), tables: ['public.orders'] },
      confirmedHosts: [`127.0.0.1:${db.port}`],
    })
    db.heard.length = 0
    const list = tablesRoute(engine, owner)
    const saved = await list({ source: 'shop', config: {} })
    const text = await saved.text()
    expect(JSON.parse(text)).toEqual({ status: 'loaded', tables: PICKABLE_TABLES })
    expect(text).not.toContain(PASSWORD)
    expect(db.heard).toEqual([`password ${PASSWORD}`])

    const moved = await list({
      source: 'shop',
      config: { port: other.port },
      confirmedHosts: [`127.0.0.1:${other.port}`],
    })
    const { error } = (await moved.json()) as { error: string }
    expect(error).toContain('Re-enter')
    expect(error).not.toContain(PASSWORD)
    expect(other.heard).toEqual([])
  })
})
