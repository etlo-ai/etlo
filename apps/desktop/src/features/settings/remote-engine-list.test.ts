import { expect, test } from 'bun:test'
import type { Connection, DiscoveredEngine, TailscaleStatus } from '~/lib/desktop'
import { arrangeRemoteEngines } from './remote-engine-list'

const connection = (url: string): Connection => ({
  url,
  name: new URL(url).hostname,
  lastUsed: '2026-10-26T09:00:00.000Z',
})

const lanEngine = (url: string, version?: string): DiscoveredEngine => ({
  name: 'Studio',
  host: new URL(url).hostname,
  port: 4323,
  url,
  version,
})

const tailnet = (...peers: { dnsName: string; online: boolean }[]): TailscaleStatus => ({
  installed: true,
  self: { dnsName: 'self.tail1234.ts.net', ip: '100.64.0.1' },
  peers: peers.map((peer) => ({ ...peer, name: peer.dnsName, ip: '100.64.0.2' })),
})

test('a remembered engine is listed once, under Recent, with what its announcement says', () => {
  const connections = [connection('http://macbookpro.local:4323')]
  const engines = [lanEngine('http://MacBookPro.local:4323', '0.1.8')]

  const { recent, nearby } = arrangeRemoteEngines(connections, engines, undefined)

  expect(recent).toHaveLength(1)
  expect(recent[0]?.tone).toBe('ok')
  expect(recent[0]?.version).toBe('0.1.8')
  expect(nearby).toEqual([])
})

test('until the first browse answers, Recent shows no reachability', () => {
  const { recent } = arrangeRemoteEngines([connection('http://mac-mini.local:4323')], undefined, undefined)
  expect(recent[0]?.tone).toBeUndefined()
})

test('a remembered engine nobody announces is idle', () => {
  const { recent } = arrangeRemoteEngines([connection('http://mac-mini.local:4323')], [], undefined)
  expect(recent[0]?.tone).toBe('idle')
})

test('tailnet devices are guessed at the default port, online first, and skipped when remembered', () => {
  const tailscale = tailnet(
    { dnsName: 'old-mac.tail1234.ts.net', online: false },
    { dnsName: 'studio.tail1234.ts.net', online: true },
    { dnsName: 'mac-mini.tail1234.ts.net', online: true },
  )
  const connections = [connection('http://mac-mini.tail1234.ts.net:4323')]

  const { recent, nearby } = arrangeRemoteEngines(connections, [], tailscale)

  expect(recent[0]?.tone).toBe('ok')
  expect(nearby.map((entry) => entry.url)).toEqual([
    'http://studio.tail1234.ts.net:4323',
    'http://old-mac.tail1234.ts.net:4323',
  ])
  expect(nearby.every((entry) => entry.kind === 'device' && entry.guessed)).toBe(true)
  expect(nearby[1]?.tone).toBe('idle')
  expect(nearby[1]?.meta).toBe('tailnet · offline')
})

test('announced engines come before tailnet devices and carry their version, and a machine reached over both is two entries', () => {
  const engines = [lanEngine('http://studio.local:4323', '0.1.8')]
  const tailscale = tailnet({ dnsName: 'studio.tail1234.ts.net', online: true })

  const { nearby } = arrangeRemoteEngines([], engines, tailscale)

  expect(nearby.map((entry) => entry.kind)).toEqual(['engine', 'device'])
  expect(nearby[0]?.meta).toBe('v0.1.8')
  expect(nearby[0]?.guessed).toBe(false)
})
