import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { init, killThreads, type Context } from 'z3-solver'

type Z3Api = Awaited<ReturnType<typeof init>>

const SECONDS_PER_DAY = 86_400
const MIN_IANA_OFFSET_SECONDS = -12 * 3_600
const MAX_IANA_OFFSET_SECONDS = 14 * 3_600

describe('incremental model partition padding Z3 proofs', () => {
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

  test('proves +-1 day UTC padding covers every local calendar day across all IANA offsets [-12h, +14h]', async () => {
    const c = requireCtx()
    const tUtc = c.Int.const('tUtc')
    const tzOffset = c.Int.const('tzOffset')
    const dUtc = c.Int.const('dUtc')
    const rUtc = c.Int.const('rUtc')
    const dLocal = c.Int.const('dLocal')
    const rLocal = c.Int.const('rLocal')
    const daySec = c.Int.val(SECONDS_PER_DAY)

    const solver = new c.Solver()
    solver.add(tUtc.eq(dUtc.mul(daySec).add(rUtc)), rUtc.ge(0), rUtc.lt(daySec))
    solver.add(tUtc.add(tzOffset).eq(dLocal.mul(daySec).add(rLocal)), rLocal.ge(0), rLocal.lt(daySec))
    solver.add(tzOffset.ge(MIN_IANA_OFFSET_SECONDS), tzOffset.le(MAX_IANA_OFFSET_SECONDS))
    solver.add(c.Not(c.Or(dLocal.eq(dUtc.sub(1)), dLocal.eq(dUtc), dLocal.eq(dUtc.add(1)))))

    expect(await solver.check()).toBe('unsat')
  })

  test('confirms +-1 day bound is tight by showing offsets exceeding 24h can escape +-1 day', async () => {
    const c = requireCtx()
    const tUtc = c.Int.const('tUtc_tight')
    const tzOffset = c.Int.const('tzOffset_tight')
    const dUtc = c.Int.const('dUtc_tight')
    const rUtc = c.Int.const('rUtc_tight')
    const dLocal = c.Int.const('dLocal_tight')
    const rLocal = c.Int.const('rLocal_tight')
    const daySec = c.Int.val(SECONDS_PER_DAY)

    const solver = new c.Solver()
    solver.add(tUtc.eq(dUtc.mul(daySec).add(rUtc)), rUtc.ge(0), rUtc.lt(daySec))
    solver.add(tUtc.add(tzOffset).eq(dLocal.mul(daySec).add(rLocal)), rLocal.ge(0), rLocal.lt(daySec))
    solver.add(tzOffset.ge(-(SECONDS_PER_DAY + 1)), tzOffset.le(SECONDS_PER_DAY + 1))
    solver.add(c.Not(c.Or(dLocal.eq(dUtc.sub(1)), dLocal.eq(dUtc), dLocal.eq(dUtc.add(1)))))

    expect(await solver.check()).toBe('sat')
  })
})
