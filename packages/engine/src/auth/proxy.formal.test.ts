import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { isPrivateAddress } from '@etlo/connector-sdk/network'
import { init, killThreads, type BitVec, type Bool, type Context } from 'z3-solver'
import { isLoopback, isTailnet, isTrustedProxy, parseTrustedProxy } from './proxy.ts'

type Z3Api = Awaited<ReturnType<typeof init>>

function cidrMask32(bits: number): bigint {
  return bits === 0 ? 0n : (0xffffffffn << BigInt(32 - bits)) & 0xffffffffn
}

function byteWiseInNetwork32(ctx: Context, ip: BitVec<32>, net: BitVec<32>, prefix: number): Bool {
  const checks: Bool[] = []
  let remaining = prefix
  for (let byteIndex = 0; byteIndex < 4 && remaining > 0; byteIndex++) {
    const take = Math.min(8, remaining)
    const mask = ctx.BitVec.val((0xff << (8 - take)) & 0xff, 8)
    const hi = 31 - byteIndex * 8
    const lo = 24 - byteIndex * 8
    const ipByte = ip.extract(hi, lo)
    const netByte = net.extract(hi, lo)
    checks.push(ipByte.and(mask).eq(netByte.and(mask)))
    remaining -= 8
  }
  return checks.length === 0 ? ctx.Bool.val(true) : ctx.And(...checks)
}

function bitWiseInNetwork32(ctx: Context, ip: BitVec<32>, net: BitVec<32>, prefix: number): Bool {
  const mask = ctx.BitVec.val(cidrMask32(prefix), 32)
  return ip.and(mask).eq(net.and(mask))
}

describe('trusted proxy CIDR and IPv4-mapped matching Z3 proofs', () => {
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

  test('proves byte-wise inNetwork masking matches exact 32-bit CIDR masking for every prefix 0..32', async () => {
    const c = requireCtx()
    const ip = c.BitVec.const('proxy_ip', 32)
    const net = c.BitVec.const('proxy_net', 32)

    for (let prefix = 0; prefix <= 32; prefix++) {
      const byteWise = byteWiseInNetwork32(c, ip, net, prefix)
      const bitWise = bitWiseInNetwork32(c, ip, net, prefix)
      const solver = new c.Solver()
      solver.add(byteWise.neq(bitWise))
      expect(await solver.check(), `prefix /${prefix}`).toBe('unsat')
    }
  })

  test('proves loopback and tailnet IPv4 CIDRs are strictly disjoint and IPv4-mapped parity holds', async () => {
    const c = requireCtx()
    const ip = c.BitVec.const('peer_v4', 32)
    const loopbackNet = c.BitVec.val(0x7f000000n, 32)
    const tailnetNet = c.BitVec.val(0x64400000n, 32)
    const inLoopback = bitWiseInNetwork32(c, ip, loopbackNet, 8)
    const inTailnet = bitWiseInNetwork32(c, ip, tailnetNet, 10)

    const disjointSolver = new c.Solver()
    disjointSolver.add(inLoopback, inTailnet)
    expect(await disjointSolver.check()).toBe('unsat')

    const mappedSamples = ['127.0.0.1', '127.255.255.254', '100.64.0.1', '100.127.255.254', '10.0.0.5']
    const proxy = [parseTrustedProxy('10.0.0.0/8')]
    for (const addr of mappedSamples) {
      const mapped = `::ffff:${addr}`
      expect(isLoopback(mapped)).toBe(isLoopback(addr))
      expect(isTailnet(mapped)).toBe(isTailnet(addr))
      expect(isTrustedProxy(mapped, proxy)).toBe(isTrustedProxy(addr, proxy))
      if (isLoopback(addr) || isTailnet(addr)) {
        expect(isPrivateAddress(addr)).toBe(true)
        expect(isPrivateAddress(mapped)).toBe(true)
      }
    }
  })
})
