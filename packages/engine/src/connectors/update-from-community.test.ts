import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import {
  cleanup,
  closeTestEngine,
  communityCacheDir as cacheDir,
  communityFixture,
  openTestEngine,
  owner,
  registryOf,
  workspaceOf,
} from '../testing/harness.ts'
import { publishToCommunity, tableSnapshot } from '@etlo/connector-sdk/community'
import { parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import type { EngineEvent } from '../shared/types.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'

const ISSUES = [
  { id: 'a1', title: 'First', updated_at: '2026-10-01T00:00:00Z' },
  { id: 'a2', title: 'Second', updated_at: '2026-10-02T00:00:00Z' },
]
let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (request.headers.get('authorization') !== 'Bearer k3y') return new Response('no', { status: 401 })
      return Response.json({ issues: ISSUES })
    },
  })
})
afterAll(() => api.stop(true))
afterEach(cleanup)

const linearSpec = (version: string, changes: Record<string, unknown> = {}) => ({
  id: 'linear',
  name: 'Linear',
  version,
  description: 'Issues from Linear.',
  category: 'developer_tools',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
  streams: [
    {
      name: 'issue',
      path: '/issues',
      records: 'issues',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  ],
  ...changes,
})

async function addedLinear() {
  const community = await communityFixture([linearSpec('1.0.0')])
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    blank: true,
    community: { baseUrl: community.url },
  })
  const added = await engine.addFromCommunity(owner, '@etlo/linear', {
    name: 'Issues',
    config: { api_key: 'k3y' },
  })
  const linear = async () => (await engine.connectorList(owner)).find((c) => c.id === 'linear')
  const titles = async () => (await engine.historyEntries(owner)).map((entry) => entry.title)
  return { engine, community, source: added.result, linear, titles }
}

describe('a newer version in the community', () => {
  test('is reported on the project connector once the community is read again, with the version added from', async () => {
    const { engine, community, linear } = await addedLinear()
    expect(await linear()).toMatchObject({
      addedFrom: { connector: '@etlo/linear', version: '1.0.0', baseHash: expect.any(String) },
      editedFromCommunity: false,
      newerVersion: null,
    })

    await community.publish(linearSpec('1.0.1'))
    await engine.communityList(owner)

    expect(await linear()).toMatchObject({
      version: '1.0.0',
      addedFrom: { connector: '@etlo/linear', version: '1.0.0' },
      editedFromCommunity: false,
      newerVersion: '1.0.1',
    })
    expect(await engine.connectorDetail(owner, 'linear')).toMatchObject({ newerVersion: '1.0.1' })
  })

  test('is learned when the Community page opens, never by the Connectors page reading the community', async () => {
    const community = await communityFixture([linearSpec('1.0.1')])
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      blank: true,
      community: { baseUrl: community.url },
    })
    await engine.saveConnector(owner, linearSpec('1.0.0'))
    await workspaceOf(engine).saveAddedFrom('linear', { connector: '@etlo/linear', version: '1.0.0' })

    const listed = await engine.connectorList(owner)
    const detail = await engine.connectorDetail(owner, 'linear')

    expect(listed.find((c) => c.id === 'linear')).toMatchObject({ newerVersion: null })
    expect(detail).toMatchObject({ newerVersion: null })
    expect(community.reads).toEqual([])

    await engine.communityList(owner)
    expect((await engine.connectorList(owner)).find((c) => c.id === 'linear')).toMatchObject({
      newerVersion: '1.0.1',
    })
  })

  test('is no news while the community is unreachable and was never read: the list shows, nothing newer', async () => {
    const community = await communityFixture([linearSpec('1.0.1')])
    await community.stop()
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      blank: true,
      community: { baseUrl: community.url },
    })
    await engine.saveConnector(owner, linearSpec('1.0.0'))
    await workspaceOf(engine).saveAddedFrom('linear', { connector: '@etlo/linear', version: '1.0.0' })

    const listed = await engine.connectorList(owner)

    expect(listed.find((c) => c.id === 'linear')).toMatchObject({
      addedFrom: { connector: '@etlo/linear', version: '1.0.0' },
      newerVersion: null,
    })
    await expect(engine.updateFromCommunity(owner, 'linear')).rejects.toThrow(
      "The community at 127.0.0.1 couldn't be read and nothing was fetched from it before",
    )
  })
})

describe('taking the update', () => {
  test('replaces the spec and where it came from in one change, and the source keeps its connector', async () => {
    const { engine, community, source, linear } = await addedLinear()
    const fixed = linearSpec('1.0.1', { description: 'Issues from Linear, with their labels.' })
    await community.publish(fixed)

    const updated = await engine.updateFromCommunity(owner, 'linear')

    expect(updated.result).toEqual({ id: 'linear', version: '1.0.1' })
    const [entry] = await engine.historyEntries(owner)
    expect(entry).toMatchObject({
      id: updated.commit,
      title: 'Updated connector Linear to 1.0.1 from the community',
    })
    const changed = await engine.historyDiff(owner, entry!.id)
    const byPath = [...changed].sort((a, b) => a.path.localeCompare(b.path))
    expect(byPath.map((file) => [file.path, file.change])).toEqual([
      ['connectors/linear/added-from.json', 'modified'],
      ['connectors/linear/connector.json', 'modified'],
    ])
    expect(await engine.connectorDetail(owner, 'linear')).toMatchObject({
      version: '1.0.1',
      description: 'Issues from Linear, with their labels.',
      addedFrom: { connector: '@etlo/linear', version: '1.0.1' },
      editedFromCommunity: false,
      newerVersion: null,
      sources: [source.id],
      spec: fixed,
    })
    expect(await engine.source(owner, source.id)).toMatchObject({ connector: 'linear' })
    expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded', records: 2 })

    await engine.undo(owner, { id: entry!.id })

    expect(await linear()).toMatchObject({ version: '1.0.0', addedFrom: { version: '1.0.0' } })
  })

  test("deletes the source's secret under a key the newer version no longer declares", async () => {
    const community = await communityFixture([linearSpec('1.0.0')])
    const secrets = memorySecrets()
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      secrets,
      community: { baseUrl: community.url },
    })
    const added = await engine.addFromCommunity(owner, '@etlo/linear', {
      name: 'Issues',
      config: { api_key: 'k3y' },
    })
    const source = added.result.id
    expect(await secrets.get(source, 'api_key')).toBe('k3y')
    await community.publish(
      linearSpec('1.1.0', {
        config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
        auth: { type: 'bearer', token: '{{ secrets.token }}' },
      }),
    )

    await engine.updateFromCommunity(owner, 'linear')

    expect(await secrets.get(source, 'api_key')).toBeNull()
  })

  test('is refused over a copy edited since it was added, detected offline via baseHash', async () => {
    const { engine, community, titles, linear } = await addedLinear()
    const edited = linearSpec('1.0.0', { description: 'Issues from Linear, our way.' })
    await engine.saveConnector(owner, edited)
    expect(await linear()).toMatchObject({ editedFromCommunity: true })
    expect((await engine.communityConnector(owner, '@etlo/linear')).held).toEqual({
      localId: 'linear',
      version: '1.0.0',
      edited: true,
    })
    await community.publish(linearSpec('1.0.1'))
    const before = await titles()

    const refused = engine.updateFromCommunity(owner, 'linear')

    await expect(refused).rejects.toThrow(
      'Your copy of Linear was edited since it was added from the community at 1.0.0. Publish the edit, or discard it, before updating to 1.0.1.',
    )
    expect(await titles()).toEqual(before)
    expect(await linear()).toMatchObject({ version: '1.0.0', description: 'Issues from Linear, our way.' })
  })

  test('goes through on a machine that never fetched the version added from, using local baseHash without fetching versions/', async () => {
    const { engine, community } = await addedLinear()
    await community.publish(linearSpec('1.0.1'))
    const root = workspaceOf(engine).root
    await closeTestEngine(engine)
    const elsewhere = await openTestEngine({
      root,
      allowPrivateNetwork: true,
      community: { baseUrl: community.url, dir: await cacheDir() },
    })

    const updated = await elsewhere.updateFromCommunity(owner, 'linear')

    expect(updated.result).toEqual({ id: 'linear', version: '1.0.1' })
    expect(await elsewhere.connectorDetail(owner, 'linear')).toMatchObject({
      version: '1.0.1',
      addedFrom: { connector: '@etlo/linear', version: '1.0.1' },
    })
  })

  test('updates a community copy installed under a disambiguated local id, preserving its local id', async () => {
    const community = await communityFixture([
      linearSpec('1.0.0'),
      { ...linearSpec('1.0.0', { name: 'Alice Linear' }), author: 'alice' },
    ])
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      blank: true,
      community: { baseUrl: community.url },
    })
    await engine.addFromCommunity(owner, '@etlo/linear', { name: 'Etlo Issues', config: { api_key: 'k3y' } })
    const second = await engine.addFromCommunity(owner, '@alice/linear', {
      name: 'Alice Issues',
      config: { api_key: 'k3y' },
    })
    expect(second.result.connector).toBe('linear_alice')
    expect((await engine.communityConnector(owner, '@alice/linear')).held).toEqual({
      localId: 'linear_alice',
      version: '1.0.0',
      edited: false,
    })

    await community.publish({
      ...linearSpec('1.0.1', { name: 'Alice Linear', description: 'Updated by Alice.' }),
      author: 'alice',
    })
    const updated = await engine.updateFromCommunity(owner, 'linear_alice')
    expect(updated.result).toEqual({ id: 'linear_alice', version: '1.0.1' })
    expect(await engine.connectorDetail(owner, 'linear_alice')).toMatchObject({
      id: 'linear_alice',
      version: '1.0.1',
      description: 'Updated by Alice.',
      addedFrom: { connector: '@alice/linear', version: '1.0.1' },
      editedFromCommunity: false,
    })
  })

  test('a Linear fix published with the command reaches the workspace through the update', async () => {
    const TOKEN = 'maintainer-token-9f8e7d'
    const community = await communityFixture([linearSpec('1.0.0')], { token: TOKEN })
    const engine = await openTestEngine({
      allowPrivateNetwork: true,
      blank: true,
      community: { baseUrl: community.url },
    })
    await engine.addFromCommunity(owner, '@etlo/linear', { name: 'Issues', config: { api_key: 'k3y' } })
    const fixed = linearSpec('1.0.1', {
      description: 'Issues from Linear, with their labels.',
      setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'], fields: ['api_key'] }] },
    })
    fixed.streams = fixed.streams.map((stream) => ({
      ...stream,
      schemaDrift: 'drop',
      fullRefreshReason: 'The fake API takes no updated-since filter.',
    }))
    const parsed = parseConnectorSpec(fixed)
    if (!('spec' in parsed)) throw new Error(parsed.problems.map((p) => p.message).join('; '))
    const publication = {
      spec: fixed,
      record: { sourceMaterial: [] },
      tables: tableSnapshot(parsed.spec, parsed.facts),
    }
    const held = { version: '1.0.0', tables: {} }
    const published = await publishToCommunity(
      { url: community.url, token: TOKEN },
      '@etlo/linear',
      publication,
      held,
    )
    expect(published).toMatchObject({ accepted: { spec: { version: '1.0.1' } } })

    const updated = await engine.updateFromCommunity(owner, 'linear')

    expect(updated.result).toEqual({ id: 'linear', version: '1.0.1' })
    expect(await engine.connectorDetail(owner, 'linear')).toMatchObject({
      version: '1.0.1',
      addedFrom: { connector: '@etlo/linear', version: '1.0.1' },
      spec: fixed,
    })
  })

  test('a copy saved again as it was added is not an edit: the keys may sit in another order', async () => {
    const { engine, community } = await addedLinear()
    const { version, id, ...rest } = linearSpec('1.0.0')
    await engine.saveConnector(owner, { ...rest, version, id })
    await community.publish(linearSpec('1.0.1'))

    const updated = await engine.updateFromCommunity(owner, 'linear')

    expect(updated.result).toEqual({ id: 'linear', version: '1.0.1' })
  })

  test("to a major version shows the connector's change note on the first sync after it, once", async () => {
    const { engine, community, source } = await addedLinear()
    expect(await engine.sync(owner, source.id)).toMatchObject({ status: 'succeeded' })
    const changeNotes = [{ version: '2.0.0', note: 'issue.title is now issue.name.' }]
    await community.publish(linearSpec('2.0.0', { changeNotes }))
    const status = async () => (await engine.sourceStatuses(owner)).find((s) => s.id === source.id)

    await engine.updateFromCommunity(owner, 'linear')
    const events: EngineEvent[] = []
    engine.subscribe(owner, (event) => events.push(event))
    await engine.sync(owner, source.id)

    expect((await status())?.lastRun).toMatchObject({ status: 'succeeded', changeNotes })
    expect(events).toContainEqual(expect.objectContaining({ type: 'sync', status: 'succeeded', changeNotes }))
    await engine.sync(owner, source.id)
    expect((await status())?.lastRun?.changeNotes).toBeUndefined()
  })

  test('is refused when the community holds nothing newer, and for a connector the project wrote', async () => {
    const { engine, titles } = await addedLinear()
    await engine.saveConnector(owner, { ...linearSpec('0.1.0'), id: 'own', name: 'Own' })
    const before = await titles()

    await expect(engine.updateFromCommunity(owner, 'linear')).rejects.toThrow(
      'Connector "linear" was added from the community at 1.0.0, and the community holds 1.0.0, nothing newer',
    )
    await expect(engine.updateFromCommunity(owner, 'own')).rejects.toThrow(
      'Connector "own" wasn\'t added from the community, so there is no newer version to take',
    )
    expect(await titles()).toEqual(before)
  })

  test('updatedCopy refuses a connector id that does not exist in the project', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
    await expect(
      registryOf(engine).updatedCopy('missing', {
        id: '@etlo/linear',
        version: '1.0.1',
        spec: linearSpec('1.0.1'),
      }),
    ).rejects.toThrow('This project has no connector "missing" to update')
  })
})
