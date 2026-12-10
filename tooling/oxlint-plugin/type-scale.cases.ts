import type { LintCase } from './lint-cases.ts'

export const cases: LintCase[] = [
  { rule: 'type-scale', code: "const a = 'text-[11px] font-medium'", says: 'text-2xs', hits: 1 },
  { rule: 'type-scale', code: "const a = 'text-[0.6875rem]'", hits: 1 },
  { rule: 'type-scale', code: "const a = 'hover:text-[.75rem]'", hits: 1 },
  { rule: 'type-scale', code: 'const a = `gap-2 text-[10px] ${b}`', hits: 1 },
  { rule: 'type-scale', code: "const a = 'text-2xs text-muted-foreground'", hits: 0 },
  { rule: 'type-scale', code: "const a = 'text-[0.9em]'", hits: 0 },
  { rule: 'type-scale', code: "const a = '[--text-xs:0.8125rem]'", hits: 0 },
  { rule: 'type-scale', code: "const a = 'text-[var(--size)]'", hits: 0 },
  { rule: 'type-scale', code: "const a = 'text-ui leading-[17px]'", says: 'line-height', hits: 1 },
  { rule: 'type-scale', code: "const a = 'leading-[1.35]'", hits: 0 },
  { rule: 'type-scale', code: "const a = 'rounded-[4px]'", says: 'radius token', hits: 1 },
  { rule: 'type-scale', code: "const a = 'rounded-[1px]'", hits: 0 },
]
