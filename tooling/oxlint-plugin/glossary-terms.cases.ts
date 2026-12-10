import type { LintCase } from './lint-cases.ts'

const GLOSSARY =
  '**Dashboard**:\nA page of widgets.\n_Avoid_: report, board, 同步\n\n' +
  '**Snapshot**:\nA read of every record.\n_Avoid_: full refresh, export (an export job, started and\npolled, is not one)\n\n' +
  '**Widget**:\nA block of a dashboard.\n_Avoid_: tile (an old label (for stats), rarely used), pane\n'

const glossary = (options: (file: string) => object = () => ({})) => ({
  rule: 'glossary-terms',
  options: (file: string) => ({ glossary: `${file}.glossary.md`, ...options(file) }),
  files: (file: string) => ({ [`${file}.glossary.md`]: GLOSSARY }),
})

const heldAt = (count: number) => glossary((file) => ({ heldAt: { [file]: count } }))

const twoNames = 'const board = 1\nconst report = 2'

export const cases: LintCase[] = [
  { ...glossary(), code: 'const board = 1', says: 'GLOSSARY.md’s entry **Dashboard**', hits: 1 },
  { ...glossary(), code: 'const fullRefreshReason = 1', hits: 1 },
  { ...glossary(), code: 'const FULL_REFRESH = 1', hits: 1 },
  { ...glossary(), code: 'const dashboard = 1\nconst boardroom = 2\nconst refresh = 3', hits: 0 },
  { ...glossary(), code: 'const exportJob = 1\nconst polled = 2', hits: 1 },
  { ...glossary(), code: 'function show(board: number, { report }: Options) {}', hits: 2 },
  { ...glossary(), code: 'class Board { report() {} }', hits: 2 },
  { ...glossary(), code: 'const x = { board: 1 }\ninterface Y { report: number }', hits: 2 },
  {
    ...glossary(),
    code: "import { board } from 'boards'\nboard.report()\nconst x = { [board]: 1 }",
    hits: 0,
  },
  { ...glossary(() => ({ unchecked: { report: 'the verb' } })), code: 'const report = 1', hits: 0 },
  { ...glossary(), code: 'const tile = 1\nconst pane = 2', says: 'entry **Widget**', hits: 2 },
  { ...glossary(), code: 'const rarelyUsed = 1\nconst stats = 2\nconst unrelated = 3', hits: 0 },
  {
    rule: 'glossary-terms',
    options: () => ({ glossary: 'missing-glossary.md' }),
    code: 'const board = 1',
    says: 'finds no glossary at',
    hits: 1,
  },
  { rule: 'glossary-terms', code: 'const dashboardReport = 1', says: 'entry **Dashboard**', hits: 1 },
  { ...heldAt(2), code: twoNames, hits: 0 },
  { ...heldAt(1), code: twoNames, says: 'held at 1', hits: 2 },
  { ...heldAt(3), code: twoNames, says: 'lower its entry to 2', hits: 1 },
  { ...heldAt(1), code: 'const page = 1', says: 'remove its entry', hits: 1 },
]
