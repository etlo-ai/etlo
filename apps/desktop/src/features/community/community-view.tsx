import { useDeferredValue, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CloudOffIcon, SearchXIcon } from 'lucide-react'
import { CommunityIcon } from '~/components/icons'
import { PageBody } from '~/components/page-body'
import { SearchField } from '~/components/search-field'
import { Section } from '~/components/section'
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
import { PageHeader, PageHeaderLeading, PageHeaderTitle } from '~/components/ui/page-header'
import { Skeleton } from '~/components/ui/skeleton'
import { browseConnectors } from '~/features/data/sources/connector-browse'
import { SKELETON_DELAY_MS } from '~/features/dashboard/use-dashboard-switch'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type CommunityConnectorDetail, type CommunityEntry } from '~/lib/engine'
import { timeAgo } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'
import { useQuickAddFromCommunity } from './add-from-community'
import {
  communityTileStatus,
  createCommunityFilterStore,
  createCommunitySelectionStore,
  featuredConnectors,
  groupCommunityConnectors,
  installedByCommunityId,
} from './community-browse-store'
import { CommunityConnectorPage } from './community-connector-page'
import { CommunityRow, CommunityRowSkeleton } from './community-row'
import { FeaturedSpotlight, FeaturedSpotlightSkeleton } from './featured-spotlight'

type ConnectorActions = (connector: CommunityConnectorDetail) => ReactNode

const ROW_GRID = '-mx-3 grid gap-x-4 gap-y-0.5 pt-1 sm:grid-cols-2'
const SKELETON_ROWS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']

function CommunityBrowser({
  connectors,
  visible,
  search,
  onClearSearch,
  onOpen,
  actions,
}: {
  connectors: readonly CommunityEntry[]
  visible: readonly CommunityEntry[]
  search: string
  onClearSearch: () => void
  onOpen: (id: string) => void
  actions: ConnectorActions
}) {
  const installedList = useQuery({
    queryKey: queryKeys.connectors,
    queryFn: client.connectors.list,
  })
  const installed = installedList.data ? installedByCommunityId(installedList.data) : null
  const quickAdd = useQuickAddFromCommunity(onOpen)
  const spotlight = featuredConnectors(connectors)
  const groups = groupCommunityConnectors(visible)
  const searching = search.trim().length > 0
  const statusOf = (connector: CommunityEntry) =>
    installed ? communityTileStatus(connector, installed.get(connector.id)) : null

  if (groups.length === 0) {
    return (
      <ListingNotice
        icon={<SearchXIcon />}
        title="No matching connectors"
        description={`No connector matches “${search.trim()}”.`}
        action="Clear search"
        onAction={onClearSearch}
      />
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-12">
      {!searching && spotlight.length >= 2 && (
        <FeaturedSpotlight connectors={spotlight} statusOf={statusOf} onOpen={onOpen} actions={actions} />
      )}
      <div className="flex flex-col gap-8">
        {groups.map((group) => (
          <Section
            key={group.key}
            title={group.label}
            count={group.connectors.length}
            description={group.subtitle}
          >
            <div className={ROW_GRID}>
              {group.connectors.map((connector) => (
                <CommunityRow
                  key={connector.id}
                  connector={connector}
                  status={statusOf(connector)}
                  adding={quickAdd.loadingId === connector.id}
                  onOpen={() => onOpen(connector.id)}
                  onQuickAdd={() => void quickAdd.trigger(connector.id)}
                />
              ))}
            </div>
          </Section>
        ))}
      </div>
      {quickAdd.modal}
    </div>
  )
}

function ListingSkeleton() {
  const show = useDelayedFlag(true, SKELETON_DELAY_MS)
  if (!show) return null
  return (
    <div className="flex min-w-0 flex-col gap-12">
      <FeaturedSpotlightSkeleton />
      <div aria-hidden className="flex flex-col gap-3">
        <Skeleton className="h-5 w-28 rounded-sm" />
        <div className={ROW_GRID}>
          {SKELETON_ROWS.map((row) => (
            <CommunityRowSkeleton key={row} />
          ))}
        </div>
      </div>
    </div>
  )
}

function ListingNotice({
  icon,
  title,
  description,
  action,
  onAction,
}: {
  icon: ReactNode
  title: string
  description: string
  action: string
  onAction: () => void
}) {
  return (
    <Empty variant="bordered" className="py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={onAction}>
          {action}
        </Button>
      </EmptyContent>
    </Empty>
  )
}

function CommunityListing({ onOpen, actions }: { onOpen: (id: string) => void; actions: ConnectorActions }) {
  const listing = useQuery({
    queryKey: queryKeys.community.list,
    queryFn: client.community.list,
    staleTime: 0,
  })
  const filter = useLocalStore(createCommunityFilterStore)
  const { search } = useStore(filter)
  const deferredSearch = useDeferredValue(search)
  const connectors = listing.data?.connectors ?? []
  const visible = browseConnectors(connectors, { search: deferredSearch, category: null }).connectors
  const first = visible[0]
  const retry = () => void listing.refetch()

  function body() {
    if (listing.error) {
      return (
        <ListingNotice
          icon={<CloudOffIcon />}
          title="The community couldn't be read"
          description={listing.error.message}
          action="Try again"
          onAction={retry}
        />
      )
    }
    if (!listing.data) return <ListingSkeleton />
    if (connectors.length === 0) {
      return (
        <ListingNotice
          icon={<CommunityIcon />}
          title="Nothing published yet"
          description="The community holds no connectors so far."
          action="Refresh"
          onAction={retry}
        />
      )
    }
    return (
      <>
        {listing.data.stale && (
          <Alert variant="muted">
            <CloudOffIcon />
            <AlertDescription>
              The community couldn't be reached. Showing the list last refreshed{' '}
              {timeAgo(listing.data.refreshedAt)}.
            </AlertDescription>
          </Alert>
        )}
        <CommunityBrowser
          connectors={connectors}
          visible={visible}
          search={search}
          onClearSearch={() => filter.setSearch('')}
          onOpen={onOpen}
          actions={actions}
        />
      </>
    )
  }

  return (
    <>
      <PageHeader width="wide">
        <PageHeaderLeading>
          <PageHeaderTitle>Community</PageHeaderTitle>
        </PageHeaderLeading>
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
        <PageBody className="pb-12">
          <SearchField
            aria-label="Search the community"
            placeholder="Search connectors…"
            value={search}
            onValueChange={filter.setSearch}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || !first) return
              event.preventDefault()
              onOpen(first.id)
            }}
          />
          {body()}
        </PageBody>
      </div>
    </>
  )
}

export function CommunityView({ actions }: { actions: ConnectorActions }) {
  const selection = useLocalStore(createCommunitySelectionStore)
  const opened = useStore(selection)
  return (
    <div className="flex h-full min-h-0 flex-col">
      {opened !== null && (
        <CommunityConnectorPage key={opened} id={opened} onBack={selection.close} actions={actions} />
      )}
      <div hidden={opened !== null} className={opened !== null ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
        <CommunityListing onOpen={selection.open} actions={actions} />
      </div>
    </div>
  )
}
