import { ErrorIcon } from '~/components/icons'
import { useMutation, useQuery } from '@tanstack/react-query'

import { ConfirmDeleteDialog } from '~/components/confirm-delete-dialog'
import { Alert, AlertDescription } from '~/components/ui/alert'
import {
  deleteErrorMove,
  readersChanged,
  type DeleteErrorMove,
} from '~/features/data/sources/delete-source-error'
import { deletionLeftToast } from '~/features/data/sources/left-behind'
import { showLeftBehind } from '~/features/data/sources/left-behind-notice'
import { client, type Overview, type Reader, type SourceOverview } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'

function ReaderList({
  readers,
  dashboards,
}: {
  readers: Reader[] | undefined
  dashboards: Overview['dashboards']
}) {
  if (!readers) return <p className="text-muted-foreground text-ui">Checking what reads this source…</p>
  if (readers.length === 0) {
    return <p className="text-muted-foreground text-ui">No models or dashboards read this source.</p>
  }
  return (
    <div className="flex flex-col gap-1.5 text-ui">
      <span>These read its tables and will show errors until you update them:</span>
      <ul className="flex flex-col gap-1">
        {readers.map((reader) => {
          const title =
            reader.kind === 'dashboard'
              ? dashboards.find((dashboard) => dashboard.id === reader.id)?.title
              : undefined
          return (
            <li key={`${reader.kind} ${reader.id}`} className="flex items-baseline gap-1.5">
              <span className="text-muted-foreground text-xs">{reader.kind}</span>
              {title ? (
                <span className="truncate text-xs">{title}</span>
              ) : (
                <span className="truncate font-mono text-xs">{reader.id}</span>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

export function DeleteSourceDialog({
  source,
  dashboards,
  open,
  onOpenChange,
  onDeleted,
}: {
  source: SourceOverview
  dashboards: Overview['dashboards']
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeleted: () => void
}) {
  const readers = useQuery({
    queryKey: queryKeys.sourceReaders(source.id),
    queryFn: () => client.sources.readers(source.id),
    enabled: open,
    staleTime: 0,
  })
  const errorMoves: Record<DeleteErrorMove, (error: Error) => void> = {
    'fetch-readers-again': () => void readers.refetch(),
    report: (error) => reportError(error, 'delete the source'),
  }
  const remove = useMutation({
    mutationFn: (shown: Reader[]) => client.sources.delete(source.id, shown),
    onSuccess: ({ left }) => {
      const told = deletionLeftToast(source.name, left)
      if (told) showLeftBehind(told)
      onOpenChange(false)
      onDeleted()
    },
    onError: (error) => errorMoves[deleteErrorMove(error)](error),
  })
  const changed = readersChanged(remove.error)
  const shown = readers.isFetching ? undefined : readers.data
  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={onOpenChange}
      onExited={() => remove.reset()}
      title={`Delete ${source.name}?`}
      description={
        <>
          This removes the source, its local tables ({source.id}.*) and its saved credentials. Undo restores
          only its settings: its data has to sync again and its credentials have to be entered again.
        </>
      }
      action="Delete source"
      pending={readers.isFetching || remove.isPending}
      disabled={!shown}
      onConfirm={() => shown && remove.mutate(shown)}
    >
      {changed && (
        <Alert variant="destructive">
          <ErrorIcon />
          <AlertDescription>{changed.message}</AlertDescription>
        </Alert>
      )}
      {readers.isError ? (
        <Alert variant="destructive">
          <ErrorIcon />
          <AlertDescription>Couldn't check what reads this source: {readers.error.message}</AlertDescription>
        </Alert>
      ) : (
        <ReaderList readers={shown} dashboards={dashboards} />
      )}
    </ConfirmDeleteDialog>
  )
}
