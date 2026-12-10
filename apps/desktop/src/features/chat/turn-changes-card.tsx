import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDownIcon, FileDiffIcon } from 'lucide-react'
import { ConnectorsIcon, DashboardIcon, DataIcon, DocumentIcon } from '~/components/icons'
import { Status } from '~/components/status'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { toast } from '~/components/ui/toast'
import { prefetchDashboard } from '~/features/dashboard/dashboard-data'
import { CheckChangesBadge } from '~/features/value-changes/check-changes-badge'
import { useKeptValueChanges } from '~/features/value-changes/use-turn-value-changes'
import { TurnValueChangesList } from '~/features/value-changes/value-changes-list'
import { client, type AgentUIMessage } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'
import { cn } from '~/lib/cn'
import { BOXED_STEP, STEP_COLLAPSIBLE, STEP_DISCLOSURE } from './boxed-step'
import { turnChangesView, type TouchedArtifact, type TurnUndoAction } from './turn-changes'

const CHANGE_SYMBOL: Record<TouchedArtifact['change'], string> = {
  added: '+',
  modified: '~',
  deleted: '−',
}

const CHANGE_TONE: Record<TouchedArtifact['change'], string> = {
  added: 'text-success-foreground',
  modified: 'text-muted-foreground',
  deleted: 'text-destructive-foreground',
}

function ArtifactIcon({ kind }: { kind: TouchedArtifact['kind'] }) {
  switch (kind) {
    case 'dashboard':
      return <DashboardIcon className="text-muted-foreground" />
    case 'model':
      return <DocumentIcon className="text-muted-foreground" />
    case 'metric':
      return <DocumentIcon className="text-muted-foreground" />
    case 'source':
      return <DataIcon className="text-muted-foreground" />
    case 'connector':
      return <ConnectorsIcon className="text-muted-foreground" />
    case 'project':
      return <FileDiffIcon className="text-muted-foreground" />
  }
}

function ArtifactChip({
  artifact,
  undone,
  onOpenDashboard,
}: {
  artifact: TouchedArtifact
  undone: boolean
  onOpenDashboard: (id: string) => void
}) {
  const queryClient = useQueryClient()
  const baseClass = cn('max-w-64', undone && 'line-through')
  const inner = (
    <>
      <ArtifactIcon kind={artifact.kind} />
      <span className="truncate">{artifact.label}</span>
      {!undone && (
        <span className={cn('shrink-0 font-mono', CHANGE_TONE[artifact.change])}>
          {CHANGE_SYMBOL[artifact.change]}
        </span>
      )}
    </>
  )
  if (artifact.openDashboardId && !undone) {
    const dashboardId = artifact.openDashboardId
    const prefetch = () => prefetchDashboard(queryClient, dashboardId)
    return (
      <Badge
        variant="outline"
        data-step-chip=""
        className={baseClass}
        render={
          <button
            type="button"
            aria-label={artifact.label}
            onClick={() => onOpenDashboard(dashboardId)}
            onPointerEnter={prefetch}
            onFocus={prefetch}
          />
        }
      >
        {inner}
      </Badge>
    )
  }
  return (
    <Badge variant="outline" data-step-chip="" className={baseClass}>
      {inner}
    </Badge>
  )
}

function TurnChangesHeadline({
  headline,
  undone,
  expandable,
}: {
  headline: string
  undone: boolean
  expandable: boolean
}) {
  const label = (
    <span
      className={cn('min-w-0 truncate font-medium', undone ? 'text-muted-foreground' : 'text-foreground')}
    >
      {headline}
    </span>
  )
  if (!expandable) return <span className="min-w-0 flex-1 truncate">{label}</span>
  return (
    <CollapsibleTrigger className={cn(STEP_DISCLOSURE, 'group/line flex-1')}>
      {label}
      <ChevronDownIcon className="text-muted-foreground size-3.5 shrink-0 transition-transform group-aria-expanded/line:rotate-180" />
    </CollapsibleTrigger>
  )
}

function UndoRedoButton({
  action,
  pending,
  onTrigger,
}: {
  action: TurnUndoAction | null
  pending: boolean
  onTrigger: (action: TurnUndoAction) => void
}) {
  if (!action) return null
  return (
    <Button
      variant="ghost"
      size="sm"
      className="-mr-2 shrink-0"
      pending={pending}
      onClick={() => onTrigger(action)}
    >
      {action.kind === 'undo' ? 'Undo' : 'Redo'}
    </Button>
  )
}

export function TurnChangesCard({
  message,
  onOpenDashboard,
}: {
  message: AgentUIMessage
  onOpenDashboard: (id: string) => void
}) {
  const queryClient = useQueryClient()
  const turnId = message.metadata?.turnId
  const valueChanges = useKeptValueChanges(turnId)
  const history = useQuery({
    queryKey: queryKeys.history.list,
    queryFn: client.history.list,
    enabled: turnId !== undefined,
  })
  const toggleUndo = useMutation({
    mutationFn: (action: TurnUndoAction) => client.undo(action.target),
    onSuccess: (_result, action) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.history.all })
      void queryClient.invalidateQueries({ queryKey: queryKeys.overview })
      void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.all })
      toast({
        title: action.kind === 'undo' ? 'Changes undone' : 'Changes redone',
        type: 'success',
      })
    },
    onError: (error, action) =>
      reportError(error, action.kind === 'undo' ? 'undo the changes' : 'redo the changes'),
  })

  const view = turnChangesView(message, history.data, valueChanges)
  if (!view) return null

  return (
    <Collapsible>
      <div
        className={cn(BOXED_STEP, 'gap-2')}
        data-step-card=""
        data-turn-changes={view.undone ? 'undone' : 'applied'}
      >
        <div className="flex min-w-0 items-center gap-2">
          <FileDiffIcon className="text-muted-foreground size-3.5 shrink-0" />
          <TurnChangesHeadline
            headline={view.headline}
            undone={view.undone}
            expandable={view.hasValueDetails}
          />
          {view.undone ? (
            <span data-step-pop="" className="flex shrink-0">
              <Status tone="idle" label="Undone" />
            </span>
          ) : (
            <CheckChangesBadge checkChanges={valueChanges?.checkChanges} />
          )}
          <UndoRedoButton
            action={view.action}
            pending={toggleUndo.isPending}
            onTrigger={(action) => toggleUndo.mutate(action)}
          />
        </div>

        {view.artifacts.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {view.artifacts.map((artifact) => (
              <ArtifactChip
                key={artifact.key}
                artifact={artifact}
                undone={view.undone}
                onOpenDashboard={onOpenDashboard}
              />
            ))}
          </div>
        )}

        {valueChanges && view.hasValueDetails && (
          <CollapsibleContent className={STEP_COLLAPSIBLE}>
            <div className="border-divider max-h-72 overflow-y-auto border-t pt-2">
              <TurnValueChangesList changes={valueChanges} onOpenDashboard={onOpenDashboard} />
            </div>
          </CollapsibleContent>
        )}
      </div>
    </Collapsible>
  )
}
