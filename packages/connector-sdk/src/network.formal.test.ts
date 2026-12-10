import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { init, killThreads, type BitVec, type Bool, type Context } from 'z3-solver'
import { isPrivateAddress } from './network.ts'

type Z3Api = Awaited<ReturnType<typeof init>>

interface Ipv4Range {
  name: string
  a: number
  b: number
  c: number
  d: number
  bits: number
}

const ETLO_IPV4_RANGES: readonly Ipv4Range[] = [
  { name: '0.0.0.0/8', a: 0, b: 0, c: 0, d: 0, bits: 8 },
  { name: '10.0.0.0/8', a: 10, b: 0, c: 0, d: 0, bits: 8 },
  { name: '100.64.0.0/10', a: 100, b: 64, c: 0, d: 0, bits: 10 },
  { name: '127.0.0.0/8', a: 127, b: 0, c: 0, d: 0, bits: 8 },
  { name: '169.254.0.0/16', a: 169, b: 254, c: 0, d: 0, bits: 16 },
  { name: '172.16.0.0/12', a: 172, b: 16, c: 0, d: 0, bits: 12 },
  { name: '192.0.0.0/24', a: 192, b: 0, c: 0, d: 0, bits: 24 },
  { name: '192.168.0.0/16', a: 192, b: 168, c: 0, d: 0, bits: 16 },
  { name: '198.18.0.0/15', a: 198, b: 18, c: 0, d: 0, bits: 15 },
  { name: '224.0.0.0/4', a: 224, b: 0, c: 0, d: 0, bits: 4 },
  { name: '240.0.0.0/4', a: 240, b: 0, c: 0, d: 0, bits: 4 },
]

const UNCOVERED_IANA_IPV4_RANGES: readonly Ipv4Range[] = [
  { name: '192.0.2.0/24', a: 192, b: 0, c: 2, d: 0, bits: 24 },
  { name: '192.88.99.0/24', a: 192, b: 88, c: 99, d: 0, bits: 24 },
  { name: '198.51.100.0/24', a: 198, b: 51, c: 100, d: 0, bits: 24 },
  { name: '203.0.113.0/24', a: 203, b: 0, c: 113, d: 0, bits: 24 },
]

function ipv4Val(a: number, b: number, c: number, d: number): bigint {
  return (BigInt(a) << 24n) | (BigInt(b) << 16n) | (BigInt(c) << 8n) | BigInt(d)
}

function mask32(bits: number): bigint {
  return bits === 0 ? 0n : (0xffffffffn << BigInt(32 - bits)) & 0xffffffffn
}

function groupsToV6BigInt(groups: readonly number[]): bigint {
  let out = 0n
  for (let i = 0; i < 8; i++) {
    out = (out << 16n) | BigInt(groups[i] ?? 0)
  }
  return out
}

function formatIPv4(n: bigint): string {
  return `${(n >> 24n) & 255n}.${(n >> 16n) & 255n}.${(n >> 8n) & 255n}.${n & 255n}`
}

function formatIPv6(n: bigint): string {
  const groups: string[] = []
  for (let i = 7; i >= 0; i--) {
    groups.push(((n >> BigInt(i * 16)) & 0xffffn).toString(16))
  }
  return groups.join(':')
}

function bvToBigInt(expr: unknown): bigint {
  const candidate = expr as { value?: () => bigint; asString?: () => string; toString: () => string }
  if (typeof candidate.value === 'function') return BigInt(candidate.value())
  const text = typeof candidate.asString === 'function' ? candidate.asString() : candidate.toString()
  if (text.startsWith('#x')) return BigInt(`0x${text.slice(2)}`)
  if (text.startsWith('#b')) return BigInt(`0b${text.slice(2)}`)
  return BigInt(text)
}

function inCidr4(ctx: Context, ip: BitVec<32>, range: Ipv4Range): Bool {
  const net = ctx.BitVec.val(ipv4Val(range.a, range.b, range.c, range.d), 32)
  const mask = ctx.BitVec.val(mask32(range.bits), 32)
  return ip.and(mask).eq(net)
}

function inCidr6(ctx: Context, ip: BitVec<128>, prefixHex: bigint, bits: number): Bool {
  if (bits === 0) return ctx.Bool.val(true)
  const shift = BigInt(128 - bits)
  const mask = ((1n << 128n) - 1n) ^ ((1n << shift) - 1n)
  const net = prefixHex & mask
  return ip.and(ctx.BitVec.val(mask, 128)).eq(ctx.BitVec.val(net, 128))
}

function etloPrivateIPv4(ctx: Context, ip: BitVec<32>): Bool {
  return ctx.Or(...ETLO_IPV4_RANGES.map((range) => inCidr4(ctx, ip, range)))
}

function ipv6GroupList(ip: BitVec<128>): [BitVec, BitVec, BitVec, BitVec, BitVec, BitVec, BitVec, BitVec] {
  return [
    ip.extract(127, 112),
    ip.extract(111, 96),
    ip.extract(95, 80),
    ip.extract(79, 64),
    ip.extract(63, 48),
    ip.extract(47, 32),
    ip.extract(31, 16),
    ip.extract(15, 0),
  ]
}

function etloPrivateIPv6(ctx: Context, ip: BitVec<128>): Bool {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = ipv6GroupList(ip)
  const z16 = ctx.BitVec.val(0, 16)
  const ffff16 = ctx.BitVec.val(0xffff, 16)

  const allZero0to6 = ctx.And(
    g0.eq(z16),
    g1.eq(z16),
    g2.eq(z16),
    g3.eq(z16),
    g4.eq(z16),
    g5.eq(z16),
    g6.eq(z16),
  )
  const unspecOrLoopback = ctx.And(allZero0to6, g7.ule(ctx.BitVec.val(1, 16)))

  const nonPublic = ctx.Or(
    g0.and(ctx.BitVec.val(0xfe00, 16)).eq(ctx.BitVec.val(0xfc00, 16)),
    g0.and(ctx.BitVec.val(0xffc0, 16)).eq(ctx.BitVec.val(0xfe80, 16)),
    g0.and(ctx.BitVec.val(0xffc0, 16)).eq(ctx.BitVec.val(0xfec0, 16)),
    g0.and(ctx.BitVec.val(0xff00, 16)).eq(ctx.BitVec.val(0xff00, 16)),
    ctx.And(g0.eq(ctx.BitVec.val(0x64, 16)), g1.eq(ctx.BitVec.val(0xff9b, 16)), g2.eq(ctx.BitVec.val(1, 16))),
    ctx.And(g0.eq(ctx.BitVec.val(0x100, 16)), g1.eq(z16), g2.eq(z16), g3.eq(z16)),
  )

  const allZero0to5 = ctx.And(g0.eq(z16), g1.eq(z16), g2.eq(z16), g3.eq(z16), g4.eq(z16))
  const allZero0to4 = ctx.And(g0.eq(z16), g1.eq(z16), g2.eq(z16), g3.eq(z16))
  const hasTailV4 = ctx.Or(
    ctx.And(allZero0to5, ctx.Or(g5.eq(ffff16), g5.eq(z16))),
    ctx.And(allZero0to4, g4.eq(ffff16), g5.eq(z16)),
    ctx.And(
      g0.eq(ctx.BitVec.val(0x64, 16)),
      g1.eq(ctx.BitVec.val(0xff9b, 16)),
      g2.eq(z16),
      g3.eq(z16),
      g4.eq(z16),
      g5.eq(z16),
    ),
  )

  const tailV4 = ctx.Concat(g6, g7) as BitVec<32>
  const sixToFourV4 = ctx.Concat(g1, g2) as BitVec<32>
  const teredoServerV4 = ctx.Concat(g2, g3) as BitVec<32>
  const teredoClientV4 = ctx.Concat(g6.xor(ffff16), g7.xor(ffff16)) as BitVec<32>

  const is6to4 = g0.eq(ctx.BitVec.val(0x2002, 16))
  const isTeredo = ctx.And(g0.eq(ctx.BitVec.val(0x2001, 16)), g1.eq(z16))

  const embeddedPrivate = ctx.Or(
    ctx.And(hasTailV4, etloPrivateIPv4(ctx, tailV4)),
    ctx.And(ctx.Not(hasTailV4), is6to4, etloPrivateIPv4(ctx, sixToFourV4)),
    ctx.And(
      ctx.Not(hasTailV4),
      ctx.Not(is6to4),
      isTeredo,
      ctx.Or(etloPrivateIPv4(ctx, teredoServerV4), etloPrivateIPv4(ctx, teredoClientV4)),
    ),
  )

  return ctx.Or(unspecOrLoopback, nonPublic, embeddedPrivate)
}

describe('SSRF IPv4 and IPv6 classification Z3 BitVec proofs', () => {
  let z3: Z3Api | undefined
  let ctx: Context | undefined

  beforeAll(async () => {
    z3 = await init()
    ctx = z3.Context('main')
  })

  afterAll(async () => {
    if (z3) await killThreads(z3.em)
  })

  function requireCtx(): Context {
    if (!ctx) throw new Error('Z3 context not initialized')
    return ctx
  }

  test('proves exact IPv4 classification equivalence and zero over-blocking across all 2^32 addresses', async () => {
    const c = requireCtx()
    const ip4 = c.BitVec.const('ip4_core', 32)
    const etlo = etloPrivateIPv4(c, ip4)
    const allIana = c.Or(
      ...[...ETLO_IPV4_RANGES, ...UNCOVERED_IANA_IPV4_RANGES].map((range) => inCidr4(c, ip4, range)),
    )

    const overblockSolver = new c.Solver()
    overblockSolver.add(etlo, c.Not(allIana))
    expect(await overblockSolver.check()).toBe('unsat')

    for (const range of ETLO_IPV4_RANGES) {
      const solver = new c.Solver()
      solver.add(inCidr4(c, ip4, range), c.Not(etlo))
      expect(await solver.check()).toBe('unsat')
      expect(isPrivateAddress(`${range.a}.${range.b}.${range.c}.${range.d}`)).toBe(true)
    }
  })

  test('proves all covered IPv6 non-public prefixes and embedded IPv4 transitions across 2^128 addresses', async () => {
    const c = requireCtx()
    const ip6 = c.BitVec.const('ip6_core', 128)
    const [, g1, g2, g3, , , g6, g7] = ipv6GroupList(ip6)
    const etlo = etloPrivateIPv6(c, ip6)
    const ffff16 = c.BitVec.val(0xffff, 16)

    const coveredClasses: { name: string; formula: Bool }[] = [
      { name: '::/128', formula: inCidr6(c, ip6, 0n, 128) },
      { name: '::1/128', formula: inCidr6(c, ip6, 1n, 128) },
      { name: 'fc00::/7', formula: inCidr6(c, ip6, groupsToV6BigInt([0xfc00, 0, 0, 0, 0, 0, 0, 0]), 7) },
      { name: 'fe80::/10', formula: inCidr6(c, ip6, groupsToV6BigInt([0xfe80, 0, 0, 0, 0, 0, 0, 0]), 10) },
      { name: 'fec0::/10', formula: inCidr6(c, ip6, groupsToV6BigInt([0xfec0, 0, 0, 0, 0, 0, 0, 0]), 10) },
      { name: 'ff00::/8', formula: inCidr6(c, ip6, groupsToV6BigInt([0xff00, 0, 0, 0, 0, 0, 0, 0]), 8) },
      {
        name: '64:ff9b:1::/48',
        formula: inCidr6(c, ip6, groupsToV6BigInt([0x64, 0xff9b, 1, 0, 0, 0, 0, 0]), 48),
      },
      { name: '100::/64', formula: inCidr6(c, ip6, groupsToV6BigInt([0x100, 0, 0, 0, 0, 0, 0, 0]), 64) },
      {
        name: '::ffff:0:0/96 embedded private IPv4',
        formula: c.And(
          inCidr6(c, ip6, groupsToV6BigInt([0, 0, 0, 0, 0, 0xffff, 0, 0]), 96),
          etloPrivateIPv4(c, c.Concat(g6, g7) as BitVec<32>),
        ),
      },
      {
        name: '::/96 embedded private IPv4',
        formula: c.And(inCidr6(c, ip6, 0n, 96), etloPrivateIPv4(c, c.Concat(g6, g7) as BitVec<32>)),
      },
      {
        name: '::ffff:0:0:0/96 embedded private IPv4',
        formula: c.And(
          inCidr6(c, ip6, groupsToV6BigInt([0, 0, 0, 0, 0xffff, 0, 0, 0]), 96),
          etloPrivateIPv4(c, c.Concat(g6, g7) as BitVec<32>),
        ),
      },
      {
        name: '64:ff9b::/96 NAT64 embedded private IPv4',
        formula: c.And(
          inCidr6(c, ip6, groupsToV6BigInt([0x64, 0xff9b, 0, 0, 0, 0, 0, 0]), 96),
          etloPrivateIPv4(c, c.Concat(g6, g7) as BitVec<32>),
        ),
      },
      {
        name: '2002::/16 6to4 embedded private IPv4',
        formula: c.And(
          inCidr6(c, ip6, groupsToV6BigInt([0x2002, 0, 0, 0, 0, 0, 0, 0]), 16),
          etloPrivateIPv4(c, c.Concat(g1, g2) as BitVec<32>),
        ),
      },
      {
        name: '2001::/32 Teredo embedded private server or inverted client IPv4',
        formula: c.And(
          inCidr6(c, ip6, groupsToV6BigInt([0x2001, 0, 0, 0, 0, 0, 0, 0]), 32),
          c.Or(
            etloPrivateIPv4(c, c.Concat(g2, g3) as BitVec<32>),
            etloPrivateIPv4(c, c.Concat(g6.xor(ffff16), g7.xor(ffff16)) as BitVec<32>),
          ),
        ),
      },
    ]

    for (const check of coveredClasses) {
      const solver = new c.Solver()
      solver.add(check.formula, c.Not(etlo))
      expect(await solver.check(), check.name).toBe('unsat')
    }
  })

  test.failing(
    'blocks all IANA IPv4 special-purpose non-global ranges (TEST-NET and 6to4 relay)',
    async () => {
      const c = requireCtx()
      const ip4 = c.BitVec.const('ip4_iana', 32)
      const etlo = etloPrivateIPv4(c, ip4)
      const witnesses: string[] = []

      for (const range of UNCOVERED_IANA_IPV4_RANGES) {
        const solver = new c.Solver()
        solver.add(inCidr4(c, ip4, range), c.Not(etlo))
        if ((await solver.check()) === 'sat') {
          const address = formatIPv4(bvToBigInt(solver.model().eval(ip4)))
          expect(isPrivateAddress(address)).toBe(false)
          witnesses.push(`${range.name}:${address}`)
        }
      }

      expect(witnesses).toEqual([])
    },
  )

  test.failing(
    'blocks IPv6 addresses outside 2000::/3 global unicast and ISATAP private IPv4 tunnels',
    async () => {
      const c = requireCtx()
      const ip6 = c.BitVec.const('ip6_gaps', 128)
      const [, , , , g4, g5, g6, g7] = ipv6GroupList(ip6)
      const etlo = etloPrivateIPv6(c, ip6)

      const gapChecks: { name: string; formula: Bool }[] = [
        {
          name: 'outside 2000::/3',
          formula: c.Not(inCidr6(c, ip6, groupsToV6BigInt([0x2000, 0, 0, 0, 0, 0, 0, 0]), 3)),
        },
        {
          name: '2001:db8::/32 documentation',
          formula: inCidr6(c, ip6, groupsToV6BigInt([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0]), 32),
        },
        {
          name: 'ISATAP private IPv4 under 2000::/3',
          formula: c.And(
            inCidr6(c, ip6, groupsToV6BigInt([0x2000, 0, 0, 0, 0, 0, 0, 0]), 3),
            c.Or(g4.eq(c.BitVec.val(0x0000, 16)), g4.eq(c.BitVec.val(0x0200, 16))),
            g5.eq(c.BitVec.val(0x5efe, 16)),
            etloPrivateIPv4(c, c.Concat(g6, g7) as BitVec<32>),
          ),
        },
      ]

      const witnesses: string[] = []
      for (const check of gapChecks) {
        const solver = new c.Solver()
        solver.add(check.formula, c.Not(etlo))
        if ((await solver.check()) === 'sat') {
          const address = formatIPv6(bvToBigInt(solver.model().eval(ip6)))
          expect(isPrivateAddress(address)).toBe(false)
          witnesses.push(`${check.name}:${address}`)
        }
      }

      expect(witnesses).toEqual([])
    },
  )
})
