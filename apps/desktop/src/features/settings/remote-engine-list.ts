import type { Connection, DiscoveredEngine, TailscalePeer, TailscaleStatus } from '~/lib/desktop'

const DEFAULT_SHARE_PORT = '4323'

export type EngineKind = 'engine' | 'device'

export interface RecentEntry {
  connection: Connection
  tone: 'ok' | 'idle' | undefined
  version: string | undefined
}

export interface NearbyEntry {
  kind: EngineKind
  tone: 'ok' | 'idle'
  name: string
  url: string
  address: string
  meta: string | undefined
  guessed: boolean
}

interface Seen {
  online: boolean
  version: string | undefined
}

const peerUrl = (peer: TailscalePeer) => `http://${peer.dnsName}:${DEFAULT_SHARE_PORT}`

const peersByReach = (tailscale: TailscaleStatus | undefined) =>
  [...(tailscale?.peers ?? [])].sort((a, b) => Number(b.online) - Number(a.online))

function addressKey(url: string) {
  const parsed = new URL(url)
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

function seenNearby(engines: DiscoveredEngine[], peers: TailscalePeer[]) {
  const seen = new Map<string, Seen>()
  for (const peer of peers) {
    seen.set(addressKey(peerUrl(peer)), { online: peer.online, version: undefined })
  }
  for (const engine of engines) {
    seen.set(addressKey(engine.url), { online: true, version: engine.version })
  }
  return seen
}

export function arrangeRemoteEngines(
  connections: Connection[],
  engines: DiscoveredEngine[] | undefined,
  tailscale: TailscaleStatus | undefined,
) {
  const peers = peersByReach(tailscale)
  const seen = seenNearby(engines ?? [], peers)
  const known = new Set<string>()
  const recent: RecentEntry[] = []
  for (const connection of connections) {
    const key = addressKey(connection.url)
    known.add(key)
    const match = seen.get(key)
    let tone: RecentEntry['tone']
    if (engines) tone = match?.online ? 'ok' : 'idle'
    recent.push({ connection, tone, version: match?.version })
  }
  const nearby: NearbyEntry[] = []
  for (const engine of engines ?? []) {
    if (known.has(addressKey(engine.url))) continue
    const version = engine.version ? `v${engine.version}` : undefined
    nearby.push({
      kind: 'engine',
      tone: 'ok',
      name: engine.name,
      url: engine.url,
      address: engine.url,
      meta: version,
      guessed: false,
    })
  }
  for (const peer of peers) {
    const url = peerUrl(peer)
    if (known.has(addressKey(url))) continue
    const meta = peer.online ? 'tailnet' : 'tailnet · offline'
    nearby.push({
      kind: 'device',
      tone: peer.online ? 'ok' : 'idle',
      name: peer.name,
      url,
      address: peer.dnsName,
      meta,
      guessed: true,
    })
  }
  return { recent, nearby }
}
