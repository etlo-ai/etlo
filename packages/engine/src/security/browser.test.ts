import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from '../agent/agent.ts'
import type { NetworkRules } from '../browser/protocol.ts'
import { HOST_PATH, HOST_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from '../browser/protocol.ts'
import {
  connectBrowserHost,
  failureOf,
  fixtureSite,
  PROFILE,
  TestBrowserHost,
} from '../testing/browser-host.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  closeTestEngine,
  member,
  openTestEngine,
  owner,
  recordingLogger,
  serveTestEngine,
  until,
  viewer,
  workspaceOf,
  onceForAllTests,
} from '../testing/harness.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine())

async function opens(origin: string, protocols: string[]) {
  const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}${HOST_PATH}`, protocols)
  const opened = await new Promise<boolean>((resolve) => {
    socket.addEventListener('open', () => resolve(true), { once: true })
    socket.addEventListener('error', () => resolve(false), { once: true })
  })
  socket.close()
  return opened
}

describe('the browser host socket', () => {
  test('refuses a connection without the launch token, with another token, or with the token in no subprotocol', async () => {
    const engine = await openTestEngine()
    const server = serveTestEngine(engine, 'launch-token')
    const origin = `http://127.0.0.1:${server.port}`
    expect(await opens(origin, [HOST_PROTOCOL])).toBe(false)
    expect(await opens(origin, [HOST_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}guess`])).toBe(false)
    expect(await opens(origin, [`${TOKEN_PROTOCOL_PREFIX}launch-token`])).toBe(false)
    const plain = await fetch(`${origin}${HOST_PATH}`, { headers: { authorization: 'Bearer launch-token' } })
    expect(plain.status).toBe(401)
    expect(engine.browserHosts.connected).toBe(false)

    await connectBrowserHost(origin, 'launch-token', new TestBrowserHost())
    expect(engine.browserHosts.connected).toBe(true)
  })

  test("refuses a credential that isn't the owner's, as a served engine's member has", async () => {
    const engine = await sharedEngine()
    const server = serveTestEngine(engine, 'launch-token', anyoneAs(member))
    const origin = `http://127.0.0.1:${server.port}`
    expect(await opens(origin, [HOST_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}member-token`])).toBe(false)
    expect(engine.browserHosts.connected).toBe(false)
  })

  test("refuses an owner's session: only the launch token connects a host, never a served engine's account", async () => {
    const engine = await sharedEngine()
    const server = serveTestEngine(engine, 'launch-token', anyoneAs(owner))
    const origin = `http://127.0.0.1:${server.port}`
    expect(await opens(origin, [HOST_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}owner-session`])).toBe(false)
    expect(engine.browserHosts.connected).toBe(false)
  })

  test('refuses a second host while one is connected, rather than handing it the first one’s sessions', async () => {
    const engine = await openTestEngine()
    const server = serveTestEngine(engine, 'launch-token')
    const origin = `http://127.0.0.1:${server.port}`
    const first = new TestBrowserHost()
    await connectBrowserHost(origin, 'launch-token', first)
    expect(await failureOf(connectBrowserHost(origin, 'launch-token', new TestBrowserHost()))).toContain(
      'refused',
    )
    expect(engine.browserHosts.host).not.toBeNull()
    await engine.browserHosts.host?.forget('probe')
    expect(first.forgotten).toEqual(['probe'])
  })
})

function leakyConnector(origin: string) {
  return {
    id: 'leaky',
    name: 'Leaky',
    transport: 'browser',
    browser: {
      startPage: `${origin}/members/leak`,
      delayMs: 250,
      signedIn: { page: `${origin}/members`, loginPath: '/login' },
    },
    hosts: ['127.0.0.1'],
    baseUrl: origin,
    streams: [
      {
        name: 'echo',
        path: '/api/members/echo',
        records: 'items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  }
}

async function leakyEngine() {
  const site = fixtureSite()
  const { log, lines } = recordingLogger()
  const engine = await openTestEngine({ allowPrivateNetwork: true, log, blank: false })
  const saved = await engine.saveConnector(owner, leakyConnector(site.origin))
  expect(saved).toMatchObject({ result: { saved: true } })
  await workspaceOf(engine).saveSource({ id: 'leaky', name: 'Leaky', connector: 'leaky', config: {} })
  const server = serveTestEngine(engine, 'launch-token')
  const origin = `http://127.0.0.1:${server.port}`
  await connectBrowserHost(origin, 'launch-token', new TestBrowserHost({ user: site.user }))
  return { engine, site, lines, origin }
}

describe('a website session', () => {
  test('a sign-in may submit its form, and the same session sends no unapproved POST after it', async () => {
    const site = fixtureSite()
    const host = new TestBrowserHost({ user: site.user })
    const rules: NetworkRules = {
      hosts: [{ kind: 'fixed', host: '127.0.0.1' }],
      allowPrivateNetwork: true,
      networkAccess: 'private',
      scriptHosts: [],
      posts: {},
    }
    await host.open('s', { partition: 'signing-in', rules })
    expect(await host.signIn('s', `${site.origin}/login`)).toEqual({
      url: `${site.origin}/members`,
      status: 200,
    })

    const search = { url: `${site.origin}/api/search`, method: 'POST', headers: {}, body: '{}' }
    expect(await failureOf(host.fetch('s', search))).toContain('was refused')
    expect(site.hits.filter((hit) => hit.method === 'POST').map((hit) => hit.path)).toEqual(['/login'])
    await host.close('s')
  })

  test("its cookie never appears in a sync's error, its trace, the source's status or the log", async () => {
    const { engine, site, lines } = await leakyEngine()
    expect(await engine.signInSource(owner, 'leaky')).toEqual({ signedIn: true })
    const ended = await until(
      async () => (await engine.sourceStatuses(owner)).find((source) => source.id === 'leaky'),
      (status) => status?.syncing === false && status.lastRun !== null,
    )
    const [cookie] = site.sessions
    expect(cookie).toBeDefined()

    expect(ended?.lastRun).toMatchObject({ status: 'failed', error: expect.stringContaining('***') })
    const seen = JSON.stringify([
      await engine.syncHistory(owner, 'leaky', 10),
      await engine.syncTrace(owner, 'leaky'),
      await engine.sourceStatuses(owner),
      lines,
    ])
    expect(seen).toContain('unknown session ***')
    expect(seen).not.toContain(cookie!)
  })

  test('only an admin signs a source in, and only a source that reads a website', async () => {
    const { engine, origin } = await leakyEngine()
    const signIn = (id: string) =>
      fetch(`${origin}/api/sources/${id}/sign-in`, {
        method: 'POST',
        headers: { authorization: 'Bearer launch-token' },
      })
    const asMember = serveTestEngine(engine, 't', anyoneAs(member))
    const memberSignIn = await fetch(`http://127.0.0.1:${asMember.port}/api/sources/leaky/sign-in`, {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
    })
    expect(memberSignIn.status).toBe(403)
    expect(await failureOf(engine.signInSource(member, 'leaky'))).toContain('admin role')

    const demo = await signIn('demo')
    expect(demo.status).toBe(400)
    expect(JSON.stringify(await demo.json())).toContain('reads no website')
  })
})

describe("a website session's partition is deleted with what it belonged to", () => {
  async function saveListed(engine: Awaited<ReturnType<typeof openTestEngine>>, origin: string) {
    await engine.saveConnector(owner, {
      id: 'listed',
      name: 'Listed',
      transport: 'browser',
      browser: { startPage: `${origin}/`, delayMs: 250 },
      hosts: ['127.0.0.1'],
      baseUrl: origin,
      streams: [
        {
          name: 'invoice',
          path: '/api/invoices',
          records: 'invoices',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
  }

  async function connected(engine: Awaited<ReturnType<typeof openTestEngine>>) {
    const server = serveTestEngine(engine, 'launch-token')
    const host = new TestBrowserHost()
    await connectBrowserHost(`http://127.0.0.1:${server.port}`, 'launch-token', host)
    return host
  }

  test("a deleted connector's test session, which the agent's sign-in kept", async () => {
    const site = fixtureSite()
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await saveListed(engine, site.origin)
    const host = await connected(engine)
    await engine.openSite(owner, 'chat', 'listed', `${site.origin}/`)

    await engine.deleteConnector(owner, 'listed')
    expect(host.forgotten).toEqual(['test:listed'])
  })

  test('a test session whose connector is gone when the engine starts, removed by hand while it was stopped', async () => {
    const site = fixtureSite()
    const first = await openTestEngine({ allowPrivateNetwork: true, inMemory: false })
    await saveListed(first, site.origin)
    await connected(first)
    await first.openSite(owner, 'chat', 'listed', `${site.origin}/`)
    const root = first.root
    await closeTestEngine(first)
    await rm(join(root, 'connectors', 'listed'), { recursive: true, force: true })

    const reopened = await openTestEngine({ allowPrivateNetwork: true, root })
    const host = await connected(reopened)
    await until(
      () => host.forgotten,
      (forgotten) => forgotten.length > 0,
    )
    expect(host.forgotten).toEqual(['test:listed'])
  })

  test('a source deleted while no host was connected, though the engine restarted before one did', async () => {
    const site = fixtureSite()
    const first = await openTestEngine({ allowPrivateNetwork: true, inMemory: false })
    await saveListed(first, site.origin)
    await workspaceOf(first).saveSource({ id: 'kept', name: 'Kept', connector: 'listed', config: {} })
    await first.deleteSource(owner, 'kept')
    const root = first.root
    await closeTestEngine(first)

    const reopened = await openTestEngine({ allowPrivateNetwork: true, root })
    const host = await connected(reopened)
    await until(
      () => host.forgotten,
      (forgotten) => forgotten.length > 0,
    )
    expect(host.forgotten).toEqual(['kept'])
  })
})

describe('a repair chat', () => {
  test('is admin work: the engine and GET /api/sources/:id/repair refuse members and viewers', async () => {
    const site = fixtureSite()
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, {
      id: 'listed',
      name: 'Listed',
      transport: 'browser',
      browser: { startPage: `${site.origin}/`, delayMs: 250 },
      hosts: ['127.0.0.1'],
      baseUrl: site.origin,
      streams: [
        {
          name: 'invoice',
          path: '/api/invoices',
          records: 'invoices',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
          pagination: { type: 'page', param: 'page', size: 2 },
        },
      ],
    })
    await workspaceOf(engine).saveSource({ id: 'listed', name: 'Listed', connector: 'listed', config: {} })
    const server = serveTestEngine(engine, 'launch-token')
    await connectBrowserHost(`http://127.0.0.1:${server.port}`, 'launch-token', new TestBrowserHost())
    await engine.sync(owner, 'listed')
    site.redesign('unkeyed')
    expect(await engine.sync(owner, 'listed')).toMatchObject({ status: 'failed' })

    for (const principal of [member, viewer]) {
      expect(await failureOf(engine.repairRequest(principal, 'listed', 'invoice'))).toContain('admin role')
    }
    const get = (principal: typeof owner) => {
      const served = serveTestEngine(engine, 't', anyoneAs(principal))
      return fetch(`http://127.0.0.1:${served.port}/api/sources/listed/repair?stream=invoice`, {
        headers: { authorization: 'Bearer anything' },
      })
    }
    expect((await get(member)).status).toBe(403)
    expect((await get(viewer)).status).toBe(403)
    const answer = await get(admin)
    expect(answer.status).toBe(200)
    expect(((await answer.json()) as { message: string }).message).toContain('streams.invoice needs repair')
  })
})

describe("the desktop app's host", () => {
  const electron = join(import.meta.dir, '../../../../apps/desktop/electron')
  const sources = () =>
    [...new Glob('*.ts').scanSync(electron)]
      .filter((name) => !name.endsWith('.test.ts'))
      .map((name) => ({ name, text: readFileSync(join(electron, name), 'utf8') }))

  test('is lent to its sidecar engine alone, never to a remote engine the app shows', () => {
    const links = sources().filter(({ text }) => text.includes('new HostLink('))
    expect(links.map(({ name }) => name)).toEqual(['app-boot.ts'])
    expect(links[0]?.text).toMatch(/new HostLink\(\{[^}]*engines: host\.sidecar,/)
    const remote = sources().find(({ name }) => name === 'remote-view.ts')
    expect(remote?.text).not.toMatch(/host-link|browser-host|HostLink/)
  })
})

describe("the agent's inspection of a site", () => {
  async function inspectingEngine() {
    const site = fixtureSite()
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const server = serveTestEngine(engine, 'launch-token')
    const host = new TestBrowserHost({ user: site.user })
    await connectBrowserHost(`http://127.0.0.1:${server.port}`, 'launch-token', host)
    return { engine, site, host }
  }

  const INSPECTION_TOOLS = [
    'open_site',
    'wait_for_sign_in',
    'go_to_page',
    'click_on_page',
    'scroll_page',
    'list_requests',
    'read_response',
    'read_page',
  ]

  test("a member's agent has none of the inspection tools, and the engine refuses a member's inspection", async () => {
    const { engine, site } = await inspectingEngine()
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream() }) })
    const memberTools = Object.keys(buildAgent(engine, model, { principal: member, timezone: UTC }).tools)
    const adminTools = Object.keys(buildAgent(engine, model, { principal: owner, timezone: UTC }).tools)
    expect(memberTools.filter((name) => INSPECTION_TOOLS.includes(name))).toEqual([])
    expect(adminTools).toEqual(expect.arrayContaining(INSPECTION_TOOLS))

    expect(await failureOf(engine.openSite(member, 'chat', 'portal', `${site.origin}/`))).toContain(
      'needs the admin role',
    )
    expect(await failureOf(engine.inspectSite(member, 'chat', { op: 'requests' }))).toContain(
      'needs the admin role',
    )
    expect(site.hits).toEqual([])
  })

  test("it never leaves the connector's hosts: not by opening, going to a page, a redirect or a link", async () => {
    const { engine, site } = await inspectingEngine()
    const elsewhere = `http://localhost:${new URL(site.origin).port}`
    await engine.openSite(owner, 'chat', 'portal', `${site.origin}/controls`)
    const step = (url: string) => failureOf(engine.inspectSite(owner, 'chat', { op: 'navigate', url }))

    expect(await step(`${elsewhere}/`)).toContain('localhost')
    expect(await step(`${site.origin}/away`)).toContain('localhost')
    expect(await failureOf(engine.inspectSite(owner, 'chat', { op: 'click', selector: '#away' }))).toContain(
      'localhost',
    )
    expect(site.hits.filter((hit) => hit.host === 'localhost')).toEqual([])
  })

  test('it types nothing, submits no form and presses no control but a pagination one', async () => {
    const { engine, site } = await inspectingEngine()
    await engine.openSite(owner, 'chat', 'portal', `${site.origin}/controls`)
    const click = (selector: string) =>
      failureOf(engine.inspectSite(owner, 'chat', { op: 'click', selector }))

    expect(await click('input[name=q]')).toContain('types nothing')
    expect(await click('form button')).toContain('submits no form')
    expect(await click('#delete')).toContain("doesn't page through a list")
    expect(await click('#script-link')).toContain('runs a script')
    expect(site.hits.filter((hit) => hit.method !== 'GET')).toEqual([])
  })

  test('its cookies and credentials never reach a tool result: headers, addresses, bodies and the page', async () => {
    const { engine, site } = await inspectingEngine()
    await engine.openSite(owner, 'chat', 'portal', `${site.origin}/members`)
    await engine.inspectSite(owner, 'chat', { op: 'wait_for_sign_in' })
    const [session] = site.sessions
    expect(session).toBeDefined()

    const listed = await engine.inspectSite(owner, 'chat', { op: 'requests' })
    const leaked = await engine.inspectSite(owner, 'chat', {
      op: 'navigate',
      url: `${site.origin}/members/leak`,
    })
    const echoPage = await engine.inspectSite(owner, 'chat', {
      op: 'navigate',
      url: `${site.origin}/api/members/echo`,
    })
    const echoed = await engine.inspectSite(owner, 'chat', { op: 'requests' })
    const [echo] = (echoed as { requests: { id: string }[] }).requests
    const body = await engine.inspectSite(owner, 'chat', { op: 'response', request: echo!.id })
    const page = await engine.inspectSite(owner, 'chat', { op: 'read' })

    const results = JSON.stringify([listed, leaked, echoPage, echoed, body, page])
    expect(results).not.toContain(session!)
    expect(results).not.toMatch(/"cookie"|visitor=|"authorization"/i)
    expect(results).toContain('unknown session ***')
  })

  test('a body never shows a value under a credential’s key, nor a JWT, wherever the site put them', async () => {
    const { engine, site } = await inspectingEngine()
    await engine.openSite(owner, 'chat', 'portal', `${site.origin}/api/profile`)
    const listed = await engine.inspectSite(owner, 'chat', { op: 'requests' })
    const [profile] = listed.requests
    const body = await engine.inspectSite(owner, 'chat', { op: 'response', request: profile!.id })

    const seen = JSON.stringify([listed, body])
    for (const value of [PROFILE.access_token, PROFILE.settings.apiKey, PROFILE.debug]) {
      expect(seen).not.toContain(value)
    }
    expect(JSON.parse(body.body)).toEqual({
      name: 'Ada',
      access_token: '***',
      settings: { apiKey: '***', theme: 'dark' },
      debug: '***',
    })
  })

  test('before its connector is saved, it stays on the host of the address it opened, which it names', async () => {
    const { engine, site } = await inspectingEngine()
    const opened = await engine.openSite(owner, 'chat', 'unsaved', `${site.origin}/controls`)
    expect(opened.hosts).toEqual(['127.0.0.1'])
    const elsewhere = `http://localhost:${new URL(site.origin).port}/`
    expect(await failureOf(engine.inspectSite(owner, 'chat', { op: 'navigate', url: elsewhere }))).toContain(
      'localhost',
    )
  })

  test('a chat drives its own page alone: another chat, or another admin, finds no site open', async () => {
    const { engine, site } = await inspectingEngine()
    await engine.openSite(owner, 'chat', 'portal', `${site.origin}/controls`)
    const requests = { op: 'requests' } as const

    expect(await failureOf(engine.inspectSite(owner, 'another chat', requests))).toContain('No site is open')
    expect(await failureOf(engine.inspectSite(admin, 'chat', requests))).toContain('No site is open')
    expect(await engine.inspectSite(owner, 'chat', requests)).toMatchObject({ total: expect.any(Number) })
  })
})
