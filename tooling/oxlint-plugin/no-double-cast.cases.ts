import type { LintCase } from './lint-cases.ts'

export const cases: LintCase[] = [
  { rule: 'no-double-cast', code: 'const v = raw as string', hits: 0 },
  { rule: 'no-double-cast', code: 'const v = [1, 2] as const', hits: 0 },
  {
    rule: 'no-double-cast',
    code: 'const v = raw as unknown as number',
    says: 'Avoid double casts',
    hits: 1,
  },
  { rule: 'no-double-cast', code: 'const v = (raw as unknown) as number', hits: 1 },
  { rule: 'no-double-cast', code: 'const v = raw as string as number', hits: 1 },
  { rule: 'no-double-cast', code: 'fn(value as never)', hits: 1 },
]
