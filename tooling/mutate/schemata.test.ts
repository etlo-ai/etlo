import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateMutants } from './ast.ts'
import { compileSchemata } from './schemata.ts'

describe('Mutant Schemata compiler', () => {
  test('compiles nested condition, binary, negation, quantifier, and return mutants with lazy conditional tests', () => {
    const source = [
      'export function allow(a: number, b: number, items: number[], flag: boolean): boolean {',
      '  if (a < b && !flag) return true',
      '  return items.some((x) => x === a) ? true : false',
      '}',
    ].join('\n')
    const mutants = generateMutants({
      file: 'sample.ts',
      sourceText: source,
      lineRanges: null,
      includeSqlDurability: false,
    })
    const compiled = compileSchemata('sample.ts', source, mutants)
    expect(compiled.fallbackNums.size).toBe(0)
    expect(compiled.mutantByNum.size).toBe(mutants.length)
    expect(compiled.code).toContain('__EC(')
    expect(compiled.code).toContain('__EB(')
    expect(compiled.code).toContain('__EL(')
    expect(compiled.code).toContain('__EN(')
    expect(() => new Bun.Transpiler({ loader: 'ts' }).transformSync(compiled.code)).not.toThrow()
  })

  test('compiles nested logical chains with exact JS operator precedence matching applyMutant', async () => {
    const source = 'export const check = (a: boolean, b: boolean, c: boolean) => a || b || c\n'
    const mutants = generateMutants({
      file: 'prec.ts',
      sourceText: source,
      lineRanges: null,
      includeSqlDurability: false,
    })
    const compiled = compileSchemata('prec.ts', source, mutants)
    expect(compiled.fallbackNums.size).toBe(0)
    const dir = mkdtempSync(join(tmpdir(), 'etlo-schemata-test-'))
    const filePath = join(dir, 'prec.ts')
    writeFileSync(filePath, compiled.code, 'utf8')
    const globals = globalThis as Record<string, unknown>
    try {
      const mod = (await import(filePath)) as {
        check: (a: boolean, b: boolean, c: boolean) => boolean
      }
      const m1 =
        [...compiled.mutantByNum.entries()].find(
          ([, m]) => m.replacement === '&&' && m.start === source.indexOf('||'),
        )?.[0] ?? 0
      const m2 =
        [...compiled.mutantByNum.entries()].find(
          ([, m]) => m.replacement === '&&' && m.start === source.lastIndexOf('||'),
        )?.[0] ?? 0
      expect(m1).toBeGreaterThan(0)
      expect(m2).toBeGreaterThan(0)
      for (const a of [false, true]) {
        for (const b of [false, true]) {
          for (const c of [false, true]) {
            globals.__ETLO_M__ = 0
            expect(mod.check(a, b, c)).toBe(a || b || c)
            globals.__ETLO_M__ = m1
            expect(mod.check(a, b, c)).toBe((a && b) || c)
            globals.__ETLO_M__ = m2
            expect(mod.check(a, b, c)).toBe(a || (b && c))
          }
        }
      }
    } finally {
      globals.__ETLO_M__ = 0
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
