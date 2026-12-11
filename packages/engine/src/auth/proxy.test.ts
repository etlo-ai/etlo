import { describe, expect, test } from 'bun:test'
import { clientAddress, parseTrustedProxy } from './proxy.ts'

const proxies = (...values: string[]) => values.map((value) => parseTrustedProxy(value))

describe('parseTrustedProxy', () => {
  test('takes an address or a range, in either family', () => {
    expect(parseTrustedProxy('10.0.0.5')).toEqual({ bytes: Uint8Array.from([10, 0, 0, 5]), prefix: 32 })
    expect(parseTrustedProxy('172.28.0.0/24').prefix).toBe(24)
    expect(parseTrustedProxy('fd7a::/64')).toMatchObject({ prefix: 64 })
    expect(parseTrustedProxy('fd7a::1').bytes).toHaveLength(16)
    expect(parseTrustedProxy('::ffff:10.0.0.5')).toEqual(parseTrustedProxy('10.0.0.5'))
  })

  test('refuses anything else with the flag in the message', () => {
    expect(() => parseTrustedProxy('caddy')).toThrow('--trusted-proxy caddy')
    expect(() => parseTrustedProxy('10.0.0.0/33')).toThrow('up to 32')
    expect(() => parseTrustedProxy('10.0.0.0/x')).toThrow('--trusted-proxy 10.0.0.0/x')
  })
})

describe('clientAddress', () => {
  test('is the peer unless the peer is a trusted proxy', () => {
    expect(clientAddress('203.0.113.1', '198.51.100.7', [])).toBe('203.0.113.1')
    expect(clientAddress('203.0.113.1', '198.51.100.7', proxies('10.0.0.5'))).toBe('203.0.113.1')
    expect(clientAddress(undefined, '198.51.100.7', proxies('10.0.0.5'))).toBeUndefined()
  })

  test('behind a trusted proxy it is the rightmost hop that is not one', () => {
    const trusted = proxies('172.28.0.0/24', 'fd7a::/64')
    expect(clientAddress('172.28.0.3', '198.51.100.7', trusted)).toBe('198.51.100.7')
    expect(clientAddress('172.28.0.3', '1.1.1.1, 198.51.100.7, 172.28.0.9', trusted)).toBe('198.51.100.7')
    expect(clientAddress('172.28.0.3', '198.51.100.7, fd7a::2', trusted)).toBe('198.51.100.7')
    // Bun: an IPv4 peer on a dual-stack socket is reported in the mapped form.
    expect(clientAddress('::ffff:172.28.0.3', '198.51.100.7', trusted)).toBe('198.51.100.7')

    const partialByte = proxies('100.64.0.0/10')
    expect(clientAddress('100.127.0.1', '198.51.100.7', partialByte)).toBe('198.51.100.7')
    expect(clientAddress('100.128.0.1', '198.51.100.7', partialByte)).toBe('100.128.0.1')
  })

  test('falls back to the peer when the header has nothing usable', () => {
    const trusted = proxies('127.0.0.1')
    expect(clientAddress('127.0.0.1', null, trusted)).toBe('127.0.0.1')
    expect(clientAddress('127.0.0.1', '', trusted)).toBe('127.0.0.1')
    expect(clientAddress('127.0.0.1', '127.0.0.1', trusted)).toBe('127.0.0.1')
    expect(clientAddress('127.0.0.1', 'not-an-address', trusted)).toBe('127.0.0.1')
    expect(clientAddress('127.0.0.1', '198.51.100.7, garbage', trusted)).toBe('127.0.0.1')
  })
})
