import type { LintCase } from './lint-cases.ts'

const rule = 'design-values'
const feature = { rule, ext: 'tsx' as const, dir: 'features/data' }
const shared = { rule, ext: 'tsx' as const, dir: 'components' }
const primitive = { rule, ext: 'tsx' as const, dir: 'components/ui' }
const heldAt = (count: number) => ({ rule, options: (file: string) => ({ heldAt: { [file]: count } }) })
const tableCell = "import { TableCell } from '~/components/ui/table'\n"

export const cases: LintCase[] = [
  { rule, code: "const a = 'flex gap-2.5'", says: 'ladder', hits: 1 },
  { rule, code: "const a = 'px-5 py-2'", hits: 1 },
  { rule, code: "const a = 'hover:mt-7'", hits: 1 },
  { rule, code: 'const a = `space-y-10 ${b}`', hits: 1 },
  { rule, code: "const a = 'gap-2 px-3 py-1.5 mt-6 p-12'", hits: 0 },
  { rule, code: "const a = '-mx-5 top-5 h-7 size-10 scroll-m-5 pl-30'", hits: 0 },
  { rule, code: "const a = 'px-[13px]'", says: 'arbitrary', hits: 1 },
  { rule, code: "const a = 'gap-[0.4rem]'", hits: 1 },
  { rule, code: "const a = 'px-[max(1.5rem,calc((100%-64rem)/2))] p-[0.5em]'", hits: 0 },
  { rule, code: "const a = 'text-muted-foreground/70'", says: 'text-faint-foreground', hits: 1 },
  { rule, code: "const a = 'border-border/60 bg-muted/40'", hits: 1 },
  { rule, code: "const a = 'data-open:bg-accent/50'", hits: 1 },
  { rule, code: "const a = 'bg-card/80'", hits: 1 },
  { rule, code: "const a = 'ring-ring/30 bg-destructive/10 bg-background/80'", hits: 0 },
  { ...primitive, code: "export const a = 'bg-input/20 dark:bg-input/30'", hits: 0 },
  { ...primitive, code: "export const a = 'bg-input/20 px-5'", says: 'ladder', hits: 1 },
  { rule, ext: 'test.ts', code: "const a = 'bg-muted/50 px-5'", hits: 0 },
  { rule, code: "const a = 'text-2xs uppercase'", says: 'GroupLabel', hits: 1 },
  { rule, code: "const a = 'tracking-widest'", hits: 1 },
  { rule, code: "const a = 'md:uppercase'", hits: 1 },
  { rule, code: "const a = 'text-end first-letter:uppercase'", hits: 0 },
  { rule, code: "const a = 'tracking-[-0.01em] tracking-tight'", hits: 0 },
  { rule, code: "const a = 'text-lg font-medium'", says: 'text-ui', hits: 1 },
  { rule, code: "const a = 'text-ui text-sm text-2xl text-xs'", hits: 0 },
  { rule, code: "const a = 'font-bold'", says: '400 and 500', hits: 1 },
  { rule, code: "const a = 'font-extrabold'", says: '400 and 500', hits: 1 },
  { rule, code: "const a = 'font-black'", hits: 1 },
  { rule, code: "const a = 'font-medium font-semibold'", hits: 0 },
  { rule, code: "const a = 'transition-colors duration-400'", says: '200ms', hits: 1 },
  { rule, code: "const a = 'duration-300'", hits: 1 },
  { rule, code: "const a = 'duration-100 duration-150 duration-200'", hits: 0 },
  { ...feature, code: 'export const A = () => <div title="Rows">1</div>', says: 'tooltip', hits: 1 },
  { ...shared, code: 'export const A = () => <iframe title="Preview" />', hits: 0 },
  { ...shared, code: 'export const A = () => <Section title="Rows" />', hits: 0 },
  {
    ...feature,
    code: `${tableCell}export const A = () => <TableCell title="42">42</TableCell>`,
    says: 'tooltip',
    hits: 1,
  },
  { ...feature, code: `${tableCell}export const A = () => <TableCell>42</TableCell>`, hits: 0 },
  { ...shared, code: 'export const A = () => <PlusIcon strokeWidth={1.5} />', says: 'stroke', hits: 1 },
  { ...shared, code: 'export const A = () => <path strokeWidth={1.5} />', hits: 0 },
  {
    ...feature,
    code: 'export const A = () => <button type="button">Go</button>',
    says: 'ItemButton',
    hits: 1,
  },
  { ...feature, code: 'export const A = () => <h2>Tables</h2>', says: 'SectionTitle', hits: 1 },
  { ...feature, code: 'export const A = () => <button type="button" title="Go">Go</button>', hits: 2 },
  { ...shared, code: 'export const A = () => <button type="button">Go</button>', hits: 0 },
  { ...feature, code: 'export const A = () => <Button>Go</Button>', hits: 0 },
  { ...heldAt(2), code: "const a = 'px-5'\nconst b = 'font-bold'", hits: 0 },
  { ...heldAt(1), code: "const a = 'px-5'\nconst b = 'font-bold'", says: 'held at 1', hits: 1 },
  { ...heldAt(2), code: "const a = 'px-5'", says: 'lower its entry to 1', hits: 1 },
  { ...heldAt(1), code: "const a = 'px-4'", says: 'remove its entry', hits: 1 },
]
