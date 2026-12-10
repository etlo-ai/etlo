import { useQuery } from '@tanstack/react-query'
import { GlobeIcon } from 'lucide-react'
import { AgentIcon } from '~/components/agent-icon'
import { ConnectorIcon } from '~/components/connector-icon'
import { GroupLabel } from '~/components/group-label'
import { PageBody } from '~/components/page-body'
import { SearchField } from '~/components/search-field'
import { Section } from '~/components/section'
import { Status } from '~/components/status'
import { Button } from '~/components/ui/button'
import { Card, CardContent, CardTitle } from '~/components/ui/card'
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
import { Skeleton } from '~/components/ui/skeleton'
import { BuildConnectorArt } from '~/features/connectors/build-connector-art'
import { ConnectorInspector } from '~/features/connectors/connector-inspector'
import {
  createConnectorsWorkbenchStore,
  formatConnectorHosts,
} from '~/features/connectors/connectors-workbench-store'
import { BUILD_CONNECTOR_REQUEST } from '~/features/data/sources/agent-entries'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type ConnectorSummary } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

function BuildConnectorButton({
  variant = 'default',
  onStartInNewChat,
}: {
  variant?: 'default' | 'outline'
  onStartInNewChat: (request: string) => void
}) {
  return (
    <Button variant={variant} onClick={() => onStartInNewChat(BUILD_CONNECTOR_REQUEST)}>
      <AgentIcon data-icon="inline-start" />
      Build a connector
    </Button>
  )
}

function BuiltInConnectorCard({ connector }: { connector: ConnectorSummary }) {
  const host = formatConnectorHosts(connector.hosts)
  return (
    <Card>
      <CardContent className="flex items-center gap-3">
        <ConnectorIcon connector={connector} />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="flex items-baseline gap-1.5">
            <CardTitle className="truncate">{connector.name}</CardTitle>
            {connector.version && (
              <span className="text-muted-foreground shrink-0 font-mono text-xs">v{connector.version}</span>
            )}
          </span>
          <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
            <GlobeIcon className="size-3 shrink-0" />
            <span className={cn('truncate', host.mono && 'font-mono')}>{host.text}</span>
          </span>
        </div>
      </CardContent>
    </Card>
  )
}

function EmptyConnectorsBody({
  builtin,
  onStartInNewChat,
}: {
  builtin: readonly ConnectorSummary[]
  onStartInNewChat: (request: string) => void
}) {
  return (
    <PageBody className="gap-8">
      <Section
        title="Your connectors"
        count={0}
        description={
          <>
            Declarative specs in <code className="font-mono">connectors/</code>, written here or added from
            the community
          </>
        }
      >
        <Empty variant="bordered" className="py-12">
          <EmptyHeader>
            <EmptyMedia>
              <BuildConnectorArt />
            </EmptyMedia>
            <EmptyTitle>No custom connectors yet</EmptyTitle>
            <EmptyDescription>
              Describe any REST API or site and Etlo will author a sandboxed declarative spec in{' '}
              <code className="font-mono">connectors/</code>.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <BuildConnectorButton onStartInNewChat={onStartInNewChat} />
          </EmptyContent>
        </Empty>
      </Section>

      <Section title="Built-in" count={builtin.length}>
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {builtin.map((connector) => (
            <BuiltInConnectorCard key={connector.id} connector={connector} />
          ))}
        </div>
      </Section>
    </PageBody>
  )
}

function RailGroup({
  title,
  connectors,
  selectedId,
  onSelect,
}: {
  title: string
  connectors: readonly ConnectorSummary[]
  selectedId: string | undefined
  onSelect: (id: string) => void
}) {
  if (connectors.length === 0) return null
  return (
    <div className="flex flex-col gap-1">
      <GroupLabel count={connectors.length} className="px-2 pt-2 pb-1">
        {title}
      </GroupLabel>
      <div className="flex flex-col gap-0.5">
        {connectors.map((connector) => (
          <ItemButton
            key={connector.id}
            size="row"
            selected={connector.id === selectedId}
            onClick={() => onSelect(connector.id)}
          >
            <ConnectorIcon connector={connector} size={20} />
            <span className="min-w-0 flex-1 truncate">{connector.name}</span>
            <RailStatus connector={connector} />
          </ItemButton>
        ))}
      </div>
    </div>
  )
}

function RailStatus({ connector }: { connector: ConnectorSummary }) {
  if (connector.errors.length > 0) return <Status tone="error" label="Error" />
  if (connector.newerVersion && !connector.editedFromCommunity) return <Status tone="info" label="Update" />
  return null
}

function filterConnectors(connectors: readonly ConnectorSummary[], search: string) {
  const q = search.trim().toLowerCase()
  if (q === '') return connectors
  return connectors.filter((c) => c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q))
}

function ConnectorsSkeleton() {
  return (
    <PageBody className="gap-8">
      <div aria-hidden className="flex flex-col gap-3">
        <Skeleton className="h-5 w-36 rounded-sm" />
        <Skeleton className="h-72" />
      </div>
      <div aria-hidden className="flex flex-col gap-3">
        <Skeleton className="h-5 w-24 rounded-sm" />
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </div>
      </div>
    </PageBody>
  )
}

export function ConnectorsView({
  onStartInNewChat,
  onBrowseCommunity,
}: {
  onStartInNewChat: (request: string) => void
  onBrowseCommunity?: () => void
}) {
  const connectors = useQuery({ queryKey: queryKeys.connectors, queryFn: client.connectors.list })
  const store = useLocalStore(createConnectorsWorkbenchStore)
  const state = useStore(store)
  const all = connectors.data ?? []
  const project = all.filter((c) => c.origin === 'project')
  const builtin = all.filter((c) => c.origin === 'builtin')

  const filteredProject = filterConnectors(project, state.search)
  const filteredBuiltin = filterConnectors(builtin, state.search)
  const visible = [...filteredProject, ...filteredBuiltin]
  const selected = visible.find((c) => c.id === state.selectedId) ?? visible[0] ?? all[0]
  const showSearch = all.length >= 6
  const populated = project.length > 0

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader width={populated ? 'full' : 'wide'}>
        <PageHeaderLeading>
          <PageHeaderTitle>Connectors</PageHeaderTitle>
        </PageHeaderLeading>
        {populated && (
          <PageHeaderActions>
            <BuildConnectorButton onStartInNewChat={onStartInNewChat} />
          </PageHeaderActions>
        )}
        {connectors.data && !populated && onBrowseCommunity && (
          <PageHeaderActions>
            <Button variant="outline" onClick={onBrowseCommunity}>
              Browse community
            </Button>
          </PageHeaderActions>
        )}
      </PageHeader>

      {!connectors.data ? (
        <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
          <ConnectorsSkeleton />
        </div>
      ) : !populated ? (
        <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
          <EmptyConnectorsBody builtin={builtin} onStartInNewChat={onStartInNewChat} />
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[16rem_minmax(0,1fr)]">
          <aside className="border-divider flex min-h-0 flex-col gap-2 overflow-y-auto border-b px-4 py-3 md:border-r md:border-b-0">
            {showSearch && (
              <SearchField
                className="w-full"
                aria-label="Filter connectors"
                placeholder="Search connectors…"
                value={state.search}
                onValueChange={store.setSearch}
              />
            )}
            <RailGroup
              title="Your connectors"
              connectors={filteredProject}
              selectedId={selected?.id}
              onSelect={store.select}
            />
            <RailGroup
              title="Built-in"
              connectors={filteredBuiltin}
              selectedId={selected?.id}
              onSelect={store.select}
            />
          </aside>

          {selected && (
            <ConnectorInspector
              key={selected.id}
              connector={selected}
              tab={state.tab}
              onTabChange={store.setTab}
              onStartInNewChat={onStartInNewChat}
            />
          )}
        </div>
      )}
    </div>
  )
}
