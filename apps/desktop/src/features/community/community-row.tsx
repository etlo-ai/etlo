import { communityAuthorOf, DEFAULT_COMMUNITY_AUTHOR } from '@etlo/connector-sdk/community-id'
import { useQueryClient } from '@tanstack/react-query'
import { PlusIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { ItemButton, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '~/components/ui/item'
import { Skeleton } from '~/components/ui/skeleton'
import { UpdateFromCommunityButton } from '~/features/connectors/update-from-community'
import { client, type CommunityEntry } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import type { TileStatus } from './community-browse-store'
import { CommunityIcon } from './community-icon'
import { CommunityStatus } from './community-status'

interface CommunityRowProps {
  connector: CommunityEntry
  status: TileStatus | null
  adding: boolean
  onOpen: () => void
  onQuickAdd: () => void
}

function rowAction({ connector, status, adding, onQuickAdd }: CommunityRowProps) {
  if (status?.kind === 'available') {
    return (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Add ${connector.name}`}
        tooltip="Add source"
        pending={adding}
        onClick={onQuickAdd}
      >
        <PlusIcon />
      </Button>
    )
  }
  if (status?.kind === 'update') {
    return (
      <UpdateFromCommunityButton
        id={status.localId}
        communityId={connector.id}
        name={connector.name}
        targetVersion={status.version}
        compact
      />
    )
  }
  return null
}

export function CommunityRow(props: CommunityRowProps) {
  const { connector, status, onOpen } = props
  const queryClient = useQueryClient()
  const prefetchDetail = () =>
    void queryClient.prefetchQuery({
      queryKey: queryKeys.community.one(connector.id),
      queryFn: () => client.community.get(connector.id),
    })
  const author = communityAuthorOf(connector.id)
  const shownAuthor = author && author !== DEFAULT_COMMUNITY_AUTHOR ? author : null
  return (
    <ItemButton
      size="sm"
      className="flex-nowrap"
      trailing={rowAction(props)}
      onPointerEnter={prefetchDetail}
      onFocus={prefetchDetail}
      onClick={onOpen}
    >
      <ItemMedia className="self-center">
        <CommunityIcon id={connector.id} size={32} />
      </ItemMedia>
      <ItemContent>
        <ItemTitle className="items-baseline">
          <span className="truncate">{connector.name}</span>
          {shownAuthor && (
            <span className="text-muted-foreground shrink-0 text-xs font-normal">@{shownAuthor}</span>
          )}
        </ItemTitle>
        {connector.description && (
          <ItemDescription className="line-clamp-1">
            {connector.description.replace(/\.$/, '')}
          </ItemDescription>
        )}
      </ItemContent>
      {status && status.kind !== 'available' && <CommunityStatus standing={status.kind} />}
    </ItemButton>
  )
}

export function CommunityRowSkeleton() {
  return (
    <div className="flex items-center gap-3 px-3 py-2">
      <Skeleton className="size-8 shrink-0 rounded-md" />
      <div className="flex flex-1 flex-col gap-0.5">
        <div className="flex h-5 items-center">
          <Skeleton className="h-3.5 w-32 rounded-sm" />
        </div>
        <div className="flex h-4 items-center">
          <Skeleton className="h-3 w-48 rounded-sm" />
        </div>
      </div>
    </div>
  )
}
