import { RefreshCwIcon } from 'lucide-react'
import { DataIcon, WarningIcon } from '~/components/icons'
import { PanelNotice } from '~/components/panel-notice'
import { Alert, AlertDescription } from '~/components/ui/alert'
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
import { Panel, PanelHeader } from '~/components/ui/panel'
import { Skeleton } from '~/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { toast } from '~/components/ui/toast'
import { Toggle } from '~/components/ui/toggle'
import { Example } from '~/features/specimen/specimen-furniture'
import { Token } from '~/features/specimen/specimen-parts'

const noop = () => undefined

function HoverStates() {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5">
        <ItemButton size="list">
          <DataIcon className="text-muted-foreground" />
          HubSpot CRM
        </ItemButton>
        <ItemButton size="list">
          <DataIcon className="text-muted-foreground" />
          Stripe
        </ItemButton>
      </div>
      <div className="flex items-center gap-2">
        <Button variant="ghost">Ghost</Button>
        <Button variant="outline">Outline</Button>
      </div>
    </div>
  )
}

function SelectedStates() {
  return (
    <div className="flex flex-col gap-2">
      <ItemButton size="list" selected>
        <DataIcon className="text-muted-foreground" />
        HubSpot CRM
      </ItemButton>
      <div className="flex items-center gap-2">
        <Tabs defaultValue="all">
          <TabsList variant="bar" aria-label="Selected tab">
            <TabsTrigger value="all">All</TabsTrigger>
            <TabsTrigger value="failed">Failed</TabsTrigger>
          </TabsList>
        </Tabs>
        <Toggle defaultPressed aria-label="Pin">
          Pin
        </Toggle>
      </div>
    </div>
  )
}

function FocusState() {
  return (
    <div className="flex flex-col items-start gap-2">
      <span className="ring-ring/30 rounded-md ring-2">
        <Button variant="outline">Sync now</Button>
      </span>
      <span className="text-muted-foreground text-xs">Press Tab to move it</span>
    </div>
  )
}

function DisabledStates() {
  return (
    <div className="flex flex-col gap-2">
      <ItemButton size="list" disabled>
        <DataIcon className="text-muted-foreground" />
        HubSpot CRM
      </ItemButton>
      <Button variant="outline" disabled className="w-fit">
        Sync now
      </Button>
    </div>
  )
}

function PendingStates() {
  return (
    <div className="flex flex-col items-start gap-2">
      <Button pending>Save changes</Button>
      <Button variant="outline" pending>
        <RefreshCwIcon />
        Sync now
      </Button>
    </div>
  )
}

export function StatesDemo() {
  return (
    <div className="grid grid-cols-2 items-start gap-6 lg:grid-cols-5">
      <Example
        label={
          <>
            Hover these: <Token>bg-subtle</Token>
          </>
        }
      >
        <HoverStates />
      </Example>
      <Example
        label={
          <>
            Selected, pressed: <Token>bg-muted</Token>
          </>
        }
      >
        <SelectedStates />
      </Example>
      <Example
        label={
          <>
            Focus: <Token>FOCUS_RING</Token>
          </>
        }
      >
        <FocusState />
      </Example>
      <Example label="Disabled: 50%">
        <DisabledStates />
      </Example>
      <Example label="Pending: spinner, same label">
        <PendingStates />
      </Example>
    </div>
  )
}

function ViewFailed() {
  return (
    <Empty variant="bordered">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <WarningIcon />
        </EmptyMedia>
        <EmptyTitle>Couldn't load history</EmptyTitle>
        <EmptyDescription>The engine did not answer.</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={noop}>
          Try again
        </Button>
      </EmptyContent>
    </Empty>
  )
}

function InsideView() {
  return (
    <div className="flex flex-col gap-3">
      <Alert variant="destructive">
        <WarningIcon />
        <AlertDescription>Couldn't load this change: the file is missing.</AlertDescription>
      </Alert>
      <Button
        variant="outline"
        className="w-fit"
        onClick={() =>
          toast({
            title: "Couldn't sync HubSpot CRM",
            type: 'error',
            description: 'The token expired. Sign in again.',
          })
        }
      >
        Fail an action: a toast
      </Button>
    </div>
  )
}

function InsidePanel() {
  return (
    <Panel>
      <PanelHeader>
        <span className="text-xs font-medium">Streams</span>
      </PanelHeader>
      <PanelNotice tone="warning" icon={<WarningIcon />}>
        1 stream is behind its schedule.
      </PanelNotice>
      <div className="flex flex-col gap-0.5 p-1">
        <ItemButton size="list">deals</ItemButton>
        <ItemButton size="list">contacts</ItemButton>
      </div>
    </Panel>
  )
}

function LoadingShape() {
  return (
    <div className="flex flex-col gap-3" aria-busy aria-label="Loading sources">
      <Skeleton className="h-4 w-20 rounded-sm" />
      <Skeleton className="h-28" />
    </div>
  )
}

export function FeedbackDemo() {
  return (
    <div className="grid grid-cols-2 items-start gap-6 lg:grid-cols-4">
      <Example
        label={
          <>
            A view failed to load: <Token>Empty</Token>
          </>
        }
      >
        <ViewFailed />
      </Example>
      <Example
        label={
          <>
            Inside a loaded view: <Token>Alert</Token>
          </>
        }
      >
        <InsideView />
      </Example>
      <Example
        label={
          <>
            Inside a panel: <Token>PanelNotice</Token>
          </>
        }
      >
        <InsidePanel />
      </Example>
      <Example
        label={
          <>
            Loading: <Token>Skeleton</Token>
          </>
        }
      >
        <LoadingShape />
      </Example>
    </div>
  )
}
