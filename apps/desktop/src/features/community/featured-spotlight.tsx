import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { PlusIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { Card, CardTitle } from '~/components/ui/card'
import { Skeleton } from '~/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { CATEGORY_LABELS } from '~/lib/connector-display'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type CommunityConnectorDetail, type CommunityEntry } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { createCommunityFeaturedStore, hasCommunityUpdate, type TileStatus } from './community-browse-store'
import { CommunityIcon } from './community-icon'
import { CommunityStatus } from './community-status'
import { previewForConnector } from './featured-previews'

function FeaturedPreview({
  connector,
  detail,
}: {
  connector: CommunityEntry
  detail: CommunityConnectorDetail | undefined
}) {
  const preview = previewForConnector(connector, detail)

  return (
    <div className="bg-subtle border-divider relative hidden overflow-hidden border-l pt-6 pl-6 md:block">
      <div className="bg-background border-border flex h-full flex-col gap-3 rounded-tl-md border-t border-l p-4">
        <span className="text-xs font-medium">{preview.title}</span>

        <div className="border-divider flex items-end justify-between gap-4 border-b pb-3">
          <div className="flex min-w-0 flex-col">
            <span className="text-muted-foreground truncate text-xs">{preview.metricLabel}</span>
            <span className="font-heading text-2xl font-semibold tracking-[-0.01em] tabular-nums">
              {preview.metricValue}
            </span>
          </div>
          <div className="flex h-10 items-end gap-1.5" aria-hidden>
            {preview.bars.map((height, barIndex) => (
              <span
                key={barIndex}
                className="bg-border w-2.5 rounded-t-xs"
                style={{
                  height: `${height}%`,
                  backgroundColor: barIndex === preview.accentIndex ? preview.accent : undefined,
                }}
              />
            ))}
          </div>
        </div>

        <div className="flex min-h-14 flex-col gap-2">
          {preview.rows.map((row) => (
            <div key={row.label} className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate">{row.label}</span>
              <span className="text-muted-foreground shrink-0 font-mono tabular-nums">{row.value}</span>
            </div>
          ))}
          <div className="flex items-center justify-between" aria-hidden>
            <span className="bg-muted h-2 w-24 rounded-full" />
            <span className="bg-muted h-2 w-10 rounded-full" />
          </div>
        </div>
      </div>
    </div>
  )
}

const FEATURED_CARD = 'grid gap-0 py-0 md:min-h-54 md:grid-cols-[minmax(0,1.25fr)_minmax(0,0.85fr)]'
const FEATURED_BODY = 'grid min-w-0 grid-cols-[auto_minmax(0,1fr)] content-between gap-4 p-6'

function featuredCategoryLabel(connector: CommunityEntry) {
  if (connector.transport === 'browser') return 'Desktop browser'
  if (connector.category === 'open_data') return 'No API key'
  return connector.category ? CATEGORY_LABELS[connector.category] : 'Connector'
}

function FeaturedPrimaryAction({
  detail,
  status,
  actions,
}: {
  detail: CommunityConnectorDetail | undefined
  status: TileStatus | null
  actions: (connector: CommunityConnectorDetail) => ReactNode
}) {
  if (!detail) {
    if (status && (status.kind === 'added' || status.kind === 'edited')) return null
    return (
      <Button disabled>
        <PlusIcon data-icon="inline-start" />
        Add source
      </Button>
    )
  }
  if (detail.problems.length > 0) return null
  if (detail.held && !hasCommunityUpdate(detail)) return null
  return actions(detail)
}

export function FeaturedSpotlight({
  connectors,
  statusOf,
  onOpen,
  actions,
}: {
  connectors: readonly CommunityEntry[]
  statusOf: (connector: CommunityEntry) => TileStatus | null
  onOpen: (id: string) => void
  actions: (connector: CommunityConnectorDetail) => ReactNode
}) {
  const featured = useLocalStore(createCommunityFeaturedStore)
  const selectedIndex = useStore(featured)
  const index = selectedIndex < connectors.length ? selectedIndex : 0
  const active = connectors[index]
  const activeId = active?.id ?? ''
  const detail = useQuery({
    queryKey: queryKeys.community.one(activeId),
    queryFn: () => client.community.get(activeId),
    enabled: activeId !== '',
  })

  if (!active) return null
  const status = statusOf(active)

  return (
    <Card className={FEATURED_CARD}>
      <div className={FEATURED_BODY}>
        <CommunityIcon id={active.id} size={42} />
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-muted-foreground text-xs">{featuredCategoryLabel(active)}</span>
          <div className="flex min-w-0 items-center gap-2">
            <CardTitle className="truncate">{active.name}</CardTitle>
            {status && status.kind !== 'available' && <CommunityStatus standing={status.kind} />}
          </div>
          {active.description && (
            <p className="text-muted-foreground truncate text-ui">{active.description}</p>
          )}
        </div>

        <div className="col-start-2 flex min-w-0 flex-col gap-3">
          <div className="flex min-h-8 items-center gap-2">
            <FeaturedPrimaryAction detail={detail.data} status={status} actions={actions} />
            <Button variant="outline" onClick={() => onOpen(active.id)}>
              Details
            </Button>
          </div>

          <Tabs
            className="border-divider border-t pt-3"
            value={active.id}
            onValueChange={(next) => {
              const nextIndex = connectors.findIndex((candidate) => candidate.id === next)
              if (nextIndex !== -1) featured.select(nextIndex)
            }}
          >
            <TabsList variant="bar" size="sm" aria-label="Featured connectors">
              {connectors.map((candidate) => (
                <TabsTrigger key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
      </div>

      <FeaturedPreview connector={active} detail={detail.data} />
    </Card>
  )
}

export function FeaturedSpotlightSkeleton() {
  return (
    <Card aria-hidden className={FEATURED_CARD}>
      <div className={FEATURED_BODY}>
        <Skeleton className="size-10.5 rounded-md" />
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex h-4 items-center">
            <Skeleton className="h-3 w-20 rounded-sm" />
          </div>
          <div className="flex h-5 items-center">
            <Skeleton className="h-4 w-40 rounded-sm" />
          </div>
          <div className="flex h-5 items-center">
            <Skeleton className="h-3.5 w-72 max-w-full rounded-sm" />
          </div>
        </div>
        <div className="col-start-2 flex min-w-0 flex-col gap-3">
          <div className="flex min-h-8 items-center gap-2">
            <Skeleton className="h-7.5 w-28 rounded-md" />
            <Skeleton className="h-7.5 w-16 rounded-md" />
          </div>
          <div className="border-divider flex items-center border-t pt-3">
            <Skeleton className="h-7 w-64 max-w-full rounded-md" />
          </div>
        </div>
      </div>
      <div className="bg-subtle border-divider relative hidden overflow-hidden border-l pt-6 pl-6 md:block">
        <div className="bg-background border-border h-full rounded-tl-md border-t border-l" />
      </div>
    </Card>
  )
}
