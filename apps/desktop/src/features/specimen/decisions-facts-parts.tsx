import type { ReactNode } from 'react'
import { DataIcon } from '~/components/icons'
import { BackButton } from '~/components/back-button'
import { GroupLabel } from '~/components/group-label'
import { KeyValueRow } from '~/components/key-value-row'
import { SearchField } from '~/components/search-field'
import { Section } from '~/components/section'
import { Shortcut } from '~/components/shortcut'
import { Status } from '~/components/status'
import { StatusDot } from '~/components/status-dot'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { ItemButton, ItemRow } from '~/components/ui/item'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { Example } from '~/features/specimen/specimen-furniture'
import { ModelPanel, Token } from '~/features/specimen/specimen-parts'
import { SAMPLE_MODELS } from '~/features/specimen/specimen-sample'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

const noop = () => undefined

const FACT_MODELS = SAMPLE_MODELS.slice(1)

const REPEATED_TONE = {
  ok: 'ok',
  idle: 'idle',
  info: 'syncing',
  warning: 'warning',
  error: 'failed',
} as const

const REPEATED_INK = {
  ok: 'text-success-foreground',
  idle: 'text-muted-foreground',
  info: 'text-info-foreground',
  warning: 'text-warning-foreground',
  error: 'text-destructive-foreground',
} as const

function RepeatedFacts() {
  return (
    <Section title="Models" count={FACT_MODELS.length}>
      <Panel>
        <PanelHeader>
          <span className="text-xs font-medium">Models ({FACT_MODELS.length})</span>
        </PanelHeader>
        <div className="divide-divider flex flex-col divide-y">
          {FACT_MODELS.map((model) => (
            <ItemRow key={model.name} flush aria-label={`Open ${model.name} again`}>
              <StatusDot tone={REPEATED_TONE[model.status.tone]} />
              <span className={`min-w-0 flex-1 truncate ${REPEATED_INK[model.status.tone]}`}>
                {model.name}
              </span>
              <span className={`text-xs ${REPEATED_INK[model.status.tone]}`}>{model.status.label}</span>
              <Status tone={model.status.tone} label={model.status.label} />
            </ItemRow>
          ))}
        </div>
        <PanelFooter>
          <span className="text-muted-foreground text-xs">
            Showing {FACT_MODELS.length} of {FACT_MODELS.length} models
          </span>
        </PanelFooter>
      </Panel>
    </Section>
  )
}

export function FactsDemo() {
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <Example label="One count on the heading, one Status per row">
        <Section title="Models" count={FACT_MODELS.length}>
          <ModelPanel models={FACT_MODELS} />
        </Section>
      </Example>
      <Example wrong label="the count three times, the state as dot, ink, text and pill">
        <RepeatedFacts />
      </Example>
    </div>
  )
}

const createSearchStore = () => createStore('', (_read, set) => ({ set }))

function JobSearch() {
  const searchStore = useLocalStore(createSearchStore)
  const search = useStore(searchStore)
  return (
    <SearchField
      value={search}
      onValueChange={searchStore.set}
      placeholder="Search tables…"
      aria-label="Search tables"
      className="w-full"
    />
  )
}

const JOBS: readonly { job: string; part: string; live: ReactNode }[] = [
  {
    job: 'Section heading',
    part: 'Section',
    live: (
      <Section title="Sources" count={4}>
        {null}
      </Section>
    ),
  },
  { job: 'Group label', part: 'GroupLabel', live: <GroupLabel count={3}>Revenue</GroupLabel> },
  {
    job: 'Clickable row',
    part: 'ItemButton',
    live: (
      <ItemButton size="list">
        <DataIcon className="text-muted-foreground" />
        HubSpot CRM
      </ItemButton>
    ),
  },
  { job: 'State of a row', part: 'Status', live: <Status tone="warning" label="Behind" /> },
  { job: 'Search', part: 'SearchField', live: <JobSearch /> },
  { job: 'Way back', part: 'BackButton', live: <BackButton to="Data" onClick={noop} /> },
  {
    job: 'Label and value',
    part: 'KeyValueRow',
    live: <KeyValueRow label="Schedule">Every hour</KeyValueRow>,
  },
  { job: 'Keys', part: 'Shortcut', live: <Shortcut keys="Mod-K" /> },
]

function JobList() {
  return (
    <div className="grid items-center gap-x-6 gap-y-3 lg:grid-cols-2">
      {JOBS.map(({ job, part, live }) => (
        <div key={part} className="grid min-h-9 grid-cols-[7rem_minmax(0,1fr)_auto] items-center gap-x-4">
          <span className="text-muted-foreground text-xs">{job}</span>
          <div className="min-w-0">{live}</div>
          <span className="text-faint-foreground text-right font-mono text-2xs">{part}</span>
        </div>
      ))}
    </div>
  )
}

function PlacedRow({ restyled }: { restyled: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <Badge
        variant="outline"
        mono
        style={restyled ? { height: 28, borderRadius: 4, fontSize: 13, fontWeight: 600 } : undefined}
      >
        models.deals
      </Badge>
      <Button
        variant="outline"
        className="ms-auto"
        style={
          restyled
            ? {
                height: 38,
                paddingInline: 20,
                borderRadius: 999,
                fontSize: 15,
                color: 'var(--primary-foreground)',
                background: 'var(--chart-1)',
              }
            : undefined
        }
      >
        Sync now
      </Button>
    </div>
  )
}

export function PartsDemo() {
  return (
    <div className="flex flex-col gap-6">
      <Example label="One shared part per job, used as it is">
        <JobList />
      </Example>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Example
          label={
            <>
              Placed: <Token>{'<Button className="ms-auto">'}</Token>
            </>
          }
        >
          <PlacedRow restyled={false} />
        </Example>
        <Example wrong label="a height, radius, colour and size set at the call site">
          <PlacedRow restyled />
        </Example>
      </div>
    </div>
  )
}
