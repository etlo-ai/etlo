import { isIP } from 'node:net'

export interface TrustedProxy {
  bytes: Uint8Array
  prefix: number
}

function ipv4Bytes(address: string) {
  return Uint8Array.from(address.split('.').map(Number))
}

// Bun: an IPv4 peer on a dual-stack socket is reported as ::ffff:a.b.c.d.
function ipv6Bytes(address: string) {
  let text = address.replace(/%.*$/, '')
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number]
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, tail] = text.split('::') as [string, string | undefined]
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const gap = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0')
  const groups = [...left, ...gap, ...right].map((group) => parseInt(group, 16))
  const bytes = new Uint8Array(16)
  groups.forEach((group, index) => {
    bytes[index * 2] = group >> 8
    bytes[index * 2 + 1] = group & 0xff
  })
  const mapped = bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff
  return mapped ? bytes.slice(12) : bytes
}

function bytesOf(address: string) {
  const family = isIP(address)
  if (family === 4) return ipv4Bytes(address)
  if (family === 6) return ipv6Bytes(address)
  return undefined
}

export function parseTrustedProxy(value: string) {
  const slash = value.indexOf('/')
  const address = slash < 0 ? value : value.slice(0, slash)
  const bytes = bytesOf(address)
  if (!bytes) {
    throw new Error(
      `--trusted-proxy ${value}: give an address (10.0.0.5) or a range (172.28.0.0/24, fd7a::/64)`,
    )
  }
  const bits = bytes.length * 8
  if (slash < 0) return { bytes, prefix: bits }
  const prefix = Number(value.slice(slash + 1))
  if (!/^\d+$/.test(value.slice(slash + 1)) || prefix > bits) {
    throw new Error(`--trusted-proxy ${value}: the prefix length must be a number up to ${bits}`)
  }
  return { bytes, prefix }
}

function inNetwork(bytes: Uint8Array, network: TrustedProxy) {
  if (bytes.length !== network.bytes.length) return false
  let remaining = network.prefix
  for (let index = 0; index < bytes.length && remaining > 0; index++) {
    const take = Math.min(8, remaining)
    const mask = (0xff << (8 - take)) & 0xff
    if (((bytes[index] ?? 0) & mask) !== ((network.bytes[index] ?? 0) & mask)) return false
    remaining -= 8
  }
  return true
}

function trusted(address: string, proxies: TrustedProxy[]) {
  const bytes = bytesOf(address)
  if (!bytes) return false
  return proxies.some((proxy) => inNetwork(bytes, proxy))
}

const LOOPBACK = [parseTrustedProxy('127.0.0.0/8'), parseTrustedProxy('::1')]

// Tailscale: a tailnet hands out addresses from 100.64.0.0/10 and fd7a:115c:a1e0::/48.
const TAILNET = [parseTrustedProxy('100.64.0.0/10'), parseTrustedProxy('fd7a:115c:a1e0::/48')]

export const isTrustedProxy = (address: string, proxies: TrustedProxy[]) => trusted(address, proxies)

export const isLoopback = (address: string) => trusted(address, LOOPBACK)

export const isTailnet = (address: string) => trusted(address, TAILNET)

export function clientAddress(
  peer: string | undefined,
  forwardedFor: string | null,
  proxies: TrustedProxy[],
) {
  if (!peer || proxies.length === 0 || !trusted(peer, proxies)) return peer
  const hops = (forwardedFor ?? '')
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean)
  for (const hop of hops.toReversed()) {
    if (!isIP(hop)) return peer
    if (!trusted(hop, proxies)) return hop
  }
  return peer
}
