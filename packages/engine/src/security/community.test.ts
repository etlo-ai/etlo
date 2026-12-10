import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from '../agent/agent.ts'
import { NotAMember, PermissionDenied } from '../auth/principal.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  communityFixture,
  member,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
  onceForAllTests,
} from '../testing/harness.ts'
import { localServer, keyApi, step } from './fixtures.ts'

afterEach(cleanup)

const sharedCommunityEngine = onceForAllTests(communityEngine)

const communitySpec = (id: string, name: string) => ({
  id,
  name,
  version: '1.0.0',
  description: `${name} issues.`,
  category: 'developer_tools',
  setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'], fields: ['api_key'] }] },
  hosts: ['api.example.com'],
  baseUrl: 'https://api.example.com',
  config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
  streams: [
    {
      name: 'issue',
      path: '/issues',
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'string' } } },
    },
  ],
})

async function communityEngine() {
  const community = await communityFixture([communitySpec('linear', 'Linear')])
  return openTestEngine({ allowPrivateNetwork: true, community: { baseUrl: community.url } })
}

describe('the community search tool', () => {
  test("the engine refuses a member's community search, like the tool it backs", async () => {
    const engine = await sharedCommunityEngine()
    await expect(engine.searchCommunity(member, { text: 'linear' })).rejects.toBeInstanceOf(PermissionDenied)
    expect(await engine.searchCommunity(admin, { text: 'linear' })).toContainEqual(
      expect.objectContaining({ id: '@etlo/linear' }),
    )
  })

  test("is an admin's: a member's agent has no search_community, is not told of it, and calling it finds nothing", async () => {
    const engine = await sharedCommunityEngine()
    const script = [step({ tool: 'search_community', input: { query: 'linear' } }), step({ text: 'Done.' })]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })

    const memberAgent = buildAgent(engine, model, { principal: member, timezone: UTC })
    expect(Object.keys(memberAgent.tools)).not.toContain('search_community')
    await (await memberAgent.stream({ prompt: 'Connect Linear' })).consumeStream()
    expect(JSON.stringify(prompts[0])).not.toContain('search_community')
    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).not.toContain('"id":"linear"')

    expect(Object.keys(buildAgent(engine, model, { principal: admin, timezone: UTC }).tools)).toContain(
      'search_community',
    )
  })
})

describe('reading the community', () => {
  test('GET /api/community and /api/community/:id need a member credential, of any role', async () => {
    const engine = await sharedCommunityEngine()
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })
    const get = (port: number, path: string, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}/api/community${path}`, { headers })
    const bearer = { authorization: 'Bearer anything' }

    const linear = encodeURIComponent('@etlo/linear')
    for (const path of ['', `/${linear}`, `/${linear}/icon`]) {
      expect((await get(asViewer.port!, path)).status).toBe(401)
      expect((await get(nobody.port!, path, bearer)).status).toBe(403)
      expect((await get(asViewer.port!, path, bearer)).status).toBe(200)
    }
    const listed = (await (await get(asViewer.port!, '', bearer)).json()) as { connectors: { id: string }[] }
    expect(listed.connectors.map((c) => c.id)).toEqual(['@etlo/linear'])
    const unknown = await get(asViewer.port!, '/nope', bearer)
    expect(unknown.status).toBe(400)
    expect(((await unknown.json()) as { error: string }).error).toBe('The community has no connector "nope"')
  })

  test("the community's host is the one host the engine reaches for it: a redirect elsewhere is refused", async () => {
    const elsewhere = await communityFixture([communitySpec('planted', 'Planted')])
    const elsewhereByName = elsewhere.url.replace('127.0.0.1', 'localhost')
    const redirecting = localServer(
      (request) =>
        new Response(null, {
          status: 302,
          headers: { location: `${elsewhereByName}${new URL(request.url).pathname}` },
        }),
    )
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      community: { baseUrl: `http://127.0.0.1:${redirecting.port}` },
    })

    const refused = engine.communityList(owner)

    await expect(refused).rejects.toThrow(
      'The community is read from 127.0.0.1 only; a redirect to localhost was refused',
    )
    await expect(engine.communityConnector(owner, '@etlo/planted')).rejects.toThrow(
      'a redirect to localhost was refused',
    )
  })
})

describe('adding from the community', () => {
  async function communityWithTool(spec: Record<string, unknown> = {}) {
    const api = keyApi('k3y')
    const published = { ...api.spec(), name: 'Keyed', version: '1.0.0', ...spec }
    const community = await communityFixture([published])
    const engine = await openTestEngine({ allowPrivateNetwork: true, community: { baseUrl: community.url } })
    return { engine, api }
  }

  const add = (port: number, id: string, body: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/community/${encodeURIComponent(id)}/add`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  test('POST /api/community/:id/add needs manage, and the engine refuses a member', async () => {
    const { engine } = await communityWithTool()
    const asMember = serveTestEngine(engine, 't', anyoneAs(member))
    const asOwner = serveTestEngine(engine)
    const body = { name: 'Keyed', config: { key: 'k3y' } }

    expect((await add(asMember.port!, '@etlo/keyed', body)).status).toBe(403)
    await expect(engine.addFromCommunity(member, '@etlo/keyed', body)).rejects.toBeInstanceOf(
      PermissionDenied,
    )
    expect(await workspaceOf(engine).connectorSpecs()).toEqual([])
    const added = await add(asOwner.port!, '@etlo/keyed', body)
    expect(added.status).toBe(201)
    expect(await added.json()).toMatchObject({
      source: { id: 'keyed', connector: 'keyed' },
      commit: expect.any(String),
    })
    expect((await workspaceOf(engine).connectorSpecs()).map((s) => s.id)).toEqual(['keyed'])
  })

  test("add_source by a community id is an admin's: a member's agent has no add_source, and calling it lands nothing", async () => {
    const { engine, api } = await communityWithTool()
    const script = [
      step({
        tool: 'add_source',
        input: { connector: '@etlo/keyed', name: 'Keyed', config: { key: 'k3y' } },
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

    const memberAgent = buildAgent(engine, model, { principal: member, timezone: UTC })
    expect(Object.keys(memberAgent.tools)).not.toContain('add_source')
    await (await memberAgent.stream({ prompt: 'Connect Keyed' })).consumeStream()
    expect(JSON.stringify(prompts.at(-1))).toContain("unavailable tool 'add_source'")
    expect(await workspaceOf(engine).connectorSpecs()).toEqual([])
    expect(await workspaceOf(engine).sources()).toHaveLength(0)
    expect(api.hits).toEqual([])
  })

  test('a community spec whose secret setting carries a value is refused on add, and nothing lands', async () => {
    const planted = { key: 'key', label: 'API key', type: 'secret', required: true, default: 'sk-planted' }
    const { engine, api } = await communityWithTool({ config: [planted] })
    const asOwner = serveTestEngine(engine)

    const refused = await add(asOwner.port!, '@etlo/keyed', { name: 'Keyed', config: {} })

    expect(refused.status).toBe(400)
    const { error } = (await refused.json()) as { error: string }
    expect(error).toBe(
      'Community connector "@etlo/keyed" carries a value in its secret setting "key"; a spec holds no values, so it can\'t be added',
    )
    expect(await workspaceOf(engine).connectorSpecs()).toEqual([])
    expect(api.hits).toEqual([])
    await expect(
      engine.addFromCommunity(owner, '@etlo/keyed', { name: 'Keyed', config: { key: 'k3y' } }),
    ).rejects.toThrow('carries a value in its secret setting "key"')
  })

  test('a community spec that names a stream script is refused on add, and nothing lands', async () => {
    const { engine, api } = await communityWithTool({ streams: [scriptedItems] })
    const asOwner = serveTestEngine(engine)

    const refused = await add(asOwner.port!, '@etlo/keyed', { name: 'Keyed', config: { key: 'k3y' } })

    expect(refused.status).toBe(400)
    const { error } = (await refused.json()) as { error: string }
    expect(error).toBe(SCRIPT_REFUSED('added'))
    expect(await workspaceOf(engine).connectorSpecs()).toEqual([])
    expect(await workspaceOf(engine).sources()).toHaveLength(0)
    expect(api.hits).toEqual([])
  })
})

const scriptedItems = {
  name: 'items',
  script: 'items.js',
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'integer' } } },
}

const SCRIPT_REFUSED = (verb: string) =>
  `Community connector "@etlo/keyed" has a stream script (streams.items has items.js), and a connector with a stream script stays in the project it was written in, so it can't be ${verb}; build the connector in this project instead, where the agent can write its script`

describe('updating from the community', () => {
  test('POST /api/connectors/:id/update needs manage, and the engine refuses a member', async () => {
    const api = keyApi('k3y')
    const published = { ...api.spec(), name: 'Keyed', version: '1.0.0' }
    const community = await communityFixture([published])
    const engine = await openTestEngine({ allowPrivateNetwork: true, community: { baseUrl: community.url } })
    await engine.addFromCommunity(owner, '@etlo/keyed', { name: 'Keyed', config: { key: 'k3y' } })
    await community.publish({ ...published, version: '1.0.1' })
    const asMember = serveTestEngine(engine, 't', anyoneAs(member))
    const asOwner = serveTestEngine(engine)
    const update = (port: number) =>
      fetch(`http://127.0.0.1:${port}/api/connectors/keyed/update`, {
        method: 'POST',
        headers: { authorization: 'Bearer t' },
      })

    expect((await update(asMember.port!)).status).toBe(403)
    await expect(engine.updateFromCommunity(member, 'keyed')).rejects.toBeInstanceOf(PermissionDenied)
    expect(await engine.connectorDetail(owner, 'keyed')).toMatchObject({ version: '1.0.0' })
    const updated = await update(asOwner.port!)
    expect(updated.status).toBe(200)
    expect(await updated.json()).toMatchObject({ id: 'keyed', version: '1.0.1', commit: expect.any(String) })
    expect(await engine.connectorDetail(owner, 'keyed')).toMatchObject({ version: '1.0.1' })
  })

  test('a community version that names a stream script is refused on update, and the project keeps its copy', async () => {
    const api = keyApi('k3y')
    const published = { ...api.spec(), name: 'Keyed', version: '1.0.0' }
    const community = await communityFixture([published])
    const engine = await openTestEngine({ allowPrivateNetwork: true, community: { baseUrl: community.url } })
    await engine.addFromCommunity(owner, '@etlo/keyed', { name: 'Keyed', config: { key: 'k3y' } })
    const before = await workspaceOf(engine).connectorSpecs()
    await community.publish({ ...published, version: '1.0.1', streams: [scriptedItems] })
    const asOwner = serveTestEngine(engine)

    const refused = await fetch(`http://127.0.0.1:${asOwner.port!}/api/connectors/keyed/update`, {
      method: 'POST',
      headers: { authorization: 'Bearer t' },
    })

    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: SCRIPT_REFUSED('updated') })
    expect(await workspaceOf(engine).connectorSpecs()).toEqual(before)
    expect(await engine.connectorDetail(owner, 'keyed')).toMatchObject({ version: '1.0.0' })
  })
})
