import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { init, killThreads, type Arith, type Bool, type Context } from 'z3-solver'
import {
  MONDAY,
  SUNDAY,
  comparisonPeriod,
  fullComparisonPeriod,
  parseDay,
  parsePeriod,
  periodDays,
  type DatePreset,
  type Day,
} from './index.ts'

type Z3Api = Awaited<ReturnType<typeof init>>

interface Z3Date {
  y: Arith
  m: Arith
  d: Arith
}

const ALL_PRESETS: readonly DatePreset[] = [
  'last_7_days',
  'last_30_days',
  'last_90_days',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'this_quarter',
  'last_quarter',
  'year_to_date',
  'last_12_months',
  'last_year',
  'all_time',
]

function isLeapYear(ctx: Context, y: Arith): Bool {
  return ctx.Or(ctx.And(y.mod(4).eq(0), ctx.Not(y.mod(100).eq(0))), y.mod(400).eq(0))
}

function daysInMonth(ctx: Context, y: Arith, m: Arith): Arith {
  return ctx.If(
    m.eq(2),
    ctx.If(isLeapYear(ctx, y), ctx.Int.val(29), ctx.Int.val(28)),
    ctx.If(ctx.Or(m.eq(4), m.eq(6), m.eq(9), m.eq(11)), ctx.Int.val(30), ctx.Int.val(31)),
  )
}

function validDate(ctx: Context, date: Z3Date): Bool {
  return ctx.And(
    date.y.ge(2000),
    date.y.le(2099),
    date.m.ge(1),
    date.m.le(12),
    date.d.ge(1),
    date.d.le(daysInMonth(ctx, date.y, date.m)),
  )
}

function ymdOrdinal(date: Z3Date): Arith {
  return date.y.mul(10000).add(date.m.mul(100)).add(date.d)
}

function addOneDay(ctx: Context, date: Z3Date): Z3Date {
  const dim = daysInMonth(ctx, date.y, date.m)
  const atMonthEnd = date.d.eq(dim)
  const atYearEnd = ctx.And(atMonthEnd, date.m.eq(12))
  return {
    y: ctx.If(atYearEnd, date.y.add(1), date.y),
    m: ctx.If(atYearEnd, ctx.Int.val(1), ctx.If(atMonthEnd, date.m.add(1), date.m)),
    d: ctx.If(atMonthEnd, ctx.Int.val(1), date.d.add(1)),
  }
}

function subOneDay(ctx: Context, date: Z3Date): Z3Date {
  const atMonthStart = date.d.eq(1)
  const atYearStart = ctx.And(atMonthStart, date.m.eq(1))
  const prevY = ctx.If(atYearStart, date.y.sub(1), date.y)
  const prevM = ctx.If(atYearStart, ctx.Int.val(12), ctx.If(atMonthStart, date.m.sub(1), date.m))
  return {
    y: prevY,
    m: prevM,
    d: ctx.If(atMonthStart, daysInMonth(ctx, prevY, prevM), date.d.sub(1)),
  }
}

function shiftMonthsMinus1(ctx: Context, date: Z3Date): Z3Date {
  const ty = ctx.If(date.m.eq(1), date.y.sub(1), date.y)
  const tm = ctx.If(date.m.eq(1), ctx.Int.val(12), date.m.sub(1))
  const overflow = date.d.gt(daysInMonth(ctx, ty, tm))
  const nextY = ctx.If(tm.eq(12), ty.add(1), ty)
  const nextM = ctx.If(tm.eq(12), ctx.Int.val(1), tm.add(1))
  return {
    y: ctx.If(overflow, nextY, ty),
    m: ctx.If(overflow, nextM, tm),
    d: ctx.If(overflow, ctx.Int.val(1), date.d),
  }
}

function shiftMonthsMinus12(ctx: Context, date: Z3Date): Z3Date {
  const ty = date.y.sub(1)
  const overflow = date.d.gt(daysInMonth(ctx, ty, date.m))
  return {
    y: ty,
    m: ctx.If(overflow, date.m.add(1), date.m),
    d: ctx.If(overflow, ctx.Int.val(1), date.d),
  }
}

function formatDate(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

describe('calendar comparison period algebra Z3 proofs', () => {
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

  test('proves this_month previous comparison is non-inverted and strictly disjoint across 2000..2099', async () => {
    const c = requireCtx()
    const today: Z3Date = { y: c.Int.const('ty'), m: c.Int.const('tm'), d: c.Int.const('td') }
    const monthStart: Z3Date = { y: today.y, m: today.m, d: c.Int.val(1) }
    const end = addOneDay(c, today)
    const compFirst = shiftMonthsMinus1(c, monthStart)
    const compEnd = shiftMonthsMinus1(c, end)
    const compLast = subOneDay(c, compEnd)

    const solver = new c.Solver()
    solver.add(validDate(c, today))
    solver.add(
      c.Or(ymdOrdinal(compFirst).gt(ymdOrdinal(compLast)), ymdOrdinal(compLast).ge(ymdOrdinal(monthStart))),
    )
    expect(await solver.check()).toBe('unsat')
  })

  test('verifies all presets are non-inverted and disjoint across a full 4-year leap cycle', () => {
    const anomalies: string[] = []
    let curMs = Date.UTC(2023, 0, 1)
    const endMs = Date.UTC(2026, 11, 31)
    while (curMs <= endMs) {
      const today = new Date(curMs).toISOString().slice(0, 10) as Day
      for (const preset of ALL_PRESETS) {
        for (const kind of ['previous', 'year_ago'] as const) {
          for (const ws of [MONDAY, SUNDAY] as const) {
            const cur = periodDays({ kind: 'preset', preset }, today, ws)
            const comp = comparisonPeriod(kind, { kind: 'preset', preset }, today, ws)
            const fullComp = fullComparisonPeriod(kind, { kind: 'preset', preset }, today, ws)
            if (cur.kind === 'span' && comp.kind === 'span') {
              if (comp.first > comp.last) {
                anomalies.push(`inverted:${preset}:${kind}:${today}:${comp.first}..${comp.last}`)
              }
              if (comp.last >= cur.first) {
                anomalies.push(`overlap:${preset}:${kind}:${today}:${cur.first}..${cur.last}`)
              }
            }
            if (fullComp.kind === 'span' && fullComp.first > fullComp.last) {
              anomalies.push(`inverted-full:${preset}:${kind}:${today}:${fullComp.first}..${fullComp.last}`)
            }
          }
        }
      }
      curMs += 86_400_000
    }
    expect(anomalies).toEqual([])
  })

  test.failing(
    'year_ago comparison of any valid fixed span 2000..2099 is never inverted (leap-day bug)',
    async () => {
      const c = requireCtx()
      const first: Z3Date = { y: c.Int.const('y1'), m: c.Int.const('m1'), d: c.Int.const('d1') }
      const last: Z3Date = { y: c.Int.const('y2'), m: c.Int.const('m2'), d: c.Int.const('d2') }
      const end = addOneDay(c, last)
      const compFirst = shiftMonthsMinus12(c, first)
      const compEnd = shiftMonthsMinus12(c, end)
      const compLast = subOneDay(c, compEnd)

      const solver = new c.Solver()
      solver.add(validDate(c, first), validDate(c, last))
      solver.add(ymdOrdinal(first).le(ymdOrdinal(last)))
      solver.add(ymdOrdinal(compFirst).gt(ymdOrdinal(compLast)))

      const verdict = await solver.check()
      if (verdict === 'sat') {
        const model = solver.model()
        const firstStr = formatDate(
          Number(model.eval(first.y).toString()),
          Number(model.eval(first.m).toString()),
          Number(model.eval(first.d).toString()),
        )
        const lastStr = formatDate(
          Number(model.eval(last.y).toString()),
          Number(model.eval(last.m).toString()),
          Number(model.eval(last.d).toString()),
        )
        const parsed = parsePeriod(`${firstStr}..${lastStr}`)
        const today = parseDay('2026-01-01')
        expect(parsed.kind).not.toBe('problem')
        expect(today).not.toBeNull()
        if (parsed.kind !== 'problem' && today !== null) {
          const comp = comparisonPeriod('year_ago', parsed, today, MONDAY)
          expect(comp.kind).toBe('span')
          if (comp.kind === 'span') {
            expect(comp.first <= comp.last).toBe(true)
          }
        }
      }
      expect(verdict).toBe('unsat')
    },
  )
})
