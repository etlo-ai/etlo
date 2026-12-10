import type { ReactNode } from 'react'
import { EllipsisIcon, RefreshCwIcon, Trash2Icon, UserIcon } from 'lucide-react'
import { DataIcon } from '~/components/icons'
import { SearchField } from '~/components/search-field'
import { Section } from '~/components/section'
import { Button } from '~/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { ItemButton } from '~/components/ui/item'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { SPACING_LADDER, type LadderStep } from '~/features/specimen/design-decisions'
import { Example, Measure } from '~/features/specimen/specimen-furniture'
import { ModelPanel, TablePanel } from '~/features/specimen/specimen-parts'
import { SAMPLE_MODELS, SAMPLE_SOURCES } from '~/features/specimen/specimen-sample'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { cn } from '~/lib/cn'
import { createStore } from '~/lib/store'

const BAR_WIDTH: Record<LadderStep['px'], string> = {
  2: 'w-0.5',
  4: 'w-1',
  6: 'w-1.5',
  8: 'w-2',
  12: 'w-3',
  16: 'w-4',
  24: 'w-6',
  32: 'w-8',
  48: 'w-12',
}

function Ladder() {
  return (
    <ol className="grid grid-cols-[1.25rem_3rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 text-xs">
      {SPACING_LADDER.map(({ px, job }) => (
        <li key={px} className="contents">
          <span className="text-right tabular-nums">{px}</span>
          <span aria-hidden className={cn('border-muted-foreground h-3 border', BAR_WIDTH[px])} />
          <span className="text-muted-foreground">{job}</span>
        </li>
      ))}
    </ol>
  )
}

function Anchor({ className, children }: { className?: string; children: ReactNode }) {
  return <span className={cn('relative flex items-center self-stretch', className)}>{children}</span>
}

const createSearchStore = () => createStore('', (_read, set) => ({ set }))

function MeasuredToolbar() {
  const searchStore = useLocalStore(createSearchStore)
  const search = useStore(searchStore)
  return (
    <div className="flex items-center gap-3">
      <div className="flex items-center gap-2">
        <Button variant="outline">
          <RefreshCwIcon />
          <Anchor>
            Sync now
            <Measure of="gap-x" />
          </Anchor>
        </Button>
        <Anchor>
          <Button variant="outline" size="icon" aria-label="More actions" tooltip="More actions">
            <EllipsisIcon />
          </Button>
          <Measure of="gap-x" />
        </Anchor>
      </div>
      <Anchor>
        <SearchField
          value={search}
          onValueChange={searchStore.set}
          placeholder="Search sources…"
          aria-label="Search sources"
          className="w-44"
        />
        <Measure of="gap-x" />
      </Anchor>
    </div>
  )
}

function MeasuredRow() {
  return (
    <ItemButton size="list" selected>
      <Anchor>
        <DataIcon className="text-muted-foreground" />
        <Measure of="gap-x" />
      </Anchor>
      <Anchor className="min-w-0 flex-1">
        HubSpot CRM
        <Measure of="gap-x" />
      </Anchor>
      <span className="text-muted-foreground text-xs tabular-nums">6 tables</span>
    </ItemButton>
  )
}

const HUBSPOT_TABLES = SAMPLE_SOURCES.find((source) => source.id === 'hubspot')?.tables.slice(0, 2) ?? []

function MeasuredSections() {
  return (
    <div className="flex flex-col gap-6 pe-8">
      <Section title="Tables" count={HUBSPOT_TABLES.length}>
        <div className="relative">
          <TablePanel tables={HUBSPOT_TABLES} meta={false} />
          <Measure of="gap-y" />
        </div>
      </Section>
      <div className="relative">
        <Section title="Models" count={1}>
          <ModelPanel models={SAMPLE_MODELS.slice(0, 1)} meta={false} />
        </Section>
        <Measure of="gap-y" />
      </div>
    </div>
  )
}

export function SpacingDemo() {
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[17rem_21rem_minmax(0,1fr)]">
      <Example label="The ladder, in px">
        <Ladder />
      </Example>
      <Example label="A real toolbar and a real row, measured">
        <div className="flex flex-col gap-8 pb-6">
          <MeasuredToolbar />
          <MeasuredRow />
        </div>
      </Example>
      <Example label="Real sections, measured">
        <MeasuredSections />
      </Example>
    </div>
  )
}

const BODY_ROWS = ['HubSpot CRM', 'Stripe', 'Production Postgres']
const DENSE_ROWS = ['Last 30 days', 'Last 90 days', 'All time']

function BodyDensity() {
  return (
    <div className="flex flex-col gap-3 pe-12">
      <div className="relative flex w-fit">
        <Button variant="outline">
          <RefreshCwIcon />
          Sync now
        </Button>
        <Measure of="height" />
      </div>
      <div className="flex flex-col gap-0.5">
        {BODY_ROWS.map((name, index) => (
          <div key={name} className="relative">
            <ItemButton size="list" selected={index === 0}>
              <DataIcon className="text-muted-foreground" />
              {name}
            </ItemButton>
            {index === 0 && <Measure of="height" />}
          </div>
        ))}
      </div>
    </div>
  )
}

function DenseDensity() {
  return (
    <div className="pe-12">
      <div className={cn(POPUP_SURFACE, 'flex flex-col gap-1 p-1')}>
        <div className="flex items-center justify-between gap-2 ps-2">
          <span className="text-muted-foreground text-xs">Period</span>
          <div className="relative flex">
            <Button variant="ghost" size="sm">
              Clear
            </Button>
            <Measure of="height" />
          </div>
        </div>
        <div className="flex flex-col gap-0.5">
          {DENSE_ROWS.map((name, index) => (
            <div key={name} className="relative">
              <ItemButton size="row" selected={index === 0}>
                {name}
              </ItemButton>
              {index === 0 && <Measure of="height" />}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function OpeningMenus() {
  return (
    <div className="flex flex-col items-start gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" />}>
          <EllipsisIcon />
          From a page: 28px rows
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem>
            <RefreshCwIcon />
            Sync now
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive">
            <Trash2Icon />
            Delete source
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" />}>
          <UserIcon />
          From the app frame: 36px rows
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" size="lg">
          <DropdownMenuItem>Settings</DropdownMenuItem>
          <DropdownMenuItem>Sign out</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

export function DensityDemo() {
  return (
    <div className="grid items-start gap-6 lg:grid-cols-3">
      <Example label="In the page body">
        <BodyDensity />
      </Example>
      <Example label="In menus, popovers, rails and side panels">
        <DenseDensity />
      </Example>
      <Example label="A menu takes the density of where it opens from">
        <OpeningMenus />
      </Example>
    </div>
  )
}
