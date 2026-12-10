import { PlusIcon, RefreshCwIcon, Trash2Icon } from 'lucide-react'
import { BackButton } from '~/components/back-button'
import { PageBody } from '~/components/page-body'
import { PageTitle } from '~/components/page-title'
import { SearchField } from '~/components/search-field'
import { Section } from '~/components/section'
import { Button } from '~/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '~/components/ui/card'
import { ItemButton } from '~/components/ui/item'
import {
  PageHeader,
  PageHeaderActions,
  PageHeaderLeading,
  PageHeaderTitle,
} from '~/components/ui/page-header'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { MODAL_SURFACE, POPUP_SURFACE } from '~/components/ui/surface'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { Example, PageFrame } from '~/features/specimen/specimen-furniture'
import { ModelPanel, Token } from '~/features/specimen/specimen-parts'
import { SAMPLE_MODELS } from '~/features/specimen/specimen-sample'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { cn } from '~/lib/cn'
import { createStore } from '~/lib/store'

const noop = () => undefined

function PageSurfaces() {
  return (
    <div className="flex flex-col gap-3">
      <Panel>
        <PanelHeader>
          <span className="text-xs font-medium">Sources</span>
        </PanelHeader>
        <div className="flex flex-col gap-0.5 p-1">
          <ItemButton size="list">HubSpot CRM</ItemButton>
          <ItemButton size="list">Stripe</ItemButton>
        </div>
      </Panel>
      <Card>
        <CardHeader>
          <CardTitle>Monthly revenue</CardTitle>
          <CardDescription>A card is a separate tile</CardDescription>
        </CardHeader>
        <CardContent>
          <span className="font-heading text-2xl font-semibold tracking-[-0.01em] tabular-nums">
            $184,300
          </span>
        </CardContent>
      </Card>
    </div>
  )
}

function PopupSurface() {
  return (
    <div className={cn(POPUP_SURFACE, 'flex flex-col gap-0.5 p-1')}>
      <ItemButton size="row">
        <RefreshCwIcon className="text-muted-foreground" />
        Sync now
      </ItemButton>
      <ItemButton size="row">
        <PlusIcon className="text-muted-foreground" />
        Add table
      </ItemButton>
      <ItemButton size="row">
        <Trash2Icon className="text-muted-foreground" />
        Delete source
      </ItemButton>
    </div>
  )
}

function ModalSurface() {
  return (
    <div className={cn(MODAL_SURFACE, 'flex flex-col gap-4 p-4')}>
      <div className="flex flex-col gap-1">
        <span className="font-heading text-sm font-medium">Delete HubSpot CRM?</span>
        <span className="text-muted-foreground text-ui text-pretty">
          Its 6 tables stay in the warehouse until the next cleanup.
        </span>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="outline">Cancel</Button>
        <Button variant="destructive">Delete source</Button>
      </div>
    </div>
  )
}

export function DepthDemo() {
  return (
    <div className="grid items-start gap-6 pb-6 lg:grid-cols-3">
      <Example
        label={
          <>
            On the page: <Token>Panel</Token> and <Token>Card</Token>
          </>
        }
      >
        <PageSurfaces />
      </Example>
      <Example
        label={
          <>
            A popup: <Token>POPUP_SURFACE</Token>
          </>
        }
      >
        <PopupSurface />
      </Example>
      <Example
        label={
          <>
            A modal: <Token>MODAL_SURFACE</Token>
          </>
        }
      >
        <ModalSurface />
      </Example>
    </div>
  )
}

type ListFilter = 'all' | 'attention'

const createListStore = () =>
  createStore({ filter: 'all' as ListFilter, search: '' }, (read, publish) => ({
    setFilter: (filter: ListFilter) => publish({ ...read(), filter }),
    setSearch: (search: string) => publish({ ...read(), search }),
  }))

function ListSkeletonFrame() {
  const list = useLocalStore(createListStore)
  const { filter, search } = useStore(list)
  const shown = SAMPLE_MODELS.filter(
    (model) =>
      (filter === 'all' || model.status.tone === 'warning' || model.status.tone === 'error') &&
      model.name.includes(search.trim().toLowerCase()),
  )
  return (
    <PageFrame>
      <PageHeader>
        <PageHeaderLeading>
          <PageHeaderTitle>Data</PageHeaderTitle>
        </PageHeaderLeading>
        <PageHeaderActions>
          <Button>
            <PlusIcon data-icon="inline-start" />
            Add source
          </Button>
        </PageHeaderActions>
      </PageHeader>
      <PageBody width="full">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs value={filter} onValueChange={(next) => list.setFilter(next as ListFilter)}>
            <TabsList variant="bar" aria-label="Models shown">
              <TabsTrigger value="all">All</TabsTrigger>
              <TabsTrigger value="attention">Needs attention</TabsTrigger>
            </TabsList>
          </Tabs>
          <SearchField
            value={search}
            onValueChange={list.setSearch}
            placeholder="Search models…"
            aria-label="Search models in the list skeleton"
            className="w-40"
          />
        </div>
        <Section title="Models" count={shown.length}>
          <ModelPanel models={shown} meta={false} />
        </Section>
      </PageBody>
    </PageFrame>
  )
}

function DocumentSkeletonFrame() {
  return (
    <PageFrame>
      <PageHeader>
        <PageHeaderLeading hasBack>
          <BackButton labelled to="Metrics" onClick={noop} />
        </PageHeaderLeading>
      </PageHeader>
      <PageBody width="full">
        <PageTitle
          description="Recognised revenue from active subscriptions, per calendar month."
          actions={<Button>Explore</Button>}
        >
          Monthly revenue
        </PageTitle>
        <Section title="Definition">
          <Card>
            <CardContent className="text-muted-foreground text-ui">
              Sum of <Token>invoices.amount</Token> where the subscription is active.
            </CardContent>
          </Card>
        </Section>
      </PageBody>
    </PageFrame>
  )
}

export function SkeletonDemo() {
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <Example label="A list or workbench view: bar, toolbar row, sections">
        <ListSkeletonFrame />
      </Example>
      <Example label="A document page: back in the bar, title, content">
        <DocumentSkeletonFrame />
      </Example>
    </div>
  )
}
