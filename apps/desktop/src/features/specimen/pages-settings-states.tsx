import { XIcon, type LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { AgentIcon } from '~/components/agent-icon'
import { InfoIcon, MetricsIcon, SettingsIcon, StyleIcon, WarningIcon } from '~/components/icons'
import { GroupLabel } from '~/components/group-label'
import { PageBody } from '~/components/page-body'
import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { ItemButton } from '~/components/ui/item'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderLeading,
  PageHeaderTitle,
} from '~/components/ui/page-header'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { Skeleton } from '~/components/ui/skeleton'
import { Switch } from '~/components/ui/switch'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowActions,
  SettingsValue,
} from '~/features/settings/settings-row'
import { Example, Marked, PageFrame, type LegendEntry } from '~/features/specimen/specimen-furniture'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

const noop = () => undefined

export const SETTINGS_LEGEND: readonly LegendEntry[] = [
  { what: 'Nav rows on the sidebar’s own fills: hover lighter than current', decision: 9 },
  { what: 'The same 48px bar, at the prose width of the column under it', decision: 6 },
  { what: 'Section is the heading here too; its rows sit in one card', decision: 8 },
  { what: 'Rows are parted by a divider inside the card’s frame', decision: 2 },
  { what: 'Title at 13px medium, its help in 12px muted ink, 2 apart', decision: 1 },
  { what: 'Controls are 30px in the page body', decision: 4 },
]

type SettingsSection = 'general' | 'appearance' | 'about'

const SECTIONS: readonly { id: SettingsSection; label: string; icon: LucideIcon }[] = [
  { id: 'general', label: 'General', icon: SettingsIcon },
  { id: 'appearance', label: 'Appearance', icon: StyleIcon },
  { id: 'about', label: 'About', icon: InfoIcon },
]

const createSectionStore = () =>
  createStore('general' as SettingsSection, (_read, publish) => ({
    set: (section: SettingsSection) => publish(section),
  }))

function GeneralRows() {
  return (
    <>
      <Marked n={3} spot="heading">
        <SettingsGroup title="Workspace">
          <SettingsRow title="Workspace folder" description="~/Etlo/acme">
            <SettingsRowActions>
              <SettingsValue>acme</SettingsValue>
              <Button variant="outline">Open</Button>
            </SettingsRowActions>
          </SettingsRow>
          <Marked n={4} spot="edge">
            <Marked n={5} spot="inset">
              <SettingsRow title="Time zone" description="Days and months in every dashboard start in it.">
                <Marked n={6} spot="corner">
                  <Select defaultValue="berlin">
                    <SelectTrigger className="w-40" aria-label="Time zone">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="berlin">Europe/Berlin</SelectItem>
                      <SelectItem value="utc">UTC</SelectItem>
                    </SelectContent>
                  </Select>
                </Marked>
              </SettingsRow>
            </Marked>
          </Marked>
        </SettingsGroup>
      </Marked>
      <SettingsGroup title="Syncing">
        <SettingsRow
          title="Sync in the background"
          description="Keeps sources fresh while the window is closed."
        >
          <Switch defaultChecked aria-label="Sync in the background" />
        </SettingsRow>
      </SettingsGroup>
    </>
  )
}

function AppearanceRows() {
  return (
    <SettingsGroup title="Theme">
      <SettingsRow title="Appearance" description="Follows the system, or stays light or dark.">
        <Select defaultValue="system">
          <SelectTrigger className="w-40" aria-label="Appearance">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="system">System</SelectItem>
            <SelectItem value="light">Light</SelectItem>
            <SelectItem value="dark">Dark</SelectItem>
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow title="Theme colours in charts" description="Series take the theme’s chart colours.">
        <Switch defaultChecked aria-label="Theme colours in charts" />
      </SettingsRow>
    </SettingsGroup>
  )
}

function AboutRows() {
  return (
    <SettingsGroup title="This app">
      <SettingsRow title="Version" description="Updates install when you restart.">
        <SettingsValue>
          <span className="font-mono">0.1.35</span>
        </SettingsValue>
      </SettingsRow>
    </SettingsGroup>
  )
}

const SECTION_ROWS: Record<SettingsSection, () => ReactNode> = {
  general: GeneralRows,
  appearance: AppearanceRows,
  about: AboutRows,
}

export function SettingsFrame() {
  const sectionStore = useLocalStore(createSectionStore)
  const section = useStore(sectionStore)
  const Rows = SECTION_ROWS[section]
  const title = SECTIONS.find((entry) => entry.id === section)?.label
  return (
    <PageFrame>
      <div className="flex min-h-0 flex-1">
        <nav
          aria-label="Sample settings sections"
          className="bg-sidebar border-border text-sidebar-foreground flex w-44 shrink-0 flex-col gap-1.5 border-r p-2"
        >
          <GroupLabel className="px-2 pt-2">This app</GroupLabel>
          <Marked n={1} spot="corner" className="flex flex-col gap-0.5">
            {SECTIONS.map(({ id, label, icon: Icon }) => (
              <ItemButton
                key={id}
                variant="sidebar"
                size="nav"
                selected={section === id}
                aria-current={section === id ? 'page' : undefined}
                onClick={() => sectionStore.set(id)}
              >
                <Icon className="shrink-0" />
                {label}
              </ItemButton>
            ))}
          </Marked>
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <Marked n={2} spot="inset">
            <PageHeader width="prose" className="pe-2">
              <PageHeaderTitle>{title}</PageHeaderTitle>
              <PageHeaderActions>
                <Button variant="ghost" size="icon" aria-label="Close" tooltip="Close" onClick={noop}>
                  <XIcon />
                </Button>
              </PageHeaderActions>
            </PageHeader>
          </Marked>
          <PageBody width="prose" className="gap-8 py-8">
            <Rows />
          </PageBody>
        </div>
      </div>
    </PageFrame>
  )
}

export const STATES_LEGEND: readonly LegendEntry[] = [
  { what: 'The bar and its title stay put in every state', decision: 6 },
  {
    what: 'Loading is a Skeleton in the shape of the toolbar and tiles, never a spinner or a “Loading…” row',
    decision: 10,
  },
  { what: 'Empty: an icon, one title, one line, one action, with 48 of air', decision: 3 },
  { what: 'A view that failed to load is an Empty with a retry, not an Alert or a toast', decision: 10 },
]

function StateFrame({ state, children }: { state: string; children: ReactNode }) {
  const header = (
    <PageHeader>
      <PageHeaderLeading>
        <PageHeaderTitle>Metrics</PageHeaderTitle>
      </PageHeaderLeading>
    </PageHeader>
  )
  return (
    <Example label={state} fill>
      <PageFrame className="flex-1">
        {state === 'Loading' ? (
          <Marked n={1} spot="inset">
            {header}
          </Marked>
        ) : (
          header
        )}
        <PageBody width="full">{children}</PageBody>
      </PageFrame>
    </Example>
  )
}

export function StatesFrames() {
  return (
    <div className="grid items-stretch gap-6 md:grid-cols-3">
      <StateFrame state="Loading">
        <Marked n={2} spot="toolbar">
          <div className="flex flex-col gap-6" aria-busy aria-label="Loading metrics">
            <Skeleton className="h-7.5 w-40 rounded-md" />
            <div className="grid grid-cols-2 gap-3">
              <Skeleton className="h-24" />
              <Skeleton className="h-24" />
              <Skeleton className="h-24" />
              <Skeleton className="h-24" />
            </div>
          </div>
        </Marked>
      </StateFrame>
      <StateFrame state="Empty">
        <Marked n={3} className="flex flex-1">
          <Empty variant="bordered">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <MetricsIcon />
              </EmptyMedia>
              <EmptyTitle>No metrics yet</EmptyTitle>
              <EmptyDescription>Define a number once and reuse it in every dashboard.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline">
                <AgentIcon data-icon="inline-start" />
                New metric
              </Button>
            </EmptyContent>
          </Empty>
        </Marked>
      </StateFrame>
      <StateFrame state="Failed">
        <Marked n={4} className="flex flex-1">
          <Empty variant="bordered">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <WarningIcon />
              </EmptyMedia>
              <EmptyTitle>Couldn't load metrics</EmptyTitle>
              <EmptyDescription>The engine did not answer on port 4310.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" onClick={noop}>
                Try again
              </Button>
            </EmptyContent>
          </Empty>
        </Marked>
      </StateFrame>
    </div>
  )
}
