import type { LintCase } from './lint-cases.ts'

const ofTokens = (tokens: number) => `const s = '${'a'.repeat(tokens * 4 - 13)}'\n`

const budget = (options: (file: string) => object = () => ({})) => ({
  rule: 'max-file-tokens',
  options: (file: string) => ({ max: 300, ...options(file) }),
})

const heldAt = (tokens: number) => budget((file) => ({ heldAt: { [file]: tokens } }))

export const cases: LintCase[] = [
  { ...budget(), code: ofTokens(300), hits: 0 },
  {
    ...budget(),
    code: ofTokens(301),
    says: 'about 301 tokens (characters / 4), over the 300-token',
    hits: 1,
  },
  { ...budget(), code: ofTokens(301), ext: 'test.ts', hits: 1 },
  { rule: 'max-file-tokens', code: ofTokens(4000), hits: 0 },
  { rule: 'max-file-tokens', code: ofTokens(5001), hits: 1 },
  { ...budget((file) => ({ exempt: { [file]: 'certificates' } })), code: ofTokens(400), hits: 0 },
  { ...heldAt(600), code: ofTokens(600), hits: 0 },
  { ...heldAt(600), code: ofTokens(601), says: "holds it at 600, so it doesn't grow", hits: 1 },
  { ...heldAt(600), code: ofTokens(401), hits: 0 },
  { ...heldAt(600), code: ofTokens(400), says: 'lower it to 400', hits: 1 },
  { ...heldAt(600), code: ofTokens(300), says: 'remove its entry', hits: 1 },
  { ...budget(() => ({ heldAt: { 'another.ts': 600 } })), code: ofTokens(400), hits: 1 },
]
