import type { LintCase } from './lint-cases.ts'

const stateCalls = (count: number) =>
  Array.from({ length: count }, (_, index) => `const [s${index}] = useState(${index})`).join('\n')

const heldAt = (calls: number) => ({
  rule: 'no-component-state',
  options: (file: string) => ({ heldAt: { [file]: calls } }),
})

export const cases: LintCase[] = [
  { rule: 'no-component-state', code: 'const store = useEffectStore(reducer, start, {})', hits: 0 },
  {
    rule: 'no-component-state',
    code: 'const ref = useRef(0)\nconst slice = useSyncExternalStore(subscribe, read)',
    hits: 0,
  },
  {
    rule: 'no-component-state',
    code: 'const [a] = useState(0)\nconst [b] = useReducer(reducer, 0)\nuseEffect(() => {})\nuseLayoutEffect(() => {})',
    says: 'read directly with `useStore`',
    hits: 4,
  },
  {
    rule: 'no-component-state',
    code: 'const [a] = React.useState<number>(0)\nReact.useEffect(() => {})',
    hits: 2,
  },
  { ...heldAt(3), code: stateCalls(3), hits: 0 },
  { ...heldAt(3), code: `${stateCalls(3)}\nuseEffect(() => {})`, says: 'it is held at 3', hits: 1 },
  { ...heldAt(3), code: stateCalls(2), says: 'lower its entry to 2', hits: 1 },
  { ...heldAt(3), code: 'const x = 1', says: 'remove its entry', hits: 1 },
  {
    rule: 'no-component-state',
    code: stateCalls(2),
    options: () => ({ heldAt: { 'another.ts': 2 } }),
    hits: 2,
  },
]
