import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import type { z } from 'zod'
import { buildAgent } from '../agent/agent.ts'
import type { HostSessionOptions, NetworkRules } from '../browser/protocol.ts'
import { connectBrowserHost, fixtureSite, TestBrowserHost } from '../testing/browser-host.ts'
import { cleanup, openTestEngine, owner, serveTestEngine, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

class RulesHost extends TestBrowserHost {
  readonly rules: NetworkRules[] = []

  override async open(session: string, options: HostSessionOptions) {
    this.rules.push(options.rules)
    await super.open(session, options)
  }
}

function approvalsConnector(origin: string) {
  return {
    id: 'search',
    name: 'Search',
    transport: 'browser',
    browser: {
      startPage: `${origin}/media`,
      delayMs: 250,
      scriptHosts: ['localhost'],
    },
    hosts: ['127.0.0.1'],
    baseUrl: origin,
    streams: [
      {
        name: 'invoice',
        method: 'POST',
        path: '/api/search',
        body: {},
        posts: [{ path: '/api/search', reads: 'Lists invoices; changes nothing' }],
        records: 'found',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  }
}

async function approvalsEngine() {
  const site = fixtureSite()
  const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
  await engine.saveConnector(owner, approvalsConnector(site.origin))
  const server = serveTestEngine(engine, 'launch-token')
  const host = new RulesHost()
  await connectBrowserHost(`http://127.0.0.1:${server.port}`, 'launch-token', host)
  return { engine, site, host }
}

const approvedInput = {
  name: 'Approved',
  connector: 'search',
  config: {},
  confirmedScriptHosts: ['localhost'],
  approvedPosts: [{ stream: 'invoice', path: '/api/search' }],
}

describe("a website source's network rules", () => {
  test('a project edit approves nothing: a POST and a script host written into the source file stay refused', async () => {
    const { engine, site, host } = await approvalsEngine()
    const forged = { ...approvedInput, id: 'forged', name: 'Forged' }
    await workspaceOf(engine).saveSource(forged)

    const synced = await engine.sync(owner, 'forged')
    expect(synced).toMatchObject({ status: 'failed', error: expect.stringContaining('/api/search') })
    expect(host.rules.at(-1)).toMatchObject({ scriptHosts: [], posts: {} })
    expect(site.hits.filter((hit) => hit.method !== 'GET' || hit.host === 'localhost')).toEqual([])
  })

  test("the agent's add_source can neither confirm a script host nor approve a POST", async () => {
    const engine = await openTestEngine({ blank: true })
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream() }) })
    const addSource = buildAgent(engine, model, { principal: owner, timezone: UTC }).tools.add_source
    const parsed = (addSource.inputSchema as z.ZodType).parse(approvedInput) as Record<string, unknown>
    expect(Object.keys(parsed)).not.toContain('confirmedScriptHosts')
    expect(Object.keys(parsed)).not.toContain('approvedPosts')
  })

  test('approvals are kept with the credentials, out of the project, and go with the source', async () => {
    const { engine, host } = await approvalsEngine()
    const created = await engine.createSource(owner, approvedInput)
    const id = created.result.id
    await engine.sync(owner, id)
    expect(host.rules.at(-1)).toMatchObject({
      scriptHosts: ['localhost'],
      posts: { invoice: ['/api/search'] },
    })
    expect(JSON.stringify(await workspaceOf(engine).source(id))).not.toMatch(/localhost|api\/search/)
    const secrets = engine['options'].secrets
    expect(await secrets.get(id, '_browser')).toContain('/api/search')

    await engine.deleteSource(owner, id)
    expect(await secrets.get(id, '_browser')).toBeNull()
  })

  test("an approval covers only what the connector still lists: one it drops, or lists anew, isn't sent", async () => {
    const { engine, site, host } = await approvalsEngine()
    const created = await engine.createSource(owner, approvedInput)
    await engine.sync(owner, created.result.id)
    const connector = approvalsConnector(site.origin)
    const relisted = {
      ...connector,
      browser: { ...connector.browser, scriptHosts: ['cdn.example.com'] },
      streams: [{ ...connector.streams[0], method: 'GET', body: undefined, posts: undefined }],
    }
    await engine.saveConnector(owner, relisted)
    await engine.sync(owner, created.result.id)
    expect(host.rules.at(-1)).toMatchObject({ scriptHosts: [], posts: {} })
  })

  test("an approved POST is its stream's alone: another stream that lists it too is refused it", async () => {
    const { engine, site, host } = await approvalsEngine()
    const connector = approvalsConnector(site.origin)
    const [invoice] = connector.streams
    await engine.saveConnector(owner, { ...connector, streams: [invoice, { ...invoice, name: 'found' }] })
    const created = await engine.createSource(owner, approvedInput)
    const synced = await engine.sync(owner, created.result.id)

    expect(synced).toMatchObject({ status: 'partial', error: expect.stringContaining('/api/search') })
    expect(host.rules.at(-1)?.posts).toEqual({ invoice: ['/api/search'] })
    const reads = await engine.syncTrace(owner, created.result.id)
    expect(JSON.stringify(reads)).toContain('found')
  })
})

describe("a website sync's network rules", () => {
  async function probeSync(
    startPage: string,
    {
      stream = {},
      privateNetwork = true,
    }: { stream?: Record<string, unknown>; privateNetwork?: boolean } = {},
  ) {
    const site = fixtureSite()
    const engine = await openTestEngine({ allowPrivateNetwork: privateNetwork, blank: true })
    const saved = await engine.saveConnector(owner, {
      id: 'probe',
      name: 'Probe',
      transport: 'browser',
      browser: { startPage: `${site.origin}${startPage}`, delayMs: 250 },
      hosts: ['127.0.0.1'],
      baseUrl: site.origin,
      streams: [
        {
          name: 'invoice',
          path: '/api/search',
          records: 'found',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
          ...stream,
        },
      ],
    })
    expect(saved).toMatchObject({ result: { saved: true } })
    await workspaceOf(engine).saveSource({ id: 'probe', name: 'Probe', connector: 'probe', config: {} })
    const server = serveTestEngine(engine, 'launch-token')
    await connectBrowserHost(`http://127.0.0.1:${server.port}`, 'launch-token', new TestBrowserHost())
    const synced = await engine.sync(owner, 'probe')
    return { synced, site }
  }

  const offHost = (site: ReturnType<typeof fixtureSite>) =>
    site.hits.filter((hit) => hit.host === 'localhost').map((hit) => hit.path)

  test('an undeclared host, third-party subresource, or unconfirmed script host never loads, while own-host images do', async () => {
    const { site } = await probeSync('/media')
    for (const path of ['/api/invoices', '/style.css', '/pixel.png', '/clip.mp4', '/lib.js']) {
      expect(offHost(site)).not.toContain(path)
    }
    expect(site.hits.filter((hit) => hit.host === '127.0.0.1').map((hit) => hit.path)).toContain('/pixel.png')
  })

  test('a redirect leaving the hosts: the start page sends the session elsewhere, and the sync stops there', async () => {
    const { synced, site } = await probeSync('/away')
    expect(synced).toMatchObject({ status: 'failed', error: expect.stringContaining('localhost') })
    expect(offHost(site)).toEqual([])
  })

  test('a private address: the connector’s own host on loopback is refused without the test allowance', async () => {
    const { synced, site } = await probeSync('/', { privateNetwork: false })
    expect(synced).toMatchObject({ status: 'failed', error: expect.stringContaining('private address') })
    expect(site.hits).toEqual([])
  })

  test("a refused method: the page's own PUT, DELETE and HEAD never reach the site", async () => {
    const { site } = await probeSync('/writes')
    const written = site.hits.filter((hit) => ['PUT', 'DELETE', 'HEAD', 'OPTIONS'].includes(hit.method))
    expect(written).toEqual([])
  })

  test("an unapproved POST: neither the stream's nor the page's own is sent", async () => {
    const posts = [{ path: '/api/search', reads: 'Lists invoices; changes nothing' }]
    const { synced, site } = await probeSync('/writes', { stream: { method: 'POST', body: {}, posts } })
    expect(synced).toMatchObject({ status: 'failed', error: expect.stringContaining('/api/search') })
    expect(site.hits.filter((hit) => hit.method === 'POST')).toEqual([])
  })
})
