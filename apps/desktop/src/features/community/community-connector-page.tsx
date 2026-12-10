import { communitySlugOf } from '@etlo/connector-sdk/community-id'
import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CloudOffIcon } from 'lucide-react'
import { BackButton } from '~/components/back-button'
import { PageBody } from '~/components/page-body'
import { PageTitle } from '~/components/page-title'
import { Section } from '~/components/section'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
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
import { PageHeader, PageHeaderLeading } from '~/components/ui/page-header'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { Skeleton } from '~/components/ui/skeleton'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type CommunityConnectorDetail } from '~/lib/engine'
import { plural, timeAgo } from '~/lib/format'
import { useKeymap } from '~/lib/keymap'
import { queryKeys } from '~/lib/query-keys'
import { CommunityIcon } from './community-icon'
import {
  buildPreviewTables,
  createCommunityTablesStore,
  formatColumnType,
  resolveActiveTable,
} from './community-tables-store'

type Stream = CommunityConnectorDetail['streams'][number]

interface CommunityConnectorPageProps {
  id: string
  onBack: () => void
  actions: (connector: CommunityConnectorDetail) => ReactNode
}

export function CommunityConnectorPage({ id, onBack, actions }: CommunityConnectorPageProps) {
  const detail = useQuery({
    queryKey: queryKeys.community.one(id),
    queryFn: () => client.community.get(id),
  })
  const connector = detail.data

  useKeymap('view', (event, { typing, popupOpen }) => {
    if (typing || popupOpen) return false
    const isBackChord = (event.metaKey || event.ctrlKey) && !event.altKey && event.key === '['
    if (!isBackChord) return false
    onBack()
    return true
  })

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader width="wide">
        <PageHeaderLeading hasBack>
          <BackButton labelled to="Community" onClick={onBack} />
        </PageHeaderLeading>
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
        <PageBody className="pb-12">
          {connector ? (
            <Loaded connector={connector} actions={actions} />
          ) : (
            <Pending id={id} error={detail.error} onRetry={() => void detail.refetch()} />
          )}
        </PageBody>
      </div>
    </div>
  )
}

function TitleBlock({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div className="mb-6 flex min-w-0 items-start gap-4">
      <CommunityIcon id={id} size={48} />
      <div className="flex min-w-0 flex-1 flex-col gap-3">{children}</div>
    </div>
  )
}

function Pending({ id, error, onRetry }: { id: string; error: Error | null; onRetry: () => void }) {
  if (error) {
    return (
      <Empty variant="bordered" className="py-12">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <CloudOffIcon />
          </EmptyMedia>
          <EmptyTitle>This connector couldn't be read</EmptyTitle>
          <EmptyDescription>{error.message}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" onClick={onRetry}>
            Try again
          </Button>
        </EmptyContent>
      </Empty>
    )
  }
  return (
    <>
      <TitleBlock id={id}>
        <PageTitle
          eyebrow={<Skeleton className="h-4 w-36 rounded-sm" />}
          description={<Skeleton className="mt-1 h-4 w-80 max-w-full rounded-sm" />}
        >
          {id}
        </PageTitle>
        <div aria-hidden className="flex h-4 items-center">
          <Skeleton className="h-3 w-64 max-w-full rounded-sm" />
        </div>
      </TitleBlock>
      <div aria-hidden className="flex flex-col gap-3">
        <Skeleton className="h-5 w-28 rounded-sm" />
        <Skeleton className="h-72" />
      </div>
    </>
  )
}

function Loaded({
  connector,
  actions,
}: {
  connector: CommunityConnectorDetail
  actions: CommunityConnectorPageProps['actions']
}) {
  return (
    <>
      <Header connector={connector} actions={actions} />
      {connector.problems.length > 0 ? (
        <Alert variant="destructive">
          <AlertDescription>
            This connector can't be read by this version of Etlo: {connector.problems.join('; ')}
          </AlertDescription>
        </Alert>
      ) : (
        <PreviewTables connectorId={communitySlugOf(connector.id)} streams={connector.streams} />
      )}
    </>
  )
}

function Dot() {
  return (
    <span aria-hidden className="text-faint-foreground">
      ·
    </span>
  )
}

function Header({
  connector,
  actions,
}: {
  connector: CommunityConnectorDetail
  actions: CommunityConnectorPageProps['actions']
}) {
  const credentials = connector.configFields.filter((field) => field.type === 'secret')
  const authSummary =
    connector.transport === 'browser'
      ? 'Desktop browser'
      : credentials.length > 0
        ? `Signs in with ${credentials.map((field) => field.label).join(', ')}`
        : 'No API key'
  const permissions = [...new Set(connector.setup?.steps.flatMap((step) => step.permissions ?? []) ?? [])]

  return (
    <TitleBlock id={connector.id}>
      <PageTitle
        eyebrow={
          <>
            <span className="font-mono">{connector.id}</span>
            <Dot />
            <span className="font-mono">v{connector.version}</span>
          </>
        }
        description={connector.description}
        actions={actions(connector)}
      >
        {connector.name}
      </PageTitle>
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
        <span>{authSummary}</span>
        {connector.hosts.length > 0 && (
          <>
            <Dot />
            <span className="font-mono">{connector.hosts.join(', ')}</span>
          </>
        )}
        <Dot />
        <span>published {timeAgo(connector.publishedAt, undefined, 'narrow')}</span>
      </div>
      {permissions.length > 0 && (
        <ul className="flex flex-wrap items-center gap-1" aria-label="Permissions">
          {permissions.map((permission) => (
            <li key={permission}>
              <Badge variant="outline">{permission}</Badge>
            </li>
          ))}
        </ul>
      )}
    </TitleBlock>
  )
}

function PreviewTables({ connectorId, streams }: { connectorId: string; streams: Stream[] }) {
  const store = useLocalStore(createCommunityTablesStore)
  const selectedName = useStore(store)
  const tables = buildPreviewTables(streams)
  const active = resolveActiveTable(tables, selectedName)

  if (!active) return null

  return (
    <Section title="Preview tables" count={tables.length}>
      <Panel className="grid md:grid-cols-[13.5rem_minmax(0,1fr)]">
        <nav
          aria-label="Connector tables"
          className="border-divider flex flex-row gap-0.5 overflow-x-auto border-b p-2 md:h-72 md:flex-col md:overflow-y-auto md:border-r md:border-b-0"
        >
          {tables.map((table) => {
            const isSelected = table.name === active.name
            return (
              <ItemButton
                key={table.name}
                size="row"
                selected={isSelected}
                aria-current={isSelected ? 'true' : undefined}
                onClick={() => store.select(table.name)}
                className="shrink-0 justify-between"
              >
                <span className={cn('truncate', table.isChild && 'ps-3')}>{table.name}</span>
                <span className="text-muted-foreground shrink-0 text-2xs tabular-nums">
                  {table.columns.length}
                </span>
              </ItemButton>
            )
          })}
        </nav>

        <div className="flex min-w-0 flex-col md:h-72">
          <PanelHeader className="justify-between">
            <div className="flex min-w-0 items-baseline gap-2">
              <span className="truncate text-xs font-medium">
                {connectorId}.{active.name}
              </span>
              <span className="text-muted-foreground shrink-0 text-xs">{active.syncLabel}</span>
            </div>
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
              {plural(active.columns.length, 'column')}
            </span>
          </PanelHeader>

          <div className="divide-divider min-h-0 flex-1 divide-y overflow-y-auto">
            {active.columns.map((column) => (
              <div key={column.name} className="flex items-start justify-between gap-4 px-4 py-2 text-xs">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate">{column.name}</span>
                    {column.role && (
                      <Badge variant="outline" mono>
                        {column.role}
                      </Badge>
                    )}
                  </div>
                  {column.description && <span className="text-muted-foreground">{column.description}</span>}
                </div>
                <span className="text-muted-foreground shrink-0 font-mono">
                  {formatColumnType(column.type)}
                </span>
              </div>
            ))}
          </div>

          {active.footer && (
            <PanelFooter className="text-muted-foreground text-xs">{active.footer}</PanelFooter>
          )}
        </div>
      </Panel>
    </Section>
  )
}
