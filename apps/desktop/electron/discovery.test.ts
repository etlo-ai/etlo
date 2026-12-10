import { describe, expect, test } from 'bun:test'
import {
  announcedBySelf,
  announcedVersion,
  bonjourAdvertiseHost,
  discoveredEngines,
  dnsSdRegisterArgs,
  selfIdentity,
  toDiscoveredEngine,
  type ServiceRecord,
} from './discovery'

const self = { host: 'MacBook-Pro.local', addresses: ['192.168.1.20', '100.101.102.103'] }

const studio: ServiceRecord = {
  name: 'Studio',
  host: 'Studio.local',
  port: 4323,
  addresses: ['192.168.1.30', 'fe80::1'],
  txt: { v: '0.1.6', auth: 'session', path: '/' },
}

describe('selfIdentity', () => {
  test('the computer name and its .local name, from a host name with or without a domain', () => {
    expect(selfIdentity('MacBook-Pro.lan')).toEqual({ name: 'MacBook-Pro', host: 'MacBook-Pro.local' })
    expect(selfIdentity('mini')).toEqual({ name: 'mini', host: 'mini.local' })
  })

  test('a machine without a host name gets the fallbacks', () => {
    expect(selfIdentity('')).toEqual({ name: 'Etlo engine', host: 'etlo.local' })
  })

  test('bonjourAdvertiseHost uses a distinct -etlo.local host so bonjour-service never claims the OS hostname', () => {
    expect(bonjourAdvertiseHost('MacBook-Pro.local')).toBe('MacBook-Pro-etlo.local')
    expect(bonjourAdvertiseHost('mini')).toBe('mini-etlo.local')
    expect(bonjourAdvertiseHost('')).toBe('etlo.local')
  })

  test('dnsSdRegisterArgs registers _etlo._tcp with macOS mDNSResponder without overriding the OS hostname', () => {
    expect(dnsSdRegisterArgs('Studio', 4323, '0.2.0')).toEqual([
      '-R',
      'Studio',
      '_etlo._tcp',
      'local',
      '4323',
      'v=0.2.0',
      'auth=session',
      'path=/',
    ])
  })
})

describe('announcedVersion', () => {
  test('reads v; a missing record, a missing key or a key without a value count as not announced', () => {
    expect(announcedVersion({ v: '0.1.6', auth: 'session' })).toBe('0.1.6')
    expect(announcedVersion(undefined)).toBeUndefined()
    expect(announcedVersion({ auth: 'session' })).toBeUndefined()
    expect(announcedVersion({ v: undefined })).toBeUndefined()
    expect(announcedVersion({ v: '' })).toBeUndefined()
  })
})

describe('toDiscoveredEngine', () => {
  test('prefers the .local name, trailing dot removed, and carries the version', () => {
    expect(toDiscoveredEngine({ ...studio, host: 'Studio.local.' })).toEqual({
      name: 'Studio',
      host: 'Studio.local',
      port: 4323,
      url: 'http://Studio.local:4323',
      version: '0.1.6',
    })
  })

  test('falls back to the first IPv4 address when the target is not a .local name', () => {
    const engine = toDiscoveredEngine({
      ...studio,
      host: 'studio.example.com',
      addresses: ['fe80::1', '10.0.0.7'],
    })
    expect(engine).toEqual({
      name: 'Studio',
      host: '10.0.0.7',
      port: 4323,
      url: 'http://10.0.0.7:4323',
      version: '0.1.6',
    })
  })

  test('no version key means no version field', () => {
    const engine = toDiscoveredEngine({ ...studio, txt: { auth: 'session' } })
    expect(engine).toBeDefined()
    expect('version' in engine!).toBe(false)
  })

  test('nothing to connect to: no .local name and no IPv4, or a port that is not one', () => {
    expect(
      toDiscoveredEngine({ ...studio, host: 'studio.example.com', addresses: ['fe80::1'] }),
    ).toBeUndefined()
    expect(toDiscoveredEngine({ ...studio, port: 0 })).toBeUndefined()
    expect(toDiscoveredEngine({ ...studio, port: 70000 })).toBeUndefined()
  })
})

describe('announcedBySelf', () => {
  test('matches this machine by its .local name or -etlo.local alias, case-insensitively', () => {
    expect(announcedBySelf({ ...studio, host: 'macbook-pro.local', addresses: [] }, self)).toBe(true)
    expect(announcedBySelf({ ...studio, host: 'macbook-pro-etlo.local', addresses: [] }, self)).toBe(true)
  })

  test('matches this machine by any shared address, whatever the name', () => {
    expect(announcedBySelf({ ...studio, host: 'other.local', addresses: ['100.101.102.103'] }, self)).toBe(
      true,
    )
  })

  test('another machine is not self', () => {
    expect(announcedBySelf(studio, self)).toBe(false)
  })
})

describe('discoveredEngines', () => {
  test('leaves out self, folds duplicates of one host and port, drops unusable records, sorts by name', () => {
    const own: ServiceRecord = {
      name: 'MacBook-Pro',
      host: 'MacBook-Pro.local',
      port: 4323,
      addresses: ['192.168.1.20'],
    }
    const again: ServiceRecord = { ...studio, name: 'Studio (2)', host: 'studio.local.' }
    const v6Only: ServiceRecord = { name: 'Six', host: 'six.example.com', port: 4323, addresses: ['fe80::6'] }
    const attic: ServiceRecord = { name: 'Attic', host: 'attic.local', port: 4400 }
    const engines = discoveredEngines([studio, own, again, v6Only, attic], self)
    expect(engines.map((engine) => engine.url)).toEqual([
      'http://attic.local:4400',
      'http://Studio.local:4323',
    ])
  })
})
