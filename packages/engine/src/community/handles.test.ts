import { afterEach, expect, test } from 'bun:test'
import { communityKeys } from '@etlo/connector-sdk'
import { cleanup, communityFixture, openTestEngine, owner } from '../testing/harness.ts'

afterEach(cleanup)

const helpdesk = (version: string) => ({
  id: 'helpdesk',
  name: 'Helpdesk',
  version,
  description: 'Tickets from Helpdesk.',
  category: 'support',
  setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'], fields: ['api_key'] }] },
  config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
  hosts: ['api.helpdesk.test'],
  baseUrl: 'https://api.helpdesk.test',
  streams: [
    {
      name: 'ticket',
      path: '/tickets',
      records: 'tickets',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
      },
      incremental: { cursorField: 'updated_at', param: 'since' },
      schemaDrift: 'drop',
    },
  ],
})

test('first publish automatically claims the handle in the background and saves it for later publishes', async () => {
  const community = await communityFixture([])
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, workerUrl: community.url },
  })
  await engine.saveConnector(owner, helpdesk('1.0.0'))
  expect(await engine.agentSettings(owner)).toMatchObject({
    canPublishToCommunity: true,
    communityHandle: null,
  })

  const published = await engine.publishConnector(owner, 'helpdesk', {
    version: '1.0.0',
    author: '@Alex',
  })

  expect(published.result).toEqual({ published: true, id: '@alex/helpdesk', version: '1.0.0' })
  expect(community.claims).toEqual(['/handles'])
  expect(await engine.agentSettings(owner)).toMatchObject({ communityHandle: 'alex' })
  expect(community.json(communityKeys('@alex/helpdesk').spec)).toEqual(helpdesk('1.0.0'))

  const second = await engine.publishConnector(owner, 'helpdesk', { version: '1.0.1' })
  expect(second.result).toEqual({ published: true, id: '@alex/helpdesk', version: '1.0.1' })
  expect(community.claims).toEqual(['/handles'])
})

test('without a claimed handle or author, a publish is refused before anything is claimed or sent', async () => {
  const community = await communityFixture([])
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, workerUrl: community.url },
  })
  await engine.saveConnector(owner, helpdesk('1.0.0'))

  const refused = await engine.publishConnector(owner, 'helpdesk', { version: '1.0.1' })

  expect(refused.result).toEqual({
    published: false,
    problems: [{ path: ['author'], message: 'Choose a community handle to publish under.' }],
  })
  expect(community.claims).toEqual([])
  expect(community.publishes).toEqual([])
})

test('claiming, releasing, and blocking release while connectors are live', async () => {
  const community = await communityFixture([], { takenHandles: ['taken'] })
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, workerUrl: community.url },
  })
  expect(await engine.agentSettings(owner)).toMatchObject({
    canPublishToCommunity: true,
    communityHandle: null,
  })

  expect(await engine.setCommunityHandle(owner, 'etlo')).toMatchObject({ claimed: false })
  expect(await engine.setCommunityHandle(owner, 'taken')).toMatchObject({ claimed: false })

  const claimed = await engine.setCommunityHandle(owner, '@Alex')
  expect(claimed).toMatchObject({
    claimed: true,
    settings: { canPublishToCommunity: true, communityHandle: 'alex' },
  })
  expect(JSON.stringify(claimed)).not.toContain('etlo_pub_')

  const reset = await engine.setCommunityHandle(owner, null)
  expect(reset).toMatchObject({ claimed: true, settings: { communityHandle: null } })

  const reclaimed = await engine.setCommunityHandle(owner, 'alex')
  expect(reclaimed).toMatchObject({ claimed: true, settings: { communityHandle: 'alex' } })

  await engine.saveConnector(owner, helpdesk('1.0.0'))
  await engine.publishConnector(owner, 'helpdesk', { version: '1.0.0' })
  const blocked = await engine.setCommunityHandle(owner, null)
  expect(blocked).toMatchObject({
    claimed: false,
    problems: [{ path: ['author'], message: expect.stringContaining('published connectors') }],
  })
  expect(await engine.agentSettings(owner)).toMatchObject({ communityHandle: 'alex' })
})

test('a configured maintainer token publishes as @etlo automatically and a custom target slug preserves community metadata', async () => {
  const maintainerToken = 'etlo-maintainer-secret-token'
  const existingRecord = {
    sourceMaterial: [{ type: 'docs' as const, url: 'https://helpdesk.test/docs' }],
    checked: { against: 'real' as const, date: '2026-12-06' },
  }
  const community = await communityFixture(
    [{ ...helpdesk('1.0.0'), author: 'etlo', record: existingRecord }],
    {
      token: maintainerToken,
    },
  )
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, workerUrl: community.url, maintainerToken },
  })
  await engine.saveConnector(owner, { ...helpdesk('1.0.0'), id: 'helpdesk_v2' })

  const settings = await engine.agentSettings(owner)
  expect(settings).toMatchObject({ canPublishToCommunity: true, communityHandle: 'etlo' })
  expect(JSON.stringify(settings)).not.toContain(maintainerToken)

  const published = await engine.publishConnector(owner, 'helpdesk_v2', {
    version: '1.0.1',
    slug: 'helpdesk',
  })
  expect(published.result).toEqual({ published: true, id: '@etlo/helpdesk', version: '1.0.1' })
  expect(community.claims).toEqual([])
  expect(community.json(communityKeys('@etlo/helpdesk').spec)).toEqual(helpdesk('1.0.1'))
  expect(community.json(communityKeys('@etlo/helpdesk').record)).toEqual(existingRecord)
})
