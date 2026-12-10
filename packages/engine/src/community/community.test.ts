import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { communityKeys } from '@etlo/connector-sdk'
import { CommunityClient } from './community-client.ts'
import {
  cleanup,
  communityCacheDir as cacheDir,
  communityFixture,
  onCleanup,
  openTestEngine,
  owner,
} from '../testing/harness.ts'

afterEach(cleanup)

function spec(id: string, name: string, category: string, description: string) {
  return {
    id,
    name,
    version: '1.2.0',
    description,
    category,
    icon: `<svg xmlns="http://www.w3.org/2000/svg"><title>${name}</title></svg>`,
    setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'], fields: ['api_key'] }] },
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
    streams: [
      {
        name: 'item',
        path: '/items',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
      },
    ],
  }
}

const published = [
  spec('tracker', 'Tracker', 'developer_tools', 'Issues and projects.'),
  spec('issue_hub', 'Issue Hub', 'support', 'Support tickets.'),
  spec('invoicer', 'Invoicer', 'billing', 'Invoices and payments.'),
]

const ids = (found: { id: string }[]) => found.map((connector) => connector.id)

test('the Community page lists what the community holds, fetched from its URL', async () => {
  const community = await communityFixture(published)
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir: await cacheDir() },
  })

  const listed = await engine.communityList(owner)

  expect(listed.stale).toBe(false)
  expect(Date.parse(listed.refreshedAt)).toBeGreaterThan(Date.now() - 10_000)
  expect(listed.connectors).toContainEqual({
    id: '@etlo/invoicer',
    name: 'Invoicer',
    version: '1.2.0',
    category: 'billing',
    description: 'Invoices and payments.',
    publishedAt: expect.any(String),
  })
  expect(ids(listed.connectors)).toEqual(['@etlo/invoicer', '@etlo/issue_hub', '@etlo/tracker'])
})

test('with the community gone, the page shows the list last fetched and says when that was', async () => {
  const community = await communityFixture(published)
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir: await cacheDir() },
  })
  const online = await engine.communityList(owner)
  await community.stop()

  const offline = await engine.communityList(owner)

  expect(offline.stale).toBe(true)
  expect(offline.refreshedAt).toBe(online.refreshedAt)
  expect(ids(offline.connectors)).toEqual(['@etlo/invoicer', '@etlo/issue_hub', '@etlo/tracker'])
})

test('the cache is the machine’s, not a workspace’s: a second workspace reads what the first fetched', async () => {
  const community = await communityFixture(published)
  const dir = await cacheDir()
  const first = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir },
  })
  const fetched = await first.communityList(owner)
  await community.stop()

  const second = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir },
  })
  const listed = await second.communityList(owner)

  expect(listed).toEqual({ ...fetched, stale: true })
})

test('a connector’s detail shows its streams, setup and spec as the community holds it, offline once fetched', async () => {
  const community = await communityFixture(published)
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir: await cacheDir() },
  })

  const detail = await engine.communityConnector(owner, '@etlo/tracker')

  expect(detail).toMatchObject({
    id: '@etlo/tracker',
    name: 'Tracker',
    version: '1.2.0',
    category: 'developer_tools',
    transport: 'http',
    hosts: ['api.example.com'],
    streams: [
      {
        name: 'item',
        syncMode: 'snapshot',
        primaryKey: ['id'],
        columns: 2,
        columnList: [
          { name: 'id', type: 'VARCHAR', role: 'pk', description: null },
          { name: 'title', type: 'VARCHAR', role: null, description: null },
        ],
        childTables: [],
      },
    ],
    setup: { steps: [{ title: 'Create an API key' }] },
    configFields: [{ key: 'api_key', type: 'secret' }],
    problems: [],
  })
  expect(detail.spec).toEqual(published[0])
  expect(await engine.communityIcon(owner, '@etlo/tracker')).toEqual({ svg: published[0]!.icon })

  await community.stop()
  expect(await engine.communityConnector(owner, '@etlo/tracker')).toEqual(detail)
  await expect(engine.communityConnector(owner, '@etlo/nope')).rejects.toThrow(
    'The community has no connector "@etlo/nope"',
  )
})

test('a connector’s detail reports a project copy by addedFrom, never blocked by an unlinked local connector', async () => {
  const community = await communityFixture(published)
  const root = await mkdtemp(join(tmpdir(), 'etlo-test-'))
  onCleanup(() => rm(root, { recursive: true, force: true }))
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    root,
    community: { baseUrl: community.url, dir: await cacheDir() },
  })
  expect((await engine.communityConnector(owner, '@etlo/tracker')).held).toBeNull()

  await engine.saveConnector(owner, spec('tracker', 'My tracker', 'developer_tools', 'My issues.'))
  expect((await engine.communityConnector(owner, '@etlo/tracker')).held).toBeNull()

  await engine.saveConnector(owner, spec('issue_hub_etlo', 'Issue Hub', 'support', 'Support tickets.'))
  const lineage = JSON.stringify({ connector: '@etlo/issue_hub', version: '1.1.0' })
  await writeFile(join(root, 'connectors', 'issue_hub_etlo', 'added-from.json'), lineage)
  expect((await engine.communityConnector(owner, '@etlo/issue_hub')).held).toEqual({
    localId: 'issue_hub_etlo',
    version: '1.1.0',
    edited: false,
  })
})

test('the agent’s search finds community connectors by name, kind of data or category, best match first', async () => {
  const community = await communityFixture([
    ...published,
    { id: 'broken', name: 'Broken issues', version: '1.0.0' },
  ])
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir: await cacheDir() },
  })

  expect(ids(await engine.searchCommunity(owner, { text: 'issue' }))).toEqual([
    '@etlo/broken',
    '@etlo/issue_hub',
    '@etlo/tracker',
  ])
  expect(ids(await engine.searchCommunity(owner, { text: 'Invoices' }))).toEqual(['@etlo/invoicer'])
  expect(ids(await engine.searchCommunity(owner, { text: 'support tickets' }))).toEqual(['@etlo/issue_hub'])
  expect(ids(await engine.searchCommunity(owner, { category: 'billing' }))).toEqual(['@etlo/invoicer'])
  expect(ids(await engine.searchCommunity(owner, { text: 'issue', category: 'support' }))).toEqual([
    '@etlo/issue_hub',
  ])
  expect(ids(await engine.searchCommunity(owner, { text: 'spreadsheet' }))).toEqual([])
  expect(ids(await engine.searchCommunity(owner, {}))).toEqual([
    '@etlo/broken',
    '@etlo/invoicer',
    '@etlo/issue_hub',
    '@etlo/tracker',
  ])
  await community.stop()
  expect(ids(await engine.searchCommunity(owner, { text: 'invoices' }))).toEqual(['@etlo/invoicer'])
})

test('an index entry whose id isn’t an author-scoped community id is dropped and names no cache file', async () => {
  const community = await communityFixture(published)
  const escaping = '../../escape'
  const indexKey = communityKeys('').index
  const index = community.json(indexKey) as { connectors: unknown[] }
  const entry = {
    id: escaping,
    name: 'Escape',
    version: '1.2.0',
    category: null,
    description: '',
    publishedAt: new Date().toISOString(),
  }
  await community.put(indexKey, JSON.stringify({ connectors: [...index.connectors, entry] }))
  await community.put('escape/connector.json', JSON.stringify(published[0]))
  const machine = await cacheDir()
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir: join(machine, 'cache') },
  })

  await expect(engine.communityList(owner)).rejects.toThrow("The community's index isn't readable")
  expect(await readdir(machine)).toEqual([])
})

test('a path-like version from a project file names no cache file and no key', async () => {
  const community = await communityFixture(published)
  const machine = await cacheDir()
  const client = new CommunityClient({
    baseUrl: community.url,
    dir: join(machine, 'cache'),
    allowPrivateNetwork: true,
  })
  const escaping = '../../../escape'

  expect(await client.specAt('@etlo/tracker', escaping)).toBeUndefined()
  await client.keepSpec('@etlo/tracker', escaping, published[0])

  expect(community.reads).toEqual([])
  expect(await readdir(machine)).toEqual([])
})

test('with nothing fetched before and the community gone, the page is told why there is nothing to show', async () => {
  const community = await communityFixture(published)
  await community.stop()
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir: await cacheDir() },
  })

  await expect(engine.communityList(owner)).rejects.toThrow("The community at 127.0.0.1 couldn't be read")
})

test('a connector’s detail exposes flattened columns, primary keys, cursor role, descriptions and child tables', async () => {
  const rich = {
    id: 'cards',
    name: 'Cards',
    version: '1.0.0',
    description: 'Cards and tags.',
    category: 'open_data',
    setup: { steps: [{ title: 'Add source' }] },
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    streams: [
      {
        name: 'card',
        path: '/cards',
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at', in: 'query', param: 'since' },
        schema: {
          type: 'object',
          properties: {
            id: { type: ['null', 'string'] },
            updated_at: { type: ['null', 'string'], format: 'date-time' },
            price: { type: ['null', 'number'], description: 'Latest market price.' },
            tags: { type: ['null', 'array'], singular: 'tag', items: { type: ['null', 'string'] } },
          },
        },
      },
    ],
  }
  const community = await communityFixture([rich])
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir: await cacheDir() },
  })

  const detail = await engine.communityConnector(owner, '@etlo/cards')

  expect(detail.streams).toEqual([
    expect.objectContaining({
      name: 'card',
      syncMode: 'incremental',
      columnList: [
        { name: 'id', type: 'VARCHAR', role: 'pk', description: null },
        { name: 'updated_at', type: 'TIMESTAMP', role: 'cursor', description: null },
        { name: 'price', type: 'DOUBLE', role: null, description: 'Latest market price.' },
      ],
      childTables: [
        {
          name: 'card_tag',
          parentKey: ['card_id'],
          columns: [
            { name: 'card_id', type: 'VARCHAR', role: 'fk', description: null },
            { name: 'value', type: 'VARCHAR', role: null, description: null },
          ],
        },
      ],
    }),
  ])
})

test('a cached spec is refreshed when the community republishes the same version with a newer publishedAt', async () => {
  const original = spec('tracker', 'Old Tracker', 'developer_tools', 'Old description.')
  const community = await communityFixture([original])
  const indexKey = communityKeys('').index
  const before = community.json(indexKey) as {
    connectors: { id: string; publishedAt: string }[]
  }
  before.connectors[0]!.publishedAt = '2025-01-01T00:00:00.000Z'
  await community.put(indexKey, JSON.stringify(before))

  const dir = await cacheDir()
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, dir },
  })
  expect((await engine.communityConnector(owner, '@etlo/tracker')).name).toBe('Old Tracker')

  const replaced = {
    ...spec('tracker', 'New Tracker', 'open_data', 'New description.'),
    icon: '<svg xmlns="http://www.w3.org/2000/svg"><title>New</title></svg>',
  }
  await community.publish(replaced)
  await engine.communityList(owner)

  const refreshed = await engine.communityConnector(owner, '@etlo/tracker')
  expect(refreshed.name).toBe('New Tracker')
  expect(refreshed.spec).toEqual(replaced)
  expect(await engine.communityIcon(owner, '@etlo/tracker')).toEqual({ svg: replaced.icon })
})
