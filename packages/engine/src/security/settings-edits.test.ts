import { afterEach, describe, expect, test } from 'bun:test'
import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { NotAMember, type Principal } from '../auth/principal.ts'
import { type Engine } from '../engine.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  member,
  openTestEngine,
  owner,
  serveTestEngine,
  serveTestWorkspaces,
  viewer,
  workspaceOf,
  onceForAllTests,
} from '../testing/harness.ts'
import { allConnectors } from '../testing/connectors.ts'
import { localServer, localTcpServer } from './fixtures.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine())

describe("editing a source's settings", () => {
  const KEY = 'K3Y-SECRET-44'

  function editedTool() {
    const keys: (string | null)[] = []
    const server = localServer((request) => {
      const key = request.headers.get('x-key')
      keys.push(key)
      if (key !== KEY) return new Response(`unknown key ${key}`, { status: 401 })
      const url = new URL(request.url)
      return url.pathname === '/api/me' ? Response.json({ id: 7, name: 'Acme' }) : Response.json([{ id: 1 }])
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

  async function toolSource() {
    const engine = await openTestEngine({ networkAccess: 'private' })
    const tool = editedTool()
    await engine.saveConnector(owner, tool.spec)
    const config = { url: tool.url, key: KEY }
    await engine.createSource(owner, {
      name: 'Tool',
      connector: 'tool',
      config,
      confirmedHosts: ['127.0.0.1'],
    })
    await engine.sync(owner, 'tool')
    tool.keys.length = 0
    return { engine, ...tool }
  }

  function settingsRoute(engine: Engine, as: Principal) {
    const served = serveTestEngine(engine, 't', anyoneAs(as))
    const url = `http://127.0.0.1:${served.port}/api/sources/tool/settings`
    const headers = { authorization: 'Bearer t', 'content-type': 'application/json' }
    return {
      get: () => fetch(url, { headers }),
      put: (body: unknown) => fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) }),
    }
  }

  test('GET and PUT /api/sources/:id/settings need manage, and no answer holds the saved key', async () => {
    const { engine, keys } = await toolSource()
    for (const as of [member, viewer]) {
      const route = settingsRoute(engine, as)
      expect((await route.get()).status).toBe(403)
      expect((await route.put({ config: { key: 'MEMBER-K3Y' } })).status).toBe(403)
    }
    expect(keys).toEqual([])
    const route = settingsRoute(engine, admin)
    const shown = await route.get()
    const text = await shown.text()
    expect(JSON.parse(text)).toMatchObject({ credentials: { key: true } })
    expect(text).not.toContain(KEY)
    const edited = await route.put({ config: {} })
    expect(edited.status).toBe(200)
    expect(await edited.text()).not.toContain(KEY)
  })

  test('a host typed into the changed settings is refused (409) until confirmed, before the key is sent', async () => {
    const { engine, keys, other } = await toolSource()
    const route = settingsRoute(engine, owner)
    const refused = await route.put({ config: { url: other } })
    expect(refused.status).toBe(409)
    const { error } = (await refused.json()) as { error: string }
    expect(error).toContain('localhost')
    expect(error).not.toContain(KEY)
    expect((await route.put({ config: { url: other }, confirmedHosts: ['example.com'] })).status).toBe(409)
    const draft = { connector: 'tool', config: { url: other }, source: 'tool' }
    await expect(engine.sourceAccount(owner, draft)).rejects.toThrow('localhost')
    expect(keys).toEqual([])

    expect(keys).toEqual([])
  })

  test('the saved key never goes to a host confirmed just now; the change must carry it anew', async () => {
    const { engine, keys, other } = await toolSource()
    const route = settingsRoute(engine, owner)
    const moved = { config: { url: other }, confirmedHosts: ['localhost'] }
    const refused = await route.put(moved)
    expect(refused.status).toBe(400)
    const { error } = (await refused.json()) as { error: string }
    expect(error).toContain('Re-enter')
    expect(error).not.toContain(KEY)
    const draft = { connector: 'tool', source: 'tool', ...moved }
    await expect(engine.sourceAccount(owner, draft)).rejects.toThrow('Re-enter')
    expect(keys).toEqual([])

    const reentered = await route.put({ config: { url: other, key: KEY }, confirmedHosts: ['localhost'] })
    expect(reentered.status).toBe(200)
    expect(await reentered.text()).not.toContain(KEY)
    expect(keys).toEqual([KEY])
  })

  test('the saved password goes only to the host and port it was entered for, not the same host on a port confirmed just now', async () => {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private' })
    const db = localTcpServer()
    const moved = localTcpServer()
    const password = 'PGPASS-SECRET-44'
    const config = { host: '127.0.0.1', port: db.port, password }
    const input = {
      name: 'Database',
      connector: 'test_dialing',
      config,
      confirmedHosts: [`127.0.0.1:${db.port}`],
    }
    await engine.createSource(owner, input)
    expect((await engine.sync(owner, 'database')).status).toBe('succeeded')

    const edit = { config: { port: moved.port }, confirmedHosts: [`127.0.0.1:${moved.port}`] }
    const refused = await engine.editSource(owner, 'database', edit).catch((error: Error) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toMatch(/re-enter the credentials/i)
    expect((refused as Error).message).not.toContain(password)
    expect(moved.heard).toEqual([])

    const reentered = { ...edit, config: { port: moved.port, password } }
    await engine.editSource(owner, 'database', reentered)
    expect(moved.heard).toEqual([`password ${password}`])
  })

  test("a refused key the API quotes back is masked in the edit's error", async () => {
    const { engine } = await toolSource()
    const wrong = 'WRONG-K3Y-79'
    const refused = await settingsRoute(engine, owner).put({ config: { key: wrong } })
    expect(refused.status).toBe(400)
    const { error } = (await refused.json()) as { error: string }
    expect(error).toContain('401')
    expect(error).not.toContain(wrong)
  })
})

describe('path settings on a served engine', () => {
  const rows = 'id,amount\n1,10\n2,20\n'

  test('resolve inside <workspace>/uploads only, and syncs read from there', async () => {
    const engine = await openTestEngine({ fileAccess: 'uploads' })
    const uploads = workspaceOf(engine).uploadsDir
    const secret = join(workspaceOf(engine).root, 'secret.csv')
    await writeFile(secret, 'token\nhunter2\n')
    await writeFile(join(uploads, 'orders.csv'), rows)
    const create = async (path: string) => {
      const config = { path, primaryKey: 'id' }
      const created = await engine.createSource(owner, { name: 'Orders', connector: 'csv', config })
      return created.result
    }

    await symlink(secret, join(uploads, 'link.csv'))
    for (const path of [
      secret,
      '../secret.csv',
      '/etc/passwd',
      join(uploads, '..', 'secret.csv'),
      '.',
      'link.csv',
    ]) {
      const refused = await create(path).catch((error: Error) => error)
      expect(refused).toBeInstanceOf(Error)
      expect((refused as Error).message).toContain("must be a file in the workspace's uploads folder")
      expect((refused as Error).message).not.toContain(uploads)
      expect((refused as Error).message).not.toContain('hunter2')
    }
    expect(await workspaceOf(engine).sources()).toHaveLength(0)

    const source = await create('orders.csv')
    expect(source.config.path).toBe('orders.csv')
    expect((await engine.sync(owner, source.id)).status).toBe('succeeded')
    const absolute = await create(join(uploads, 'orders.csv'))
    expect((await engine.sync(owner, absolute.id)).status).toBe('succeeded')

    await engine.saveConnectorTestSettings(owner, 'csv', { config: { path: secret } })
    await expect(engine.testConnector(owner, 'csv')).rejects.toThrow("workspace's uploads folder")
  })

  test('are unrestricted under process access, the desktop default, where the user picked the file', async () => {
    const engine = await openTestEngine({ fileAccess: 'process' })
    const path = join(workspaceOf(engine).root, 'anywhere.csv')
    await writeFile(path, rows)
    const { result: source } = await engine.createSource(owner, {
      name: 'Anywhere',
      connector: 'csv',
      config: { path },
    })
    expect(source.config.path).toBe(path)
    expect((await engine.sync(owner, source.id)).status).toBe('succeeded')
  })
})

describe('engine API', () => {
  test('takes the token in the Authorization header only', async () => {
    const engine = await sharedEngine()
    const server = serveTestEngine(engine, 'probe')
    const base = `http://127.0.0.1:${server.port}`
    expect((await fetch(`${base}/api/overview?token=probe`)).status).toBe(401)
    expect((await fetch(`${base}/api/overview`, { headers: { authorization: 'Bearer prob' } })).status).toBe(
      401,
    )
    expect((await fetch(`${base}/api/overview`, { headers: { authorization: 'Bearer probe' } })).status).toBe(
      200,
    )
  })

  test('GET /api/limits needs a member credential and tells the three limits, never a path on the machine', async () => {
    const engine = await sharedEngine()
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })
    const get = (port: number, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}/api/limits`, { headers })
    const bearer = { authorization: 'Bearer anything' }

    expect((await get(asViewer.port!)).status).toBe(401)
    expect((await get(nobody.port!, bearer)).status).toBe(403)
    const answer = await get(asViewer.port!, bearer)
    expect(answer.status).toBe(200)
    expect(Object.keys((await answer.json()) as object).sort()).toEqual([
      'maxSyncs',
      'memoryLimit',
      'threads',
    ])
  })

  test('allows only local dev-server origins cross-origin, and only under --dev', async () => {
    const engine = await sharedEngine()
    const server = serveTestWorkspaces(
      { engines: new Map([['local', engine]]), defaultId: 'local' },
      { dev: true },
    )
    const preflight = (origin: string) =>
      fetch(`http://127.0.0.1:${server.port}/api/overview`, { method: 'OPTIONS', headers: { origin } })
    for (const origin of [
      'http://localhost:5173',
      'http://localhost:5191',
      'http://127.0.0.1:4000',
      'http://localhost',
    ]) {
      expect((await preflight(origin)).headers.get('access-control-allow-origin')).toBe(origin)
    }
    for (const origin of [
      'http://evil.example',
      'http://localhost.evil.com',
      'http://localhost.evil.com:5173',
      'http://127.0.0.1.evil.com:5173',
      'http://evil@localhost:5173',
      'https://localhost:5173',
      'null',
    ]) {
      expect((await preflight(origin)).headers.get('access-control-allow-origin')).toBeNull()
    }
  })
})
