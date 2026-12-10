import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import jsonata from 'jsonata'
import { EXPRESSION_LIMITS, RECORDS_LIMITS, Template } from './expressions.ts'

const CANARY_A = 'CANARY_SECRET_ALPHA_1111'
const CANARY_B = 'CANARY_SECRET_OMEGA_2222'
const TIGHT_LIMITS = {
  ...EXPRESSION_LIMITS,
  timeMs: 300,
  steps: 4000,
  depth: 120,
  items: 2000,
  text: 50_000,
}

function makeInput(secretVal: string) {
  return {
    config: {
      a: 'hello',
      b: 42,
      nested: { x: 'val', y: [1, 2] },
      arr: [{ id: 1 }, { id: 2 }],
    },
    secrets: { token: secretVal },
    partition: { region: 'us' },
  }
}

describe('JSONata expression sandbox & canary secret oracle PBT', () => {
  test('differential canary secret oracle: expressions without secret references cannot depend on secrets', async () => {
    const arbSegment = fc.constantFrom(
      'config',
      'a',
      'b',
      'nested',
      'x',
      'y',
      'arr',
      'id',
      'partition',
      'region',
      'secrets',
      'token',
      'missing',
    )
    const arbSafeExpr = fc.oneof(
      fc.array(arbSegment, { minLength: 1, maxLength: 4 }).map((parts) => parts.join('.')),
      fc.constantFrom(
        'config.a & "-" & partition.region',
        'config.b + 10',
        'config.arr[id > 1].id',
        '$uppercase(config.a)',
        '$count(config.arr)',
        'config.nested.{ "k": x }',
        'secrets.token',
        '$$',
        '$',
        '*',
        '**',
      ),
    )

    await fc.assert(
      fc.asyncProperty(arbSafeExpr, async (expr) => {
        const tpl = Template.parse(`{{ ${expr} }}`, TIGHT_LIMITS)
        if ('error' in tpl) return
        const claimsSecret = tpl.references().some((ref) => ref.scope === 'secrets') || tpl.readsWholeInput()
        if (claimsSecret) return

        let resA: unknown
        let resB: unknown
        let errA: string | null = null
        let errB: string | null = null
        try {
          resA = await tpl.compute(makeInput(CANARY_A), 'test.site')
        } catch (err) {
          errA = err instanceof Error ? err.message : String(err)
        }
        try {
          resB = await tpl.compute(makeInput(CANARY_B), 'test.site')
        } catch (err) {
          errB = err instanceof Error ? err.message : String(err)
        }
        expect(JSON.stringify(resA)).toBe(JSON.stringify(resB))
        expect(errA).toBe(errB)
      }),
      { numRuns: 200 },
    )
  })

  test('plainPath fast-path matches raw JSONata on safe dotted paths', async () => {
    const data = {
      config: {
        a: 'hello',
        b: 0,
        nullVal: null,
        emptyArr: [],
        singletonArr: [1],
        arr: [{ id: 1 }, { id: 2 }],
        nested: { x: 'val' },
      },
      secrets: { token: 'sec' },
      partition: { region: 'us' },
    }
    const arbSeg = fc.constantFrom(
      'config',
      'secrets',
      'partition',
      'a',
      'b',
      'arr',
      'id',
      'nested',
      'x',
      'nullVal',
      'emptyArr',
      'singletonArr',
      'missing',
    )
    const arbPath = fc.oneof(
      fc.array(arbSeg, { minLength: 1, maxLength: 4 }).map((parts) => parts.join('.')),
      fc
        .array(arbSeg, { minLength: 1, maxLength: 3 })
        .map((parts) => parts.map((part) => `\`${part}\``).join('.')),
    )

    await fc.assert(
      fc.asyncProperty(arbPath, async (expr) => {
        const tpl = Template.parse(`{{ ${expr} }}`, TIGHT_LIMITS)
        if ('error' in tpl) return
        const tplVal = await tpl.compute(data, 'test.site')
        const rawVal = await jsonata(expr).evaluate(data)
        expect(JSON.stringify(tplVal)).toBe(JSON.stringify(rawVal))
      }),
      { numRuns: 150 },
    )
  })

  test('prototype property probes never pollute Object.prototype or return JS functions', async () => {
    const arbProtoExpr = fc.constantFrom(
      'config.__proto__',
      'config.constructor',
      'config.constructor.prototype',
      'config.toString',
      'config.valueOf',
      'config.hasOwnProperty',
      '{"__proto__": {"etloPolluted": true}}',
      '{"constructor": {"prototype": {"etloPolluted": true}}}',
      'config ~> |$|{"__proto__": {"etloPolluted": true}}|',
    )
    await fc.assert(
      fc.asyncProperty(arbProtoExpr, async (expr) => {
        const tpl = Template.parse(`{{ ${expr} }}`, TIGHT_LIMITS)
        if ('error' in tpl) return
        try {
          const val = await tpl.compute(makeInput(CANARY_A), 'test.site')
          expect(typeof val).not.toBe('function')
        } catch (err) {
          expect(err).toBeInstanceOf(Error)
        }
        expect(({} as Record<string, unknown>).etloPolluted).toBeUndefined()
      }),
      { numRuns: 50 },
    )
  })

  test('range, nesting, and recursion expressions respect sandbox limits without stack overflow', async () => {
    const arbRangeOrRecursion = fc.oneof(
      fc
        .tuple(
          fc.constantFrom(-100_000, -5, 0, 1, 500, 5000, 10_000_000),
          fc.constantFrom(-100_000, 0, 1, 500, 5000, 10_000_000),
        )
        .map(([a, b]) => `[${a}..${b}]`),
      fc
        .tuple(fc.integer({ min: 1, max: 120 }), fc.integer({ min: 1, max: 120 }))
        .map(([a, b]) => `[1..${a}].[1..${b}]`),
      fc.integer({ min: 1, max: 150 }).map((n) => `(${'('.repeat(n)}1${')'.repeat(n)})`),
      fc.constantFrom(
        '($f := function($x){ $x($x) }; $f($f))',
        '($f := function($n){ 1 + $f($n + 1) }; $f(0))',
        '($f := function($n){ $n > 0 ? $f($n - 1) : 0 }; $f(1000000))',
        '($a := function($n){ $b($n + 1) }; $b := function($n){ $a($n + 1) }; $a(0))',
        '($fib := function($n){ $n <= 1 ? $n : $fib($n - 1) + $fib($n - 2) }; $fib(30))',
        '$reduce([1..30], function($a, $n){ $a & $a }, "xxxx")',
        '$reduce([1..30], function($a, $n){ $append($a, $a) }, [1, 2])',
        '$eval("[1..1000000]")',
      ),
    )

    await fc.assert(
      fc.asyncProperty(arbRangeOrRecursion, async (expr) => {
        const tpl = Template.parse(`{{ ${expr} }}`, TIGHT_LIMITS)
        if ('error' in tpl) return
        try {
          const res = await tpl.compute(makeInput(CANARY_A), 'test.site')
          if (typeof res === 'string') expect(res.length).toBeLessThanOrEqual(TIGHT_LIMITS.text)
          if (Array.isArray(res)) expect(res.length).toBeLessThanOrEqual(TIGHT_LIMITS.items)
        } catch (err) {
          expect(err).toBeInstanceOf(Error)
          const msg = err instanceof Error ? err.message : String(err)
          expect(msg).not.toContain('Maximum call stack')
        }
      }),
      { numRuns: 80 },
    )
  })

  test('direct secret errors never leak raw secret values', async () => {
    const arbSecretErr = fc.constantFrom(
      '$number(secrets.token)',
      '$parseTime(secrets.token)',
      '$parseTime(secrets.token, "%Y")',
      '$formatTime(secrets.token)',
      '$duration(secrets.token)',
      '$assert(false, secrets.token)',
      '$error(secrets.token)',
      'secrets.token < 1',
      '$toMillis(secrets.token)',
      '$decodeUrl("%" & secrets.token)',
    )
    await fc.assert(
      fc.asyncProperty(arbSecretErr, async (expr) => {
        const tpl = Template.parse(`{{ ${expr} }}`, TIGHT_LIMITS)
        if ('error' in tpl) return
        try {
          await tpl.compute(makeInput(CANARY_A), 'test.site')
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          expect(msg).not.toContain(CANARY_A)
        }
      }),
      { numRuns: 30 },
    )
  })

  test.failing(
    'parent operator % and @$c variable binding cannot read secrets undetected by static analysis',
    async () => {
      for (const expr of ['{{ config.%.secrets.token }}', '{{ config@$c.secrets.token }}']) {
        const tpl = Template.parse(expr, TIGHT_LIMITS)
        if ('error' in tpl) continue
        const claimsSecret = tpl.references().some((ref) => ref.scope === 'secrets') || tpl.readsWholeInput()
        const resA = await tpl.compute(makeInput(CANARY_A), 'test.site')
        const resB = await tpl.compute(makeInput(CANARY_B), 'test.site')
        if (JSON.stringify(resA) !== JSON.stringify(resB)) {
          expect(claimsSecret).toBe(true)
        }
      }
    },
  )

  test.failing('records() prevents __proto__ prototype hijack in plainJson output', async () => {
    const tpl = Template.parse('{{ {"__proto__": {"isAdmin": true}, "id": 1} }}', RECORDS_LIMITS)
    if ('error' in tpl) throw new Error(tpl.error)
    const recs = await tpl.records(
      { config: {}, partition: {}, response: {}, headers: {} },
      'streams.x.records',
      {},
    )
    const rec = recs[0] as Record<string, unknown>
    expect(Object.getPrototypeOf(rec)).toBe(Object.prototype)
    expect(rec.isAdmin).toBeUndefined()
  })

  test.failing('Template.parse handles }} inside comments and regex literals', () => {
    const commentParsed = Template.parse('{{ /* }} */ 1 }}')
    expect('error' in commentParsed).toBe(false)
    const regexParsed = Template.parse('{{ $match("}}", /}}/).match }}')
    expect('error' in regexParsed).toBe(false)
  })
})
