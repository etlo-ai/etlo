import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { init, killThreads, type Bool, type Context } from 'z3-solver'
import { compileFilterPredicate } from './filter-predicates.ts'

type Z3Api = Awaited<ReturnType<typeof init>>

function xor(ctx: Context, a: Bool, b: Bool): Bool {
  return ctx.Or(ctx.And(a, ctx.Not(b)), ctx.And(ctx.Not(a), b))
}

describe('SQL 3-valued logic filter predicate complementarity Z3 proofs', () => {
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

  test('proves include(S) XOR exclude(S) across all rows including NULL for empty, singleton, and multi-element sets', async () => {
    const c = requireCtx()
    const isNull = c.Bool.const('isNull')
    const col = c.Int.const('col')
    const p1 = c.Int.const('p1')
    const p2 = c.Int.const('p2')
    const hasNullInSet = c.Bool.const('hasNullInSet')

    const emptyInclude = c.If(hasNullInSet, isNull, c.Bool.val(false))
    const emptyExclude = c.If(hasNullInSet, c.Not(isNull), c.Bool.val(true))
    const emptySolver = new c.Solver()
    emptySolver.add(c.Not(xor(c, emptyInclude, emptyExclude)))
    expect(await emptySolver.check()).toBe('unsat')

    const nonNullMatches = c.And(c.Not(isNull), c.Or(col.eq(p1), col.eq(p2)))
    const nonNullMismatches = c.And(c.Not(isNull), c.And(col.neq(p1), col.neq(p2)))
    const includeMatches = c.If(hasNullInSet, c.Or(nonNullMatches, isNull), nonNullMatches)
    const excludeMatches = c.If(hasNullInSet, nonNullMismatches, c.Or(isNull, nonNullMismatches))

    const multiSolver = new c.Solver()
    multiSolver.add(c.Not(xor(c, includeMatches, excludeMatches)))
    expect(await multiSolver.check()).toBe('unsat')

    const bind = (v: unknown) => JSON.stringify(v)
    expect(compileFilterPredicate('x', { kind: 'in', values: [1, 2, null] }, bind)).toBe(
      '(x IN (1, 2) OR x IS NULL)',
    )
    expect(compileFilterPredicate('x', { kind: 'exclude', values: [1, 2, null] }, bind)).toBe(
      '(x IS NOT NULL AND x NOT IN (1, 2))',
    )
    expect(compileFilterPredicate('x', { kind: 'in', values: [1, 2] }, bind)).toBe('x IN (1, 2)')
    expect(compileFilterPredicate('x', { kind: 'exclude', values: [1, 2] }, bind)).toBe(
      '(x IS NULL OR x NOT IN (1, 2))',
    )
    expect(compileFilterPredicate('x', { kind: 'in', values: [null] }, bind)).toBe('x IS NULL')
    expect(compileFilterPredicate('x', { kind: 'exclude', values: [null] }, bind)).toBe('x IS NOT NULL')
    expect(compileFilterPredicate('x', { kind: 'in', values: [] }, bind)).toBe('FALSE')
    expect(compileFilterPredicate('x', { kind: 'exclude', values: [] }, bind)).toBe('TRUE')
  })

  test('proves eq(v) XOR neq(v), is_empty XOR is_not_empty, and inverted between unsatisfiability under SQL 3VL', async () => {
    const c = requireCtx()
    const isNull = c.Bool.const('isNull_op')
    const col = c.Int.const('col_op')
    const value = c.Int.const('val_op')

    const eqMatches = c.And(c.Not(isNull), col.eq(value))
    const neqMatches = c.Or(isNull, c.And(c.Not(isNull), col.neq(value)))
    const eqSolver = new c.Solver()
    eqSolver.add(c.Not(xor(c, eqMatches, neqMatches)))
    expect(await eqSolver.check()).toBe('unsat')

    const unarySolver = new c.Solver()
    unarySolver.add(c.Not(xor(c, isNull, c.Not(isNull))))
    expect(await unarySolver.check()).toBe('unsat')

    const min = c.Int.const('min')
    const max = c.Int.const('max')
    const betweenMatches = c.And(c.Not(isNull), col.ge(min), col.le(max))
    const betweenSolver = new c.Solver()
    betweenSolver.add(min.gt(max), betweenMatches)
    expect(await betweenSolver.check()).toBe('unsat')

    const bind = (v: unknown) => JSON.stringify(v)
    expect(compileFilterPredicate('n', { kind: 'number', op: 'eq', value: 5 }, bind)).toBe('n = 5')
    expect(compileFilterPredicate('n', { kind: 'number', op: 'neq', value: 5 }, bind)).toBe(
      '(n IS NULL OR n <> 5)',
    )
    expect(compileFilterPredicate('n', { kind: 'is_empty' }, bind)).toBe('n IS NULL')
    expect(compileFilterPredicate('n', { kind: 'is_not_empty' }, bind)).toBe('n IS NOT NULL')
  })
})
