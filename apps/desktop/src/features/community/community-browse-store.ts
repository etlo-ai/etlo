import type { BrowseFilter } from '~/features/data/sources/connector-browse'
import type { CommunityConnectorDetail, CommunityEntry, ConnectorSummary } from '~/lib/engine'
import { createStore } from '~/lib/store'

const NO_CONNECTOR: string | null = null
const MAX_FEATURED = 3

export interface CommunityGroup {
  key: 'open_data' | 'websites' | 'tools'
  label: string
  subtitle: string | null
  connectors: CommunityEntry[]
}

export function createCommunitySelectionStore() {
  return createStore(NO_CONNECTOR, (_read, publish) => ({
    open: (id: string) => publish(id),
    close: () => publish(null),
  }))
}

export function createCommunityQuickAddStore() {
  return createStore(NO_CONNECTOR, (_read, publish) => ({
    start: (id: string) => publish(id),
    finish: (id: string) => {
      if (_read() === id) publish(null)
    },
  }))
}

const INITIAL_FILTER: BrowseFilter = { search: '', category: null }

function sameFilter(before: BrowseFilter, after: BrowseFilter) {
  return before.search === after.search && before.category === after.category
}

export function createCommunityFilterStore() {
  return createStore(
    INITIAL_FILTER,
    (read, publish) => ({
      setSearch: (search: string) => publish({ ...read(), search }),
      pickCategory: (category: BrowseFilter['category']) => publish({ ...read(), category }),
    }),
    sameFilter,
  )
}

export function createCommunityFeaturedStore() {
  return createStore(0, (_read, publish) => ({
    select: (index: number) => publish(Math.max(0, index)),
  }))
}

const SPOTLIGHT_ORDER = ['@etlo/scryfall', '@etlo/lichess', '@etlo/formula1'] as const

export function featuredConnectors(connectors: readonly CommunityEntry[]): CommunityEntry[] {
  if (connectors.length < 2) return []
  const byId = new Map(connectors.map((connector) => [connector.id, connector]))
  const picked: CommunityEntry[] = []
  const seen = new Set<string>()
  for (const id of SPOTLIGHT_ORDER) {
    const match = byId.get(id)
    if (match) {
      picked.push(match)
      seen.add(match.id)
    }
  }
  for (const connector of connectors) {
    if (connector.category === 'open_data' && connector.transport !== 'browser' && !seen.has(connector.id)) {
      picked.push(connector)
      seen.add(connector.id)
    }
  }
  for (const connector of connectors) {
    if (!seen.has(connector.id)) {
      picked.push(connector)
      seen.add(connector.id)
    }
  }
  return picked.slice(0, MAX_FEATURED)
}

function orderOpenDatasets(connectors: readonly CommunityEntry[]): CommunityEntry[] {
  const rank = new Map<string, number>(SPOTLIGHT_ORDER.map((id, index) => [id, index]))
  return [...connectors].sort((a, b) => {
    const rankA = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER
    const rankB = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER
    if (rankA !== rankB) return rankA - rankB
    return a.name.localeCompare(b.name)
  })
}

export function groupCommunityConnectors(connectors: readonly CommunityEntry[]): CommunityGroup[] {
  const openData = orderOpenDatasets(
    connectors.filter((connector) => connector.category === 'open_data' && connector.transport !== 'browser'),
  )
  const websites = connectors
    .filter((connector) => connector.transport === 'browser')
    .toSorted((a, b) => a.name.localeCompare(b.name))
  const tools = connectors.filter(
    (connector) => connector.category !== 'open_data' && connector.transport !== 'browser',
  )
  const groups: CommunityGroup[] = []
  if (openData.length > 0) {
    groups.push({ key: 'open_data', label: 'Open datasets', subtitle: 'No API key', connectors: openData })
  }
  if (websites.length > 0) {
    groups.push({ key: 'websites', label: 'Websites', subtitle: 'Desktop browser', connectors: websites })
  }
  if (tools.length > 0) {
    const alongside = openData.length > 0 || websites.length > 0
    groups.push({
      key: 'tools',
      label: alongside ? 'Tools' : 'Connectors',
      subtitle: alongside ? 'API key' : null,
      connectors: tools,
    })
  }
  return groups
}

function parseVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function hasCommunityUpdate(connector: Pick<CommunityConnectorDetail, 'version' | 'held'>) {
  if (!connector.held || connector.held.edited) return false
  const next = parseVersion(connector.version)
  const current = parseVersion(connector.held.version)
  if (!next || !current) return false
  if (next[0] !== current[0]) return next[0] > current[0]
  if (next[1] !== current[1]) return next[1] > current[1]
  return next[2] > current[2]
}

export type TileStatus =
  | { kind: 'available' }
  | { kind: 'update'; localId: string; version: string }
  | { kind: 'edited'; localId: string }
  | { kind: 'added'; localId: string }

export function installedByCommunityId<T extends Pick<ConnectorSummary, 'addedFrom'>>(
  connectors: readonly T[],
) {
  const byCommunity = new Map<string, T>()
  for (const connector of connectors) {
    if (connector.addedFrom) byCommunity.set(connector.addedFrom.connector, connector)
  }
  return byCommunity
}

export function communityTileStatus(
  entry: Pick<CommunityEntry, 'id' | 'version'>,
  local: Pick<ConnectorSummary, 'id' | 'addedFrom' | 'editedFromCommunity'> | undefined,
): TileStatus {
  if (!local?.addedFrom || local.addedFrom.connector !== entry.id) return { kind: 'available' }
  if (local.editedFromCommunity) return { kind: 'edited', localId: local.id }
  return hasCommunityUpdate({
    version: entry.version,
    held: { localId: local.id, version: local.addedFrom.version, edited: false },
  })
    ? { kind: 'update', localId: local.id, version: entry.version }
    : { kind: 'added', localId: local.id }
}
