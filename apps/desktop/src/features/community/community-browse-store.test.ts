import { expect, test } from 'bun:test'
import {
  communityTileStatus,
  createCommunityFeaturedStore,
  createCommunityFilterStore,
  createCommunityQuickAddStore,
  createCommunitySelectionStore,
  featuredConnectors,
  groupCommunityConnectors,
  hasCommunityUpdate,
  installedByCommunityId,
} from '~/features/community/community-browse-store'
import type { CommunityEntry } from '~/lib/engine'

function entry(
  id: string,
  name: string,
  category: CommunityEntry['category'],
  description = `${name} data.`,
  transport?: CommunityEntry['transport'],
): CommunityEntry {
  return {
    id,
    name,
    version: '1.0.0',
    category,
    ...(transport ? { transport } : {}),
    description,
    publishedAt: '2026-12-04T09:00:00Z',
  }
}

test('the community selection store opens a connector, closes back to the list and skips unchanged updates', () => {
  const selection = createCommunitySelectionStore()
  const seen: (string | null)[] = []
  selection.subscribe(() => void seen.push(selection.getSnapshot()))

  expect(selection.getSnapshot()).toBeNull()
  selection.close()
  expect(seen).toEqual([])

  selection.open('stripe')
  selection.open('stripe')
  selection.open('hubspot')
  selection.close()
  expect(selection.getSnapshot()).toBeNull()
  expect(seen).toEqual(['stripe', 'hubspot', null])
})

test('the community quick-add store tracks the active connector and ignores stale finishes', () => {
  const quickAdd = createCommunityQuickAddStore()
  expect(quickAdd.getSnapshot()).toBeNull()
  quickAdd.start('hacker_news')
  expect(quickAdd.getSnapshot()).toBe('hacker_news')
  quickAdd.start('steam_charts')
  quickAdd.finish('hacker_news')
  expect(quickAdd.getSnapshot()).toBe('steam_charts')
  quickAdd.finish('steam_charts')
  expect(quickAdd.getSnapshot()).toBeNull()
})

test('the community filter store updates search and category independently and ignores unchanged snapshots', () => {
  const filter = createCommunityFilterStore()
  let notified = 0
  filter.subscribe(() => {
    notified++
  })

  expect(filter.getSnapshot()).toEqual({ search: '', category: null })

  filter.setSearch('')
  filter.pickCategory(null)
  expect(notified).toBe(0)

  filter.setSearch('stripe')
  expect(filter.getSnapshot()).toEqual({ search: 'stripe', category: null })

  filter.pickCategory('billing')
  expect(filter.getSnapshot()).toEqual({ search: 'stripe', category: 'billing' })

  const beforeRepeat = filter.getSnapshot()
  filter.setSearch('stripe')
  filter.pickCategory('billing')
  expect(filter.getSnapshot()).toBe(beforeRepeat)
  expect(notified).toBe(2)

  filter.pickCategory(null)
  expect(filter.getSnapshot()).toEqual({ search: 'stripe', category: null })
  expect(notified).toBe(3)
})

test('the community featured store switches spotlight index and clamps negatives', () => {
  const featured = createCommunityFeaturedStore()
  expect(featured.getSnapshot()).toBe(0)
  featured.select(2)
  expect(featured.getSnapshot()).toBe(2)
  featured.select(-1)
  expect(featured.getSnapshot()).toBe(0)
})

test('featuredConnectors stays empty for a single connector and puts open datasets first up to three', () => {
  const github = entry('@etlo/github', 'GitHub', 'developer_tools')
  const scryfall = entry('@etlo/scryfall', 'Magic: The Gathering', 'open_data')
  const stripe = entry('@etlo/stripe', 'Stripe', 'billing')
  const hubspot = entry('@etlo/hubspot', 'HubSpot', 'crm')

  expect(featuredConnectors([github])).toEqual([])
  expect(featuredConnectors([github, stripe, scryfall, hubspot]).map((c) => c.id)).toEqual([
    '@etlo/scryfall',
    '@etlo/github',
    '@etlo/stripe',
  ])
})

test('groupCommunityConnectors separates open datasets, websites, and tools, and labels tools as Connectors when alone', () => {
  const mixed = groupCommunityConnectors([
    entry('@etlo/github', 'GitHub', 'developer_tools'),
    entry('@etlo/scryfall', 'Magic: The Gathering', 'open_data'),
    entry('@etlo/hacker_news', 'Hacker News', 'open_data', 'Front page stories', 'browser'),
    entry('@etlo/steam_charts', 'Steam Charts', 'open_data', 'Live player counts', 'browser'),
    entry('@etlo/stripe', 'Stripe', 'billing'),
    entry('@etlo/misc', 'Misc', null),
  ])

  expect(
    mixed.map((group) => ({
      key: group.key,
      label: group.label,
      subtitle: group.subtitle,
      ids: group.connectors.map((connector) => connector.id),
    })),
  ).toEqual([
    { key: 'open_data', label: 'Open datasets', subtitle: 'No API key', ids: ['@etlo/scryfall'] },
    {
      key: 'websites',
      label: 'Websites',
      subtitle: 'Desktop browser',
      ids: ['@etlo/hacker_news', '@etlo/steam_charts'],
    },
    {
      key: 'tools',
      label: 'Tools',
      subtitle: 'API key',
      ids: ['@etlo/github', '@etlo/stripe', '@etlo/misc'],
    },
  ])

  const toolsOnly = groupCommunityConnectors([entry('@etlo/github', 'GitHub', 'developer_tools')])
  expect(toolsOnly).toEqual([
    {
      key: 'tools',
      label: 'Connectors',
      subtitle: null,
      connectors: [entry('@etlo/github', 'GitHub', 'developer_tools')],
    },
  ])
})

test('hasCommunityUpdate is true only for unedited copied connectors behind the community version', () => {
  expect(
    hasCommunityUpdate({ version: '1.0.2', held: { localId: 'scryfall', version: '1.0.1', edited: false } }),
  ).toBe(true)
  expect(
    hasCommunityUpdate({ version: '1.1.0', held: { localId: 'scryfall', version: '1.0.9', edited: false } }),
  ).toBe(true)
  expect(
    hasCommunityUpdate({ version: '2.0.0', held: { localId: 'scryfall', version: '1.9.9', edited: false } }),
  ).toBe(true)
  expect(
    hasCommunityUpdate({ version: '1.0.2', held: { localId: 'scryfall', version: '1.0.1', edited: true } }),
  ).toBe(false)
  expect(
    hasCommunityUpdate({ version: '1.0.2', held: { localId: 'scryfall', version: '1.0.2', edited: false } }),
  ).toBe(false)
  expect(
    hasCommunityUpdate({ version: '1.0.1', held: { localId: 'scryfall', version: '1.0.2', edited: false } }),
  ).toBe(false)
  expect(hasCommunityUpdate({ version: '1.0.2', held: null })).toBe(false)
  expect(
    hasCommunityUpdate({ version: 'dev', held: { localId: 'scryfall', version: '1.0.1', edited: false } }),
  ).toBe(false)
})

test('communityTileStatus matches by addedFrom and classifies available, updatable, edited, and added', () => {
  expect(communityTileStatus({ id: '@etlo/scryfall', version: '1.0.2' }, undefined)).toEqual({
    kind: 'available',
  })
  expect(
    communityTileStatus(
      { id: '@etlo/scryfall', version: '1.0.2' },
      {
        id: 'scryfall_etlo',
        addedFrom: { connector: '@etlo/scryfall', version: '1.0.1' },
        editedFromCommunity: false,
      },
    ),
  ).toEqual({ kind: 'update', localId: 'scryfall_etlo', version: '1.0.2' })
  expect(
    communityTileStatus(
      { id: '@etlo/scryfall', version: '1.0.2' },
      {
        id: 'scryfall',
        addedFrom: { connector: '@etlo/scryfall', version: '1.0.1' },
        editedFromCommunity: true,
      },
    ),
  ).toEqual({ kind: 'edited', localId: 'scryfall' })
  expect(
    communityTileStatus(
      { id: '@etlo/scryfall', version: '1.0.2' },
      {
        id: 'scryfall',
        addedFrom: { connector: '@etlo/scryfall', version: '1.0.2' },
        editedFromCommunity: false,
      },
    ),
  ).toEqual({ kind: 'added', localId: 'scryfall' })
  const byCommunity = installedByCommunityId([
    { id: 'usgs_earthquakes', addedFrom: null },
    { id: 'usgs_earthquakes_etlo', addedFrom: { connector: '@etlo/usgs_earthquakes', version: '1.0.0' } },
  ])
  expect(byCommunity.get('@etlo/usgs_earthquakes')?.id).toBe('usgs_earthquakes_etlo')
  expect(byCommunity.has('usgs_earthquakes')).toBe(false)
})
