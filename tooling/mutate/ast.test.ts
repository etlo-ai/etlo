import { describe, expect, test } from 'bun:test'
import { applyMutant, generateMutants, type Mutant } from './ast.ts'

function kindsOf(mutants: readonly Mutant[]): string[] {
  return [...new Set(mutants.map((mutant) => mutant.kind))].sort()
}

describe('AST mutant generation', () => {
  test('generates boundary, equality, logical, arithmetic, and bitwise mutants while skipping string concatenation', () => {
    const source = [
      'export function check(a: number, b: number, label: string): number {',
      '  if (a < b && a >= 0) return a + b',
      '  if (a === b || a !== 1) return a - b',
      '  const msg = label + "!"',
      '  const mask = a & b',
      '  return msg.length + mask',
      '}',
    ].join('\n')

    const mutants = generateMutants({
      file: 'sample.ts',
      sourceText: source,
      lineRanges: null,
      includeSqlDurability: false,
    })

    expect(mutants.some((m) => m.kind === 'boundary' && m.original === '<' && m.replacement === '<=')).toBe(
      true,
    )
    expect(mutants.some((m) => m.kind === 'boundary' && m.original === '>=' && m.replacement === '>')).toBe(
      true,
    )
    expect(
      mutants.some((m) => m.kind === 'equality' && m.original === '===' && m.replacement === '!=='),
    ).toBe(true)
    expect(
      mutants.some((m) => m.kind === 'equality' && m.original === '!==' && m.replacement === '==='),
    ).toBe(true)
    expect(mutants.some((m) => m.kind === 'logical' && m.original === '&&' && m.replacement === '||')).toBe(
      true,
    )
    expect(mutants.some((m) => m.kind === 'logical' && m.original === '||' && m.replacement === '&&')).toBe(
      true,
    )
    expect(mutants.some((m) => m.kind === 'arithmetic' && m.original === '+' && m.replacement === '-')).toBe(
      true,
    )
    expect(mutants.some((m) => m.kind === 'arithmetic' && m.original === '-' && m.replacement === '+')).toBe(
      true,
    )
    expect(mutants.some((m) => m.kind === 'bitwise' && m.original === '&' && m.replacement === '|')).toBe(
      true,
    )

    const stringConcatMutants = mutants.filter((m) => m.line === 4 && m.kind === 'arithmetic')
    expect(stringConcatMutants).toEqual([])
  })

  test('generates guard, redact, return-bool, array quantifier, negation, and ternary mutants', () => {
    const source = [
      'export function guard(items: number[], secret: string, ok: boolean, cache: Set<string>): boolean {',
      '  assertPermission("admin")',
      '  cache.delete("k")',
      '  const clean = redact(secret, ["tok"])',
      '  const hasAny = items.some((x) => x > 0)',
      '  const flipped = !ok',
      '  const chosen = ok ? clean.length : 0',
      '  if (hasAny && flipped && chosen > 0) return true',
      '  return false',
      '}',
    ].join('\n')

    const mutants = generateMutants({
      file: 'guard.ts',
      sourceText: source,
      lineRanges: null,
      includeSqlDurability: false,
    })

    expect(
      mutants.some(
        (m) =>
          m.kind === 'security-bypass-call' &&
          m.original === 'assertPermission("admin")' &&
          m.replacement === 'void 0;',
      ),
    ).toBe(true)
    expect(
      mutants.some(
        (m) =>
          m.kind === 'security-bypass-call' &&
          m.original === 'cache.delete("k")' &&
          m.replacement === 'void 0;',
      ),
    ).toBe(true)
    expect(
      mutants.some(
        (m) =>
          m.kind === 'security-no-redact' &&
          m.original === 'redact(secret, ["tok"])' &&
          m.replacement === 'secret',
      ),
    ).toBe(true)
    expect(
      mutants.some(
        (m) => m.kind === 'array-quantifier' && m.original === 'some' && m.replacement === 'every',
      ),
    ).toBe(true)
    expect(
      mutants.some((m) => m.kind === 'negate-remove' && m.original === '!ok' && m.replacement === 'ok'),
    ).toBe(true)
    expect(
      mutants.some((m) => m.kind === 'ternary-true' && m.original === 'ok' && m.replacement === 'true'),
    ).toBe(true)
    expect(
      mutants.some((m) => m.kind === 'ternary-false' && m.original === 'ok' && m.replacement === 'false'),
    ).toBe(true)
    expect(mutants.some((m) => m.kind === 'if-false' && m.replacement === 'false')).toBe(true)
    expect(mutants.some((m) => m.kind === 'if-true' && m.replacement === 'true')).toBe(true)
    expect(
      mutants.some((m) => m.kind === 'return-bool' && m.original === 'true' && m.replacement === 'false'),
    ).toBe(true)
    expect(
      mutants.some((m) => m.kind === 'return-bool' && m.original === 'false' && m.replacement === 'true'),
    ).toBe(true)
  })

  test('skips loop-termination guards, continue-only if-true, string formatting ternaries, and throw expressions', () => {
    const source = [
      'export function loop(next: { done: boolean }, items: number[]): string {',
      '  if (next.done) return "done"',
      '  for (const item of items) {',
      '    if (item === 0) continue',
      '  }',
      '  if (items.length < 0) throw new Error(items.length === 0 ? "a" : "b")',
      '  return items.length > 0 ? "yes" : "no"',
      '}',
    ].join('\n')

    const mutants = generateMutants({
      file: 'loop.ts',
      sourceText: source,
      lineRanges: null,
      includeSqlDurability: false,
    })

    expect(mutants.filter((m) => m.line === 2)).toEqual([])
    expect(mutants.filter((m) => m.line === 4 && m.kind === 'if-true')).toEqual([])
    expect(mutants.filter((m) => m.line === 4 && m.kind === 'if-false').length).toBe(1)
    expect(
      mutants.filter((m) => m.line === 6 && (m.kind === 'ternary-true' || m.kind === 'ternary-false')),
    ).toEqual([])
    expect(
      mutants.filter((m) => m.line === 7 && (m.kind === 'ternary-true' || m.kind === 'ternary-false')),
    ).toEqual([])
  })

  test('filters mutants to changed line ranges including multi-line conditions and applies mutations accurately', () => {
    const source = [
      'export function multi(a: boolean, b: boolean): boolean {',
      '  if (',
      '    a &&',
      '    b',
      '  ) {',
      '    return true',
      '  }',
      '  return false',
      '}',
    ].join('\n')

    const onlyLine4 = generateMutants({
      file: 'multi.ts',
      sourceText: source,
      lineRanges: [{ startLine: 4, endLine: 4 }],
      includeSqlDurability: false,
    })

    expect(onlyLine4.some((m) => m.kind === 'if-false')).toBe(true)
    expect(onlyLine4.some((m) => m.kind === 'return-bool')).toBe(false)

    const onlyLine8 = generateMutants({
      file: 'multi.ts',
      sourceText: source,
      lineRanges: [{ startLine: 8, endLine: 8 }],
      includeSqlDurability: false,
    })

    expect(onlyLine8).toHaveLength(1)
    const mutant = onlyLine8[0]
    expect(mutant?.kind).toBe('return-bool')
    if (mutant) {
      expect(applyMutant(source, mutant)).toContain('  return true\n}')
    }
  })

  test('supports TSX parsing and optional SQL durability mutations', () => {
    const tsx = 'export function Badge({ ok }: { ok: boolean }) { return <span>{ok ? 1 : 0}</span> }\n'
    const tsxMutants = generateMutants({
      file: 'badge.tsx',
      sourceText: tsx,
      lineRanges: null,
      includeSqlDurability: false,
    })
    expect(kindsOf(tsxMutants)).toEqual(['ternary-false', 'ternary-true'])

    const sql =
      'export const q = (seq: string, liveSeq: string) => `where ${liveSeq} is null or ${seq} >= ${liveSeq}`\n'
    const withoutSql = generateMutants({
      file: 'merge.ts',
      sourceText: sql,
      lineRanges: null,
      includeSqlDurability: false,
    })
    const withSql = generateMutants({
      file: 'merge.ts',
      sourceText: sql,
      lineRanges: null,
      includeSqlDurability: true,
    })

    expect(withoutSql).toEqual([])
    expect(withSql.some((m) => m.kind === 'sql-boundary' && m.replacement === '${seq} > ${liveSeq}')).toBe(
      true,
    )
    expect(withSql.some((m) => m.kind === 'sql-durability')).toBe(true)
  })
})
