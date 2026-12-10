import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { errorMessage } from './connector.ts'
import { maskDeep, maskValues, valueMasker } from './masking.ts'
import { dialed, hostAllowed, hostNames, normalizeHost, type HostRule } from './declarative/host-rules.ts'

const ipv4Int = (a: number, b: number, c: number, d: number) => ((a << 24) | (b << 16) | (c << 8) | d) >>> 0

const cidrMask = (bits: number) => (bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0)

const PRIVATE_IPV4_RANGES: readonly [network: number, mask: number][] = [
  [ipv4Int(0, 0, 0, 0), cidrMask(8)],
  [ipv4Int(10, 0, 0, 0), cidrMask(8)],
  [ipv4Int(100, 64, 0, 0), cidrMask(10)],
  [ipv4Int(127, 0, 0, 0), cidrMask(8)],
  [ipv4Int(169, 254, 0, 0), cidrMask(16)],
  [ipv4Int(172, 16, 0, 0), cidrMask(12)],
  [ipv4Int(192, 0, 0, 0), cidrMask(24)],
  [ipv4Int(192, 168, 0, 0), cidrMask(16)],
  [ipv4Int(198, 18, 0, 0), cidrMask(15)],
  [ipv4Int(224, 0, 0, 0), cidrMask(4)],
  [ipv4Int(240, 0, 0, 0), cidrMask(4)],
]

// RFC: 1122 this network 0/8 and loopback 127/8, 1918 private 10/8, 172.16/12 and 192.168/16, 6598 CGNAT
// 100.64/10, 3927 link-local 169.254/16, 6890 protocol assignments 192.0.0/24, 2544 benchmarking 198.18/15,
// 5771 multicast 224/4 and 1112 reserved 240/4.
function privateIPv4(address: string) {
  const [a = 0, b = 0, c = 0, d = 0] = address.split('.').map(Number)
  const ip = ipv4Int(a, b, c, d)
  return PRIVATE_IPV4_RANGES.some(([network, mask]) => (ip & mask) >>> 0 === network)
}

type Ipv6Groups = readonly [number, number, number, number, number, number, number, number]

function ipv6Groups(address: string): Ipv6Groups {
  let text = address.replace(/%.*$/, '')
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (v4) {
    const [, a = 0, b = 0, c = 0, d = 0] = v4.map(Number)
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, tail] = text.split('::') as [string, string | undefined]
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const middle = tail === undefined ? [] : Array(8 - left.length - right.length).fill('0')
  const groups = [...left, ...middle, ...right].map((group) => parseInt(group, 16))
  const at = (index: number) => groups[index] ?? 0
  return [at(0), at(1), at(2), at(3), at(4), at(5), at(6), at(7)]
}

function ipv4Of(high: number, low: number) {
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
}

const allZero = (g: Ipv6Groups, from: number, to: number) => g.slice(from, to).every((x) => x === 0)

function hasTailIPv4(g: Ipv6Groups) {
  const [g0, g1, , , g4, g5] = g
  if (allZero(g, 0, 5) && (g5 === 0xffff || g5 === 0)) return true
  if (allZero(g, 0, 4) && g4 === 0xffff && g5 === 0) return true
  return g0 === 0x64 && g1 === 0xff9b && allZero(g, 2, 6)
}

// RFC: 4291 mapped ::ffff:a.b.c.d and compatible ::a.b.c.d, 2765 translated ::ffff:0:a.b.c.d, 6052 NAT64
// 64:ff9b::/96, 3056 6to4 2002::/16, and 4380 Teredo 2001::/32, the server after the prefix and the client
// stored inverted.
function embeddedIPv4(g: Ipv6Groups) {
  const [g0, g1, g2, g3, , , g6, g7] = g
  if (hasTailIPv4(g)) return [ipv4Of(g6, g7)]
  if (g0 === 0x2002) return [ipv4Of(g1, g2)]
  if (g0 === 0x2001 && g1 === 0) return [ipv4Of(g2, g3), ipv4Of(~g6 & 0xffff, ~g7 & 0xffff)]
  return []
}

const NON_PUBLIC_IPV6_PREFIXES: readonly [mask: number, prefix: number][] = [
  [0xfe00, 0xfc00], // RFC: 4193 unique local, fc00::/7
  [0xffc0, 0xfe80], // RFC: 4291 link-local, fe80::/10
  [0xffc0, 0xfec0], // RFC: 3879 deprecated site-local, fec0::/10
  [0xff00, 0xff00], // RFC: 4291 multicast, ff00::/8
]

function nonPublicIPv6(g: Ipv6Groups) {
  const [g0, g1, g2, g3] = g
  if (NON_PUBLIC_IPV6_PREFIXES.some(([mask, prefix]) => (g0 & mask) === prefix)) return true
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true // RFC: 8215 local-use NAT64, 64:ff9b:1::/48
  return g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0 // RFC: 6666 discard, 100::/64
}

function privateIPv6(address: string) {
  const g = ipv6Groups(address)
  const last = g[7]
  if (g.slice(0, 7).every((x) => x === 0) && last !== undefined && last <= 1) return true // RFC: 4291 unspecified :: and loopback ::1
  return nonPublicIPv6(g) || embeddedIPv4(g).some(privateIPv4)
}

export function isPrivateAddress(address: string) {
  const version = isIP(address)
  return version === 4 ? privateIPv4(address) : version === 6 ? privateIPv6(address) : true
}

const LOCAL_NAME = /(^|\.)(localhost|local|internal|home\.arpa)$/

async function addressesOf(host: string) {
  if (isIP(host)) return [host]
  try {
    const found = await lookup(host, { all: true })
    return found.map(({ address }) => address)
  } catch {
    throw new Error(`Couldn't resolve ${host}`)
  }
}

export async function publicAddresses(hostname: string) {
  const host = normalizeHost(hostname)
  const refuse = () => new Error(`${host} is a local or private address; only public hosts can be reached`)
  if (!host || LOCAL_NAME.test(host)) throw refuse()
  const addresses = await addressesOf(host)
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw refuse()
  return addresses
}

export function unlistedHost(hosts: HostRule[], hostname: string) {
  if (hostAllowed(hosts, hostname)) return null
  return notListed(hosts, normalizeHost(hostname))
}

function notListed(hosts: HostRule[], host: string) {
  const listed = hostNames(hosts).join(', ') || 'none'
  return `${host} isn't among the connector's hosts (${listed})`
}

export interface AddressRules {
  hosts: HostRule[]
  allowPrivateNetwork: boolean
  networkAccess: 'private' | 'public'
}

export interface BrowserRules extends AddressRules {
  scriptHosts: string[]
  posts: string[]
}

export interface SessionRules extends AddressRules {
  scriptHosts: string[]
  posts: Record<string, string[]>
}

export function rulesWhileReading(rules: SessionRules, stream: string | null): BrowserRules {
  const posts = stream === null ? [] : (rules.posts[stream] ?? [])
  return { ...rules, posts }
}

export interface BrowserRequest {
  url: URL
  method: string
  script: boolean
  signingIn?: boolean
  preflightOf?: string
}

function hostMethodRefusal(rules: BrowserRules, request: BrowserRequest): string | null {
  const { url, method } = request
  if (method === 'GET') return null
  if (method === 'POST' && (request.signingIn || rules.posts.includes(url.pathname))) return null
  return (
    `${method} ${url.origin}${url.pathname} was refused: a website sync sends GETs, and only the POSTs the ` +
    "user approved for the stream being read, in the source's settings; this isn't one of them"
  )
}

export function browserRefusal(rules: BrowserRules, request: BrowserRequest): string | null {
  const { url, method, script } = request
  const host = normalizeHost(url.hostname)
  if (method === 'OPTIONS' && request.preflightOf !== undefined) {
    const asked = request.preflightOf.toUpperCase()
    return browserRefusal(rules, { url, method: asked, script: false, signingIn: request.signingIn === true })
  }
  if (hostAllowed(rules.hosts, host)) return hostMethodRefusal(rules, request)
  if (script && method === 'GET' && rules.scriptHosts.includes(host)) return null
  const unlisted = notListed(rules.hosts, host)
  if (!rules.scriptHosts.includes(host)) return unlisted
  return `${unlisted}; it is a confirmed script host, which serves scripts only`
}

export async function reachableBrowserAddress(rules: BrowserRules, hostname: string) {
  const host = normalizeHost(hostname)
  if (hostAllowed(rules.hosts, host) || !rules.scriptHosts.includes(host)) {
    return reachableAddress(rules, host)
  }
  const addresses = rules.allowPrivateNetwork ? await addressesOf(host) : await publicAddresses(host)
  const [address] = addresses
  if (!address) throw new Error(`Couldn't resolve ${host}`)
  return address
}

export async function reachableAddress(rules: AddressRules, hostname: string) {
  const host = normalizeHost(hostname)
  const unlisted = unlistedHost(rules.hosts, host)
  if (unlisted) throw new Error(unlisted)
  const typed = rules.hosts.some(
    (allowed) => !dialed(allowed) && allowed.kind === 'typed' && allowed.host === host,
  )
  const mayBePrivate = rules.allowPrivateNetwork || (typed && rules.networkAccess === 'private')
  const addresses = mayBePrivate ? await addressesOf(host) : await publicAddresses(host)
  const [address] = addresses
  if (!address) throw new Error(`Couldn't resolve ${host}`)
  return address
}

export function maskedBySession<T>(result: T, kept: Iterable<string>): T {
  const mask = valueMasker(kept)
  return mask ? maskDeep(result, mask) : result
}

export function errorMaskedBySession(error: unknown, kept: Iterable<string>) {
  return new Error(maskValues(errorMessage(error), kept), { cause: error })
}
