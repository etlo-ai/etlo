import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  APP_BUNDLE_BINARY,
  needsRunningApp,
  parseTailscaleStatus,
  statusFromFailure,
  tailscaleBinary,
} from './tailscale'

const sample = readFileSync(join(import.meta.dir, 'fixtures/tailscale-status.json'), 'utf8')

describe('parseTailscaleStatus', () => {
  test('reads self and the peers: DNS name without the dot, first IPv4, online flag, sorted by name', () => {
    const status = parseTailscaleStatus(sample)
    expect(status.installed).toBe(true)
    expect(status.self).toEqual({ dnsName: 'mac-mini.tail1234.ts.net', ip: '100.101.102.103' })
    expect(status.peers).toEqual([
      { name: 'phone', dnsName: 'phone.tail1234.ts.net', ip: '100.64.0.3', online: false },
      { name: 'work-laptop', dnsName: 'work-laptop.tail1234.ts.net', ip: '100.64.0.2', online: true },
    ])
  })

  test('a daemon that is stopped or logged out is installed but not connected (no self)', () => {
    const stopped = JSON.stringify({ ...JSON.parse(sample), BackendState: 'NeedsLogin' })
    const status = parseTailscaleStatus(stopped)
    expect(status.installed).toBe(true)
    expect(status.self).toBeUndefined()
  })

  test('without MagicDNS the IP stands in for the name', () => {
    const noDns = JSON.stringify({
      BackendState: 'Running',
      Self: { HostName: 'a', DNSName: '', TailscaleIPs: ['100.64.0.1'] },
      Peer: { k: { HostName: 'b', DNSName: '', TailscaleIPs: ['100.64.0.9'], Online: true } },
    })
    const status = parseTailscaleStatus(noDns)
    expect(status.self).toEqual({ dnsName: '100.64.0.1', ip: '100.64.0.1' })
    expect(status.peers[0]).toEqual({ name: 'b', dnsName: '100.64.0.9', ip: '100.64.0.9', online: true })
  })

  test('an empty status (no Self, no Peer) parses to nothing', () => {
    expect(parseTailscaleStatus('{}')).toEqual({ installed: true, self: undefined, peers: [] })
  })
})

describe('tailscaleBinary', () => {
  test('falls back to the bare name on PATH when no known install is present', () => {
    expect(tailscaleBinary('freebsd')).toBe('tailscale')
  })
})

describe('needsRunningApp', () => {
  test('only the macOS app-bundle executable can launch the GUI app', () => {
    expect(needsRunningApp(APP_BUNDLE_BINARY, 'darwin')).toBe(true)
  })

  test('the Homebrew CLI, the bare name and other platforms start nothing', () => {
    expect(needsRunningApp('/opt/homebrew/bin/tailscale', 'darwin')).toBe(false)
    expect(needsRunningApp('/usr/local/bin/tailscale', 'darwin')).toBe(false)
    expect(needsRunningApp('tailscale', 'darwin')).toBe(false)
    expect(needsRunningApp(APP_BUNDLE_BINARY, 'linux')).toBe(false)
    expect(needsRunningApp('/usr/bin/tailscale', 'linux')).toBe(false)
    expect(needsRunningApp('C:\\Program Files\\Tailscale\\tailscale.exe', 'win32')).toBe(false)
  })
})

describe('statusFromFailure', () => {
  test('no binary means not installed', () => {
    expect(statusFromFailure(Object.assign(new Error('spawn tailscale ENOENT'), { code: 'ENOENT' }))).toEqual(
      {
        installed: false,
        peers: [],
      },
    )
  })

  test('a daemon that does not answer (timeout, non-zero exit) is installed but not connected', () => {
    const timedOut = Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' })
    expect(statusFromFailure(timedOut)).toEqual({ installed: true, peers: [] })
    const failed = Object.assign(new Error('Command failed'), { code: 1 })
    expect(statusFromFailure(failed)).toEqual({ installed: true, peers: [] })
  })
})
