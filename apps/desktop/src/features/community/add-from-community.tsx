import { useQueryClient } from '@tanstack/react-query'
import { PlusIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { Dialog, DialogContent } from '~/components/ui/dialog'
import { UpdateFromCommunityButton } from '~/features/connectors/update-from-community'
import { SOURCE_DIALOG_CLASS, SourceForm, useSourceDialog } from '~/features/data/sources/add-source-dialog'
import { dialogOpen } from '~/features/data/sources/source-form-reducer'
import { useLocalStore, useSelector, useStore } from '~/lib/effect-store'
import { client, type CommunityConnectorDetail } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { createCommunityQuickAddStore, hasCommunityUpdate } from './community-browse-store'
import { CommunityStatus } from './community-status'

type Held = NonNullable<CommunityConnectorDetail['held']>

function HeldAction({ connector, held }: { connector: CommunityConnectorDetail; held: Held }) {
  if (hasCommunityUpdate(connector)) {
    return (
      <UpdateFromCommunityButton
        id={held.localId}
        communityId={connector.id}
        name={connector.name}
        targetVersion={connector.version}
        variant="default"
      />
    )
  }
  if (held.edited) {
    return <CommunityStatus standing="edited" title={`Modified in this project (${held.localId})`} />
  }
  return <CommunityStatus standing="added" />
}

export function useQuickAddFromCommunity(onFallback: (id: string) => void) {
  const queryClient = useQueryClient()
  const loading = useLocalStore(createCommunityQuickAddStore)
  const loadingId = useStore(loading)
  const dialog = useSourceDialog((id, input) => client.community.add(id, input))
  const { dispatch } = dialog.store
  const open = useSelector(dialog.store, dialogOpen)

  async function trigger(id: string) {
    if (loading.getSnapshot() === id) return
    loading.start(id)
    const detail = await queryClient
      .fetchQuery({
        queryKey: queryKeys.community.one(id),
        queryFn: () => client.community.get(id),
      })
      .catch(() => null)
    loading.finish(id)
    if (!detail || detail.held || detail.problems.length > 0) {
      onFallback(id)
      return
    }
    dispatch({ type: 'dialog-opened', connector: detail })
  }

  const modal = (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) dispatch({ type: 'closed' })
      }}
    >
      <DialogContent className={SOURCE_DIALOG_CLASS}>
        <SourceForm dialog={dialog} />
      </DialogContent>
    </Dialog>
  )

  return { loadingId, trigger, modal }
}

export function AddFromCommunity({ connector }: { connector: CommunityConnectorDetail }) {
  const dialog = useSourceDialog((id, input) => client.community.add(id, input))
  const { dispatch } = dialog.store
  const open = useSelector(dialog.store, dialogOpen)
  if (connector.problems.length > 0) return null
  if (connector.held) return <HeldAction connector={connector} held={connector.held} />
  return (
    <>
      <Button onClick={() => dispatch({ type: 'dialog-opened', connector })}>
        <PlusIcon data-icon="inline-start" />
        Add source
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => dispatch(next ? { type: 'dialog-opened', connector } : { type: 'closed' })}
      >
        <DialogContent className={SOURCE_DIALOG_CLASS}>
          <SourceForm dialog={dialog} />
        </DialogContent>
      </Dialog>
    </>
  )
}
