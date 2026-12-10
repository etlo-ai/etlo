import { NO_COMMENTS_MESSAGE } from './index.ts'
import { cases as agentRules } from './agent-rules.cases.ts'
import { cases as boundaryRules } from './boundary-rules.cases.ts'
import { cases as designValues } from './design-values.cases.ts'
import { cases as engineLayers } from './engine-layers.cases.ts'
import { cases as etloIcons } from './etlo-icons.cases.ts'
import { cases as glossaryTerms } from './glossary-terms.cases.ts'
import { cases as keymapOwner } from './keymap-owner.cases.ts'
import { lintCases, type LintCase } from './lint-cases.ts'
import { cases as maxComplexity } from './max-complexity.cases.ts'
import { cases as maxFileTokens } from './max-file-tokens.cases.ts'
import { cases as noComponentState } from './no-component-state.cases.ts'
import { cases as noDeepModuleImports, deepModuleFixtureFiles } from './no-deep-module-imports.cases.ts'
import { cases as noDoubleCast } from './no-double-cast.cases.ts'
import { cases as typeScale } from './type-scale.cases.ts'
import { cases as uiComponents } from './ui-components.cases.ts'

const comments = (options: object) => ({ options: () => options })

const testOnly = {
  rule: 'set-only-in-tests',
  options: () => ({
    names: {
      allowPrivateNetwork: 'it reaches this machine',
      tuning: 'it shrinks the batches',
      failpoints: 'it injects simulated crashes at persistence boundaries',
    },
  }),
}

const cases: LintCase[] = [
  {
    rule: 'require-suppression-reason',
    code: '// oxlint-disable-next-line no-new -- it registers itself\nnew Thing()',
    hits: 0,
  },
  {
    rule: 'require-suppression-reason',
    code: '// oxlint-disable-next-line no-new --  two spaces\nnew Thing()',
    hits: 0,
  },
  { rule: 'require-suppression-reason', code: '/* oxlint-disable eslint/curly -- generated */', hits: 0 },
  { rule: 'require-suppression-reason', code: 'const x = 1 // a plain comment, with -- in it', hits: 0 },
  { rule: 'require-suppression-reason', code: '// oxlint-disable-next-line no-new\nnew Thing()', hits: 1 },
  { rule: 'require-suppression-reason', code: '// oxlint-disable-next-line no-new --\nnew Thing()', hits: 1 },
  { rule: 'require-suppression-reason', code: '// eslint-disable-next-line no-new\nnew Thing()', hits: 1 },
  { rule: 'require-suppression-reason', code: '/* oxlint-disable no-new */\nnew Thing()', hits: 1 },
  { rule: 'no-nested-ternary-branch', code: 'const x = a ? 1 : 2', hits: 0 },
  { rule: 'no-nested-ternary-branch', code: 'const x = a ? 1 : b ? 2 : c ? 3 : 4', hits: 0 },
  { rule: 'no-nested-ternary-branch', code: 'const x = a ? (b ? 1 : 2) : 3', hits: 1 },
  { rule: 'no-nested-ternary-branch', code: 'const x = (a ? b : c) ? 1 : 2', hits: 1 },
  { rule: 'no-nested-ternary-branch', code: 'const x = a ? (b ? 1 : 2) : c ? 3 : 4', hits: 1 },
  { rule: 'no-sleep-in-tests', code: 'await Bun.sleep(10)', hits: 0 },
  { rule: 'no-sleep-in-tests', code: 'await until(read, done)', ext: 'test.ts', hits: 0 },
  { rule: 'no-sleep-in-tests', code: 'setTimeout(tick, 10)', ext: 'test.ts', hits: 0 },
  {
    rule: 'no-sleep-in-tests',
    code: 'setTimeout(tick, 10); new Promise((r) => r())',
    ext: 'test.ts',
    hits: 0,
  },
  {
    rule: 'no-sleep-in-tests',
    code: "import { setImmediate } from 'node:timers/promises'\nawait setImmediate()",
    ext: 'test.ts',
    hits: 0,
  },
  { rule: 'no-sleep-in-tests', code: 'await Bun.sleep(10)', ext: 'test.ts', hits: 1 },
  { rule: 'no-sleep-in-tests', code: 'await Bun.sleep(10)', ext: 'test.tsx', hits: 1 },
  { rule: 'no-sleep-in-tests', code: 'await new Promise((r) => setTimeout(r, 10))', ext: 'test.ts', hits: 1 },
  {
    rule: 'no-sleep-in-tests',
    code: 'await new Promise((r) => { setTimeout(() => r(), 10) })',
    ext: 'test.ts',
    hits: 1,
  },
  {
    rule: 'no-sleep-in-tests',
    code: "import { setTimeout } from 'node:timers/promises'\nawait setTimeout(10)",
    ext: 'test.ts',
    hits: 1,
  },
  {
    rule: 'no-sleep-in-tests',
    code: "import { setTimeout as wait } from 'timers/promises'\nawait wait(10)",
    ext: 'test.ts',
    hits: 1,
  },
  { rule: 'no-manual-memo', code: 'const total = items.reduce(sum, 0)', hits: 0 },
  { rule: 'no-manual-memo', code: 'const value = useState(0)', hits: 0 },
  { rule: 'no-manual-memo', code: 'const total = useMemo(() => items.reduce(sum, 0), [items])', hits: 1 },
  { rule: 'no-manual-memo', code: 'const onClick = useCallback(() => open(), [])', hits: 1 },
  { rule: 'no-manual-memo', code: 'const total = React.useMemo(() => 1, [])', hits: 1 },
  { rule: 'function-declarations', code: 'const double = (n: number) => n * 2', hits: 0 },
  { rule: 'function-declarations', code: 'function double(n: number) { return n * 2 }', hits: 0 },
  {
    rule: 'function-declarations',
    code: 'function outer() { const inner = () => { return 1 }; return inner }',
    hits: 0,
  },
  { rule: 'function-declarations', code: 'const double = (n: number) => { return n * 2 }', hits: 1 },
  {
    rule: 'function-declarations',
    code: 'export const double = async (n: number) => { return n * 2 }',
    hits: 1,
  },
  { rule: 'function-declarations', code: 'const double = function (n: number) { return n * 2 }', hits: 1 },
  { rule: 'no-enum', code: "type Mode = 'a' | 'b'", hits: 0 },
  { rule: 'no-enum', code: 'enum Mode { A, B }', hits: 1 },
  { rule: 'no-enum', code: 'export const enum Mode { A = "a" }', hits: 1 },
  { rule: 'connector-dials', code: "import { connect } from 'node:net'", says: 'ctx.dial', hits: 1 },
  { rule: 'connector-dials', code: "import tls from 'tls'", hits: 1 },
  { rule: 'connector-dials', code: "import * as dgram from 'node:dgram'", hits: 1 },
  { rule: 'connector-dials', code: "import https from 'node:https'", hits: 1 },
  { rule: 'connector-dials', code: "export { connect } from 'node:net'", hits: 1 },
  { rule: 'connector-dials', code: "const net = await import('node:net')", hits: 1 },
  { rule: 'connector-dials', code: "const net = require('net')", hits: 1 },
  { rule: 'connector-dials', code: 'await Bun.connect({ hostname, port, socket })', hits: 1 },
  { rule: 'connector-dials', code: "import { createReadStream } from 'node:fs'", hits: 0 },
  { rule: 'connector-dials', code: "import type { Socket } from 'node:net'", hits: 0 },
  { rule: 'connector-dials', code: "import { type Socket } from 'node:net'", hits: 0 },
  { rule: 'connector-dials', code: 'const stream = await ctx.dial({ host, port })', hits: 0 },
  { rule: 'connector-dials', code: "import { connect } from 'node:net'", ext: 'test.ts', hits: 0 },
  { rule: 'server-names-hostname', code: "Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })", hits: 0 },
  { rule: 'server-names-hostname', code: "Bun.serve({ port: 0, 'hostname': host, fetch })", hits: 0 },
  { rule: 'server-names-hostname', code: 'Bun.serve({ unix: socketPath, fetch })', hits: 0 },
  { rule: 'server-names-hostname', code: 'Bun.serve(options)', hits: 0 },
  { rule: 'server-names-hostname', code: 'serve({ port: 0, fetch })', hits: 0 },
  { rule: 'server-names-hostname', code: 'Bun.serve({ port: 0, fetch })', hits: 1 },
  { rule: 'server-names-hostname', code: 'Bun.serve({ port: 0, fetch })', ext: 'test.ts', hits: 1 },
  { rule: 'server-names-hostname', code: 'Bun.serve({ ...base, port: 0 })', hits: 1 },
  {
    ...testOnly,
    code: 'new CommunityClient({ ...options.community, allowPrivateNetwork: options.allowPrivateNetwork })',
    hits: 0,
  },
  {
    ...testOnly,
    code: 'const rules = { allowPrivateNetwork: options.allowPrivateNetwork ?? false }',
    hits: 0,
  },
  { ...testOnly, code: 'const guard = { allowPrivateNetwork, networkAccess }', hits: 0 },
  { ...testOnly, code: 'const rules = { allowPrivateNetwork: false, tuning: undefined }', hits: 0 },
  { ...testOnly, code: 'const allowed = rules.allowPrivateNetwork === true', hits: 0 },
  { ...testOnly, code: 'const open = { [allowPrivateNetwork]: true }', hits: 0 },
  { ...testOnly, code: 'const engine = await openTestEngine({ allowPrivateNetwork: true })', hits: 1 },
  { ...testOnly, code: "const rules = { 'allowPrivateNetwork': true as const }", hits: 1 },
  {
    ...testOnly,
    code: 'function open({ allowPrivateNetwork = true }: Options) { return allowPrivateNetwork }',
    hits: 1,
  },
  { ...testOnly, code: 'options.allowPrivateNetwork = true', hits: 1 },
  {
    ...testOnly,
    code: 'testStreamSync(engine, full, { connector, tuning: { commit: { bytes: 0 } } })',
    says: 'Only a test sets `tuning`: it shrinks the batches.',
    hits: 1,
  },
  { ...testOnly, code: 'const sync = new StreamSync({ ...run, tuning: run.tuning })', hits: 0 },
  {
    ...testOnly,
    code: 'const { tuning } = run\nconst batch = { ...DEFAULT_BATCH, ...run.tuning?.batch }',
    hits: 0,
  },
  { ...testOnly, code: 'const run = { tuning: options.fast ? { batch } : undefined }', hits: 1 },
  { ...testOnly, code: 'run.tuning = { batch: { maxRecords: 2 } }', hits: 1 },
  { ...testOnly, code: 'const clis = { scripted: { claudeQuery: query } }', hits: 0 },
  { ...testOnly, code: "const run = { ['tuning']: { batch: { maxRecords: 2 } } }", hits: 1 },
  { ...testOnly, code: "run['tuning'] = { batch: { maxRecords: 2 } }", hits: 1 },
  { ...testOnly, code: 'const run = { [tuning]: { batch: { maxRecords: 2 } } }', hits: 0 },
  { ...testOnly, code: 'const { tuning: { batch } } = run', hits: 0 },
  { ...testOnly, code: "const { ['tuning']: { batch } } = run", hits: 0 },
  {
    ...testOnly,
    code: 'const engine = await Engine.open({ failpoints: (point) => { throw new Error(point) } })',
    says: 'Only a test sets `failpoints`: it injects simulated crashes at persistence boundaries.',
    hits: 1,
  },
  { ...testOnly, code: 'const deps = { failpoints: options.failpoints }', hits: 0 },
  {
    rule: 'set-only-in-tests',
    code: 'const engine = await openTestEngine({ allowPrivateNetwork: true })',
    hits: 0,
  },
  {
    rule: 'no-setter-in-effect',
    code: 'const [now, setNow] = useState(0)\nuseEffect(() => { setNow(Date.now()) }, [])',
    hits: 1,
  },
  {
    rule: 'no-setter-in-effect',
    code: 'const [now, setNow] = useState(0)\nuseEffect(() => subscribe(listener), [])\nconst onClick = () => setNow(1)',
    hits: 0,
  },
  {
    rule: 'no-setter-in-effect',
    code: "const [state, dispatch] = useReducer(reduce, start)\nuseEffect(() => subscribe(() => dispatch({ type: 'heard' })), [])",
    hits: 0,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'const [now, setNow] = useState(0)\n' +
      'useEffect(() => {\n  const timer = setInterval(() => setNow(Date.now()), 1000)\n  return () => clearInterval(timer)\n}, [])',
    hits: 1,
  },
  {
    rule: 'no-setter-in-effect',
    code: 'function Later() { React.useLayoutEffect(() => setWidth(measure())) }\nconst [width, setWidth] = React.useState(0)',
    hits: 1,
  },
  {
    rule: 'no-setter-in-effect',
    code: 'const [a, setA] = useState(0), [b, setB] = useState(0)\nuseEffect(() => { setA(1); setB(2) }, [])',
    hits: 1,
  },
  {
    rule: 'no-setter-in-effect',
    code: 'const [a, setA] = useState(0)\nuseEffect(() => setA(1), [])\nuseEffect(() => listen(setA), [])',
    hits: 2,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'const [open, setOpen] = useState(false)\nconst close = () => setOpen(false)\n' +
      'useEffect(() => { const socket = connect(); return () => socket.close() }, [])\n' +
      'useEffect(() => { store.setOpen({ close: true }) }, [])',
    hits: 0,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      "const [draft, setDraft] = useState('')\n" +
      'const runSeed = useEffectEvent((sql: string) => { setDraft(sql) })\n' +
      'useEffect(() => { runSeed(seed.sql) }, [seed])',
    hits: 1,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'const [open, setOpen] = useState(false)\nfunction close() { setOpen(false) }\n' +
      "const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }\n" +
      'useEffect(() => listen(onKey), [])',
    hits: 1,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'const [open, setOpen] = useState(false)\n' +
      "const report = useEffectEvent(() => dispatch({ type: 'heard' }))\n" +
      'useEffect(() => listen(report), [])',
    hits: 0,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'const [count, setCount] = useState(0)\n' +
      'function update(next: number): void\nfunction update(next: number) { setCount(next) }\n' +
      'useEffect(() => listen(update), [])',
    hits: 1,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'const [count, setCount] = useState(0)\n' +
      'const update = ((next: number) => setCount(next)) satisfies (next: number) => void\n' +
      'useEffect(() => listen(update), [])',
    hits: 1,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'const [count, setCount] = useState(0)\n' +
      'const update = useEffectEvent(((next: number) => setCount(next)) as Listener)!\n' +
      'useEffect(() => listen(update), [])',
    hits: 1,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'const [count, setCount] = useState(0)\n' +
      'function report(listener: typeof setCount) { listener(1) }\n' +
      'useEffect(() => listen(report), [])',
    hits: 0,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'function Search() {\n  const [open, setOpen] = useState(false)\n' +
      '  const onKeyDown = () => setOpen(true)\n  return onKeyDown\n}\n' +
      "function Shortcuts() {\n  const onKeyDown = useEffectEvent(() => dispatch({ type: 'key' }))\n" +
      '  useEffect(() => listen(onKeyDown), [])\n}',
    hits: 0,
  },
  {
    rule: 'no-setter-in-effect',
    code:
      'const [now, setNow] = useState(0)\n' +
      '// oxlint-disable-next-line etlo/no-setter-in-effect -- held until its ticket lands\n' +
      'useEffect(() => {\n  setNow(Date.now())\n}, [])',
    hits: 0,
  },
  {
    rule: 'no-setter-in-render',
    code:
      'function useDraft(committed: string) {\n  const [draft, setDraft] = useState<string>()\n' +
      '  if (draft !== undefined && draft !== committed) setDraft(undefined)\n  return draft\n}',
    hits: 1,
  },
  {
    rule: 'no-setter-in-render',
    code:
      "function Field({ value }: Props) {\n  const [text, setText] = useState('')\n  const [shown, setShown] = useState(value)\n" +
      '  if (value !== shown) {\n    setShown(value)\n    setText(String(value))\n  }\n}',
    hits: 2,
  },
  {
    rule: 'no-setter-in-render',
    code:
      "const Field = () => {\n  const [text, setText] = useState('')\n" +
      '  const onChange = (event: ChangeEvent) => setText(event.target.value)\n' +
      '  function clear() { setText("") }\n  useThing(setText)\n  return [text, onChange, clear]\n}',
    hits: 0,
  },
  {
    rule: 'no-setter-in-render',
    code:
      'function Field() {\n  const [text, setText] = useState("")\n' +
      '  if (text) {\n    const setText = console.log\n    setText(text)\n  }\n}',
    hits: 0,
  },
  {
    rule: 'no-setter-in-render',
    code:
      'function Field() {\n  var [value, setValue] = useState(0)\n' +
      '  var [setValue, setOther] = useState(() => setValue)\n  setOther(() => () => {})\n}',
    hits: 1,
  },
  {
    rule: 'no-setter-in-render',
    code:
      'function Field() {\n  var [value, setValue] = useState(0)\n' +
      '  var [again, setValue] = useState(1)\n  setValue(2)\n}',
    hits: 1,
  },
  { rule: 'no-comments', code: 'const x = 1', hits: 0 },
  { rule: 'no-comments', code: '// says what x is\nconst x = 1', says: NO_COMMENTS_MESSAGE, hits: 1 },
  { rule: 'no-comments', code: '// one thought\n// over three\n// lines\nconst x = 1', hits: 1 },
  { rule: 'no-comments', code: '// one\n\n// two\nconst x = 1', hits: 2 },
  { rule: 'no-comments', code: 'const x = 1 // trailing\n// own line\nconst y = 2', hits: 2 },
  { rule: 'no-comments', code: '/** a */\n/* b */\nconst x = 1', hits: 2 },
  { rule: 'no-comments', code: 'const x = <div>{/* in JSX */}</div>', ext: 'tsx', hits: 1 },
  {
    rule: 'no-comments',
    code: '// oxlint-disable-next-line no-new -- it registers itself\nnew Thing()\n/* eslint-disable no-new -- generated */',
    hits: 0,
  },
  {
    rule: 'no-comments',
    code: '// @ts-expect-error -- a type test\nconst x: string = 1\n// @ts-ignore -- old\n// @ts-nocheck',
    hits: 0,
  },
  {
    rule: 'no-comments',
    code: '/// <reference types="bun" />\n// oxfmt-ignore\nconst x = [1,2]\n// prettier-ignore\nconst y = [1,2]',
    hits: 0,
  },
  { rule: 'no-comments', code: '#!/usr/bin/env bun\nconst x = 1', hits: 0 },
  { rule: 'no-comments', code: '// why\n// oxlint-disable-next-line no-new -- it registers itself', hits: 1 },
  { rule: 'no-comments', code: '/*! a licence */\nconst x = 1', hits: 0 },
  { rule: 'no-comments', code: '// SPDX-License-Identifier: MIT\n/** @license MIT */\nconst x = 1', hits: 0 },
  {
    rule: 'no-comments',
    code:
      '// SPDX-License-Identifier: Apache-2.0\n// https://www.apache.org/licenses/LICENSE-2.0\n' +
      '// Licensed as that page says.\nconst x = 1',
    hits: 0,
  },
  { rule: 'no-comments', code: '// Generated by scripts/names.ts; edit that\nconst x = 1', hits: 0 },
  { rule: 'no-comments', code: 'const x = 1\n// Generated by scripts/names.ts', hits: 1 },
  {
    rule: 'no-comments',
    code: '// Electron: the window closes\n// before ready-to-show fires\nconst x = 1\n/* Base UI: a portal */',
    ...comments({ external: ['Electron', 'Base UI'] }),
    hits: 0,
  },
  {
    rule: 'no-comments',
    code: '// Electron closes the window\n// Vite: not listed\nconst x = 1',
    ...comments({ external: ['Electron'] }),
    hits: 1,
  },
  { rule: 'no-comments', code: '// ADR 0001\nconst x = 1', hits: 0 },
  { rule: 'no-comments', code: '// ADR 0001\n// ADR 0001\nconst x = 1', hits: 0 },
  {
    rule: 'no-comments',
    code: '// ADR 0001\n// Electron: closes the window\nconst x = 1',
    ...comments({ external: ['Electron'] }),
    hits: 0,
  },
  { rule: 'no-comments', code: '// ADR 0001\n// and a note\nconst x = 1', hits: 1 },
  { rule: 'no-comments', code: '// ADR 0002\nconst x = 1', says: 'points at no record', hits: 1 },
  { rule: 'no-comments', code: '// see ADR 0001\nconst x = 1', hits: 1 },
  { rule: 'no-comments', code: '// https://example.com/a?b=c\nconst x = 1', hits: 0 },
  { rule: 'no-comments', code: '// see https://example.com/a\nconst x = 1', hits: 1 },
  { rule: 'no-comments', code: '// the first\nconst x = 1\n/* the second */', hits: 2 },
]

// oxlint: its RuleTester throws under Bun, so all rule cases run in one real oxlint invocation.
await lintCases(
  [
    ...cases,
    ...agentRules,
    ...boundaryRules,
    ...designValues,
    ...engineLayers,
    ...etloIcons,
    ...glossaryTerms,
    ...keymapOwner,
    ...maxComplexity,
    ...maxFileTokens,
    ...noComponentState,
    ...noDeepModuleImports,
    ...noDoubleCast,
    ...typeScale,
    ...uiComponents,
  ],
  { 'docs/adr/0001-a-record.md': '# A record\n', ...deepModuleFixtureFiles },
)
