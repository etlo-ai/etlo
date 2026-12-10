import { ErrorIcon } from '~/components/icons'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { TrustScreen } from '~/components/trust-screen'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '~/components/ui/dialog'
import { Skeleton } from '~/components/ui/skeleton'
import { undoToast } from '~/features/dashboard/saved-dashboard'
import {
  deleteErrorMove,
  readersChanged,
  type DeleteErrorMove,
} from '~/features/data/sources/delete-source-error'
import { formatReaderLabel } from '~/features/metrics/metrics-model'
import type { DeleteMetricTarget } from '~/features/metrics/metrics-store'
import { client, type MetricDef, type Overview, type Reader } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'

function MetricReaderList({
  readers,
  dashboards,
  metrics,
}: {
  readers: Reader[] | undefined
  dashboards: Overview['dashboards']
  metrics: readonly MetricDef[]
}) {
  if (!readers) return <Skeleton aria-label="Checking what reads this metric" className="h-5 w-64" />
  if (readers.length === 0) {
    return <p className="text-muted-foreground text-ui">No derived metrics or dashboards read this metric.</p>
  }
  return (
    <div className="flex flex-col gap-2 text-ui">
      <p>Remove or update what reads this metric before deleting it:</p>
      <ul className="flex flex-col gap-1.5">
        {readers.map((reader) => {
          const formatted = formatReaderLabel(reader, dashboards, metrics)
          return (
            <li key={`${reader.kind}:${reader.id}`} className="flex items-center gap-2">
              <Badge variant="outline">{formatted.kindLabel}</Badge>
              <span className="truncate">{formatted.title}</span>
              {formatted.title !== formatted.id && (
                <span className="text-muted-foreground truncate font-mono text-xs">{formatted.id}</span>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function DeleteMetricDialogBody({
  target,
  dashboards,
  metrics,
  onClose,
  onDeleted,
}: {
  target: DeleteMetricTarget
  dashboards: Overview['dashboards']
  metrics: readonly MetricDef[]
  onClose: () => void
  onDeleted: (id: string) => void
}) {
  const queryClient = useQueryClient()
  const readers = useQuery({
    queryKey: queryKeys.metrics.readers(target.id),
    queryFn: () => client.metrics.readers(target.id),
    staleTime: 0,
  })
  const errorMoves: Record<DeleteErrorMove, (error: Error) => void> = {
    'fetch-readers-again': () => void readers.refetch(),
    report: (error) => reportError(error, 'delete the metric'),
  }
  const remove = useMutation({
    mutationFn: (id: string) => client.metrics.delete(id),
    onSuccess: ({ commit }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.metrics.all })
      void queryClient.invalidateQueries({ queryKey: queryKeys.history.all })
      onDeleted(target.id)
      onClose()
      undoToast(`Removed ${target.label}`, commit, `Put ${target.label} back`)
    },
    onError: (error) => errorMoves[deleteErrorMove(error)](error),
  })
  const changed = readersChanged(remove.error)
  const shown = readers.isFetching ? undefined : readers.data
  const blocked = shown === undefined || shown.length > 0

  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Delete {target.label}?</DialogTitle>
        <DialogDescription>
          This removes metrics/{target.id}.json from the project. You can undo this from the toast or History.
        </DialogDescription>
      </DialogHeader>
      {changed && (
        <Alert variant="destructive">
          <ErrorIcon />
          <AlertDescription>{changed.message}</AlertDescription>
        </Alert>
      )}
      {readers.isError ? (
        <Alert variant="destructive">
          <ErrorIcon />
          <AlertDescription>Couldn't check what reads this metric: {readers.error.message}</AlertDescription>
        </Alert>
      ) : (
        <MetricReaderList readers={shown} dashboards={dashboards} metrics={metrics} />
      )}
      <DialogFooter>
        <DialogClose render={<Button variant="outline">Cancel</Button>} />
        <Button
          variant="destructive"
          disabled={blocked}
          pending={remove.isPending}
          onClick={() => remove.mutate(target.id)}
        >
          Delete metric
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

export function DeleteMetricDialog({
  target,
  dashboards,
  metrics,
  onClose,
  onDeleted,
}: {
  target: DeleteMetricTarget | null
  dashboards: Overview['dashboards']
  metrics: readonly MetricDef[]
  onClose: () => void
  onDeleted: (id: string) => void
}) {
  const open = target !== null
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      {open && <TrustScreen kind="delete-confirmation" />}
      {target && (
        <DeleteMetricDialogBody
          key={target.id}
          target={target}
          dashboards={dashboards}
          metrics={metrics}
          onClose={onClose}
          onDeleted={onDeleted}
        />
      )}
    </Dialog>
  )
}
