import { PlusIcon, RefreshCwIcon } from 'lucide-react'
import { DataIcon, WarningIcon } from '~/components/icons'
import { BackButton } from '~/components/back-button'
import { FixWithAgentButton, FixWithAgentMenu } from '~/components/fix-with-agent-button'
import { GroupLabel } from '~/components/group-label'
import { KeyValueRow } from '~/components/key-value-row'
import { PageBody } from '~/components/page-body'
import { PageTitle } from '~/components/page-title'
import { PanelNotice } from '~/components/panel-notice'
import { SearchField } from '~/components/search-field'
import { Section, SectionTitle } from '~/components/section'
import { Shortcut } from '~/components/shortcut'
import { Status } from '~/components/status'
import { StatusDot } from '~/components/status-dot'
import { Button } from '~/components/ui/button'
import { ItemButton } from '~/components/ui/item'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderLeading,
  PageHeaderSubtitle,
  PageHeaderTitle,
} from '~/components/ui/page-header'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '~/components/ui/table'
import { TabCount, Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

const createSpecimenSearchStore = () => createStore('', (_read, set) => ({ set }))

const noop = () => undefined

function SpecimenPanel() {
  const searchStore = useLocalStore(createSpecimenSearchStore)
  const search = useStore(searchStore)
  return (
    <Panel>
      <PanelHeader>
        <Tabs defaultValue="all">
          <TabsList variant="bar" size="sm" aria-label="Streams">
            <TabsTrigger value="all">
              All <TabCount>3</TabCount>
            </TabsTrigger>
            <TabsTrigger value="behind">
              Behind <TabCount>1</TabCount>
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <SearchField
          value={search}
          onValueChange={searchStore.set}
          placeholder="Search streams…"
          aria-label="Search streams"
          shortcut="/"
          className="ms-auto w-56"
        />
      </PanelHeader>
      <PanelNotice tone="warning" icon={<WarningIcon />} action={<FixWithAgentButton onFix={noop} />}>
        1 stream is behind its schedule.
      </PanelNotice>
      <PanelNotice tone="muted">Notices and table edges share the header's 16px inset.</PanelNotice>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Stream</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Rows</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell className="font-mono">deals</TableCell>
            <TableCell>
              <Status tone="ok" label="Synced 5m ago" />
            </TableCell>
            <TableCell className="text-right font-mono tabular-nums">7,350</TableCell>
          </TableRow>
          <TableRow>
            <TableCell className="font-mono">contacts</TableCell>
            <TableCell>
              <Status tone="warning" label="Behind" title="Last synced 3d ago" />
            </TableCell>
            <TableCell className="text-right font-mono tabular-nums">1,204</TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <PanelFooter>
        <span className="text-muted-foreground text-xs">2 of 3 streams</span>
        <FixWithAgentMenu targets={['contacts', 'companies']} onFix={noop} />
      </PanelFooter>
    </Panel>
  )
}

function SpecimenStatuses() {
  return (
    <div className="flex flex-col gap-3">
      <GroupLabel count={5}>Status tones</GroupLabel>
      <div className="flex flex-wrap items-center gap-3">
        <Status tone="ok" label="Synced" />
        <Status tone="idle" label="Off" />
        <Status tone="info" label="Syncing" pending />
        <Status tone="warning" label="Behind" />
        <Status tone="error" label="Failed" />
        <span className="flex items-center gap-1.5">
          <StatusDot tone="syncing" />
          <StatusDot tone="failed" />
        </span>
      </div>
      <GroupLabel>Shortcuts</GroupLabel>
      <div className="text-muted-foreground flex items-center gap-3 text-xs">
        <Shortcut keys="Mod-K" />
        <span className="flex w-32 items-center">
          Search
          <Shortcut keys="Mod-K" variant="text" />
        </span>
      </div>
    </div>
  )
}

function SpecimenRows() {
  return (
    <Panel>
      <PanelHeader>
        <span className="text-xs font-medium">Details</span>
      </PanelHeader>
      <div className="flex flex-col p-4">
        <KeyValueRow label="Connector">HubSpot CRM</KeyValueRow>
        <KeyValueRow label="Schedule">Every hour</KeyValueRow>
        <KeyValueRow label="Destination">
          <span className="font-mono">raw.hubspot</span>
        </KeyValueRow>
      </div>
      <div className="border-divider flex flex-col border-t p-1">
        <ItemButton size="list">
          <DataIcon />
          <span className="min-w-0 flex-1 truncate">models.deals</span>
          <span className="text-muted-foreground text-xs tabular-nums">7,350</span>
        </ItemButton>
        <ItemButton size="list" selected>
          <DataIcon />
          <span className="min-w-0 flex-1 truncate">models.accounts</span>
          <span className="text-muted-foreground text-xs tabular-nums">1,204</span>
        </ItemButton>
      </div>
    </Panel>
  )
}

export function SpecimenPageChrome() {
  return (
    <section className="flex flex-col gap-3" data-specimen="page-chrome">
      <SectionTitle>Page Chrome, Sections & Panels</SectionTitle>
      <div className="flex flex-col">
        <PageHeader width="wide">
          <PageHeaderLeading hasBack>
            <BackButton to="Data" onClick={noop} />
            <PageHeaderTitle>HubSpot CRM</PageHeaderTitle>
            <PageHeaderSubtitle>3 streams</PageHeaderSubtitle>
          </PageHeaderLeading>
          <PageHeaderActions>
            <Button variant="ghost" size="icon" aria-label="Sync now" tooltip="Sync now">
              <RefreshCwIcon />
            </Button>
            <Button>
              <PlusIcon data-icon="inline-start" />
              Add source
            </Button>
          </PageHeaderActions>
        </PageHeader>
        <PageBody>
          <PageTitle
            eyebrow="Data"
            description="A document page opens with its title block, 32px above the first section; the bar above holds only the title and page actions."
            actions={<Button variant="outline">Edit</Button>}
          >
            Pipeline health
          </PageTitle>
          <Section
            title="Streams"
            count={3}
            description="Heading to content is 12px; section to section 24px."
            action={
              <Button variant="outline" size="sm">
                Sync now
              </Button>
            }
          >
            <SpecimenPanel />
          </Section>
          <Section title="Details">
            <div className="grid gap-6 md:grid-cols-2">
              <SpecimenRows />
              <SpecimenStatuses />
            </div>
          </Section>
        </PageBody>
      </div>
    </section>
  )
}
