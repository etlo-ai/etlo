import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { NetworkInterfaceInfoIPv4, NetworkInterfaceInfoIPv6 } from 'node:os'
import { join } from 'node:path'
import { lanAddresses, readSharingPreference, shareUrls, writeSharingPreference } from './sharing'

const v4 = (address: string, internal = false): NetworkInterfaceInfoIPv4 => ({
  address,
  netmask: '255.255.255.0',
  family: 'IPv4',
  mac: '00:00:00:00:00:00',
  internal,
  cidr: null,
})
const v6 = (address: string, internal = false): NetworkInterfaceInfoIPv6 => ({
  address,
  netmask: 'ffff:ffff:ffff:ffff::',
  family: 'IPv6',
  mac: '00:00:00:00:00:00',
  internal,
  cidr: null,
  scopeid: 0,
})

describe('lanAddresses', () => {
  test('keeps external IPv4 addresses only, link-local excluded, without duplicates', () => {
    const addresses = lanAddresses({
      lo0: [v4('127.0.0.1', true), v6('::1', true)],
      en0: [v4('192.168.1.20'), v6('fe80::1')],
      en1: [v4('169.254.10.5')],
      utun3: [v4('100.101.102.103')],
      bridge0: [v4('192.168.1.20')],
      down: undefined,
    })
    expect(addresses).toEqual(['192.168.1.20', '100.101.102.103'])
  })
})

describe('shareUrls', () => {
  test('one http url per name, duplicates folded', () => {
    expect(shareUrls(['192.168.1.20', 'mac-mini.tail1234.ts.net', '192.168.1.20'], 4323)).toEqual([
      'http://192.168.1.20:4323',
      'http://mac-mini.tail1234.ts.net:4323',
    ])
  })
})

describe('sharing preference', () => {
  let dir: string
  let path: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sharing-'))
    path = join(dir, 'sharing.json')
  })

  afterEach(() => {
    mock.restore()
    rmSync(dir, { recursive: true, force: true })
  })

  test('off without a file, on with its scope after writing, off again after writing false', () => {
    expect(readSharingPreference(path)).toEqual({ enabled: false })
    writeSharingPreference(path, { enabled: true, scope: 'tailnet' })
    expect(readSharingPreference(path)).toEqual({ enabled: true, scope: 'tailnet' })
    writeSharingPreference(path, { enabled: true, scope: 'lan' })
    expect(readSharingPreference(path)).toEqual({ enabled: true, scope: 'lan' })
    writeSharingPreference(path, { enabled: false })
    expect(readSharingPreference(path)).toEqual({ enabled: false })
  })

  test('a damaged file, or one without a scope it knows, means off', () => {
    const warn = spyOn(console, 'error').mockImplementation(() => {})
    writeFileSync(path, 'nope')
    expect(readSharingPreference(path)).toEqual({ enabled: false })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Ignoring ${path}`))
    writeFileSync(path, JSON.stringify({ version: 1, enabled: true }))
    expect(readSharingPreference(path)).toEqual({ enabled: false })
    writeFileSync(path, JSON.stringify({ version: 1, enabled: true, scope: 'moon' }))
    expect(readSharingPreference(path)).toEqual({ enabled: false })
  })
})
