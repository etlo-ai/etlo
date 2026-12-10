import { PageTitle } from '~/components/page-title'
import { Card, CardContent } from '~/components/ui/card'
import { ItemButton } from '~/components/ui/item'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { Example } from '~/features/specimen/specimen-furniture'
import { Token } from '~/features/specimen/specimen-parts'
import { SAMPLE_COLLECTIONS } from '~/features/specimen/specimen-sample'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { formatValue } from '~/lib/format'
import { cn } from '~/lib/cn'
import { createStore } from '~/lib/store'

function InkLines() {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-foreground text-ui">Monthly revenue</span>
      <span className="text-muted-foreground text-xs">
        Stripe<span className="text-faint-foreground"> · </span>synced 5m ago
      </span>
      <span className="text-faint-foreground text-xs">No description yet</span>
    </div>
  )
}

function InkKey() {
  return (
    <div className="flex flex-col gap-0.5 font-mono">
      <span className="text-foreground text-ui">text-foreground</span>
      <span className="text-muted-foreground text-xs">text-muted-foreground</span>
      <span className="text-faint-foreground text-xs">text-faint-foreground</span>
    </div>
  )
}

const TYPE_ROLES = [
  { spec: '14 · 500', role: 'font-heading text-sm font-medium', sample: 'Section, card and dialog titles' },
  { spec: '13 · 400', role: 'text-ui', sample: 'Labels, row titles, controls, menu items' },
  { spec: '12 · 400', role: 'text-muted-foreground text-xs', sample: 'Meta, help text, data cells' },
  { spec: '11 · 400', role: 'text-muted-foreground text-2xs', sample: 'Counts, keys, badges' },
]

function TypeScale() {
  return (
    <div className="grid grid-cols-[4rem_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2">
      <span className="text-faint-foreground font-mono text-2xs">24 · 500</span>
      <PageTitle>Document title</PageTitle>
      {TYPE_ROLES.map(({ spec, role, sample }) => (
        <div key={spec} className="contents">
          <span className="text-faint-foreground font-mono text-2xs">{spec}</span>
          <span className={role}>{sample}</span>
        </div>
      ))}
    </div>
  )
}

function LoudRow() {
  return (
    <div className="flex flex-col gap-0.5">
      <span style={{ fontSize: 19, fontWeight: 700, lineHeight: 1.3 }}>Monthly revenue</span>
      <span className="text-foreground text-ui">Stripe · synced 5m ago</span>
      <span className="text-foreground text-ui">No description yet</span>
    </div>
  )
}

export function InkDemo() {
  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 items-start gap-6 lg:grid-cols-4">
        <Example label="Three inks">
          <InkKey />
        </Example>
        <Example
          label={
            <>
              On the page, <Token>bg-background</Token>
            </>
          }
        >
          <InkLines />
        </Example>
        <Example
          label={
            <>
              On a card, <Token>bg-card</Token>
            </>
          }
        >
          <Card>
            <CardContent>
              <InkLines />
            </CardContent>
          </Card>
        </Example>
        <Example
          label={
            <>
              In a popup, <Token>bg-popover</Token>
            </>
          }
        >
          <div className={cn(POPUP_SURFACE, 'p-3')}>
            <InkLines />
          </div>
        </Example>
      </div>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Example label="Five sizes, two weights">
          <TypeScale />
        </Example>
        <Example wrong label="importance by size and weight, one ink">
          <LoudRow />
        </Example>
      </div>
    </div>
  )
}

const INITIAL_PICK: string = SAMPLE_COLLECTIONS[1].name

const createPickStore = () => createStore(INITIAL_PICK, (_read, set) => ({ set }))

function LinesAndFillsPanel() {
  const pick = useLocalStore(createPickStore)
  const picked = useStore(pick)
  return (
    <Panel>
      <PanelHeader>
        <span className="text-xs font-medium">Tables</span>
        <span className="text-muted-foreground text-2xs tabular-nums">{SAMPLE_COLLECTIONS.length}</span>
      </PanelHeader>
      <div className="flex flex-col gap-0.5 p-1">
        {SAMPLE_COLLECTIONS.map(({ name, rows }) => (
          <ItemButton key={name} size="list" selected={picked === name} onClick={() => pick.set(name)}>
            <span className="min-w-0 flex-1 truncate font-mono">{name}</span>
            <span className="text-muted-foreground text-xs tabular-nums">{formatValue(rows)}</span>
          </ItemButton>
        ))}
      </div>
      <PanelFooter>
        <span className="text-muted-foreground text-xs">Hover a row, click to select</span>
      </PanelFooter>
    </Panel>
  )
}

export function LinesAndFillsDemo() {
  return (
    <div className="grid items-start gap-6 lg:grid-cols-3">
      <Example label="Two lines">
        <div className="border-border flex flex-col rounded-lg border text-xs">
          <span className="px-3 py-2">
            <Token>border-border</Token> frames a thing
          </span>
          <span className="border-divider border-t px-3 py-2">
            <Token>border-divider</Token> separates
          </span>
          <span className="border-divider border-t px-3 py-2">what is inside it</span>
        </div>
      </Example>
      <Example label="Two fills">
        <div className="flex flex-col gap-2 text-xs">
          <div className="bg-subtle flex min-h-9 items-center rounded-md px-3">
            <span>
              <Token>bg-subtle</Token>, hover and header strips
            </span>
          </div>
          <div className="bg-muted flex min-h-9 items-center rounded-md px-3">
            <span>
              <Token>bg-muted</Token>, selected and pressed
            </span>
          </div>
        </div>
      </Example>
      <Example label="All four on a real panel">
        <LinesAndFillsPanel />
      </Example>
    </div>
  )
}
