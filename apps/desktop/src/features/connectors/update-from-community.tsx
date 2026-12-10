import { useMutation, useQueryClient } from '@tanstack/react-query'
import { CircleArrowUpIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { undoToast } from '~/features/dashboard/saved-dashboard'
import { client, type ConnectorSummary } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'

export function UpdateFromCommunityButton({
  id,
  communityId,
  name,
  targetVersion,
  variant = 'outline',
  compact = false,
}: {
  id: string
  communityId?: string
  name: string
  targetVersion: string
  variant?: 'default' | 'outline'
  compact?: boolean
}) {
  const queryClient = useQueryClient()
  const update = useMutation({
    mutationFn: () => client.connectors.updateFromCommunity(id),
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectors })
      void queryClient.invalidateQueries({ queryKey: queryKeys.connector.one(id) })
      void queryClient.invalidateQueries({
        queryKey: communityId ? queryKeys.community.one(communityId) : queryKeys.community.all,
      })
      undoToast(`Updated ${name} to v${updated.version}`, updated.commit, 'Update undone')
    },
    onError: (error) => reportError(error, `update ${name}`),
  })
  if (compact) {
    return (
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Update ${name} to v${targetVersion}`}
        tooltip={`Update to v${targetVersion}`}
        pending={update.isPending}
        onClick={() => update.mutate()}
      >
        <CircleArrowUpIcon />
      </Button>
    )
  }
  return (
    <Button variant={variant} pending={update.isPending} onClick={() => update.mutate()}>
      Update to v{targetVersion}
    </Button>
  )
}

export function UpdateFromCommunity({ connector }: { connector: ConnectorSummary }) {
  if (!connector.newerVersion || connector.editedFromCommunity) return null
  return (
    <UpdateFromCommunityButton
      id={connector.id}
      communityId={connector.addedFrom?.connector}
      name={connector.name}
      targetVersion={connector.newerVersion}
    />
  )
}
