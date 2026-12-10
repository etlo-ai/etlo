import type { LintCase } from './lint-cases.ts'

const ifs = (count: number) => Array.from({ length: count }, (_, index) => `if (a${index}) b()`).join('\n')

const fn = (name: string, branches: number) => `function ${name}() {\n${ifs(branches)}\n}`

const switchCases = (count: number) =>
  Array.from({ length: count }, (_, index) => `case ${index}: return ${index}`).join('\n')

const atMost = (max: number, options: (file: string) => object = () => ({})) => ({
  rule: 'max-complexity',
  options: (file: string) => ({ max, ...options(file) }),
})

const heldAt = (count: number) => atMost(3, (file) => ({ heldAt: { [file]: count } }))

const twoOver = `${fn('first', 3)}\n${fn('second', 3)}`

export const cases: LintCase[] = [
  { ...atMost(3), code: fn('f', 2), hits: 0 },
  { ...atMost(3), code: fn('f', 3), says: '`f` has a complexity of 4, over 3', hits: 1 },
  {
    ...atMost(3),
    code: `function reduce(state, event) {\nswitch (event.type) {\n${switchCases(12)}\n}\n}`,
    hits: 0,
  },
  { ...atMost(3), code: 'function f(a = 1) { return a?.b ?? (c && d) }', says: 'complexity of 5', hits: 1 },
  { ...atMost(3), code: 'function f() { x ||= 1; for (const y of z) { try {} catch {} } }', hits: 1 },
  {
    ...atMost(3),
    code: `function outer() {\nconst inner = () => {\n${ifs(3)}\n}\n}`,
    says: '`inner`',
    hits: 1,
  },
  { ...atMost(3), code: `class Store {\nsend() {\n${ifs(3)}\n}\n}`, says: '`send`', hits: 1 },
  { rule: 'max-complexity', code: fn('f', 9), hits: 0 },
  { rule: 'max-complexity', code: fn('f', 10), says: 'over 10', hits: 1 },
  { ...heldAt(2), code: twoOver, hits: 0 },
  { ...heldAt(1), code: twoOver, says: 'held at 1', hits: 2 },
  { ...heldAt(3), code: twoOver, says: 'lower its entry to 2', hits: 1 },
  { ...heldAt(1), code: fn('f', 1), says: 'remove its entry', hits: 1 },
]
