import { useMutation, useQueryClient } from '@tanstack/react-query'
import { PinIcon, PinOffIcon, RefreshCwIcon, Trash2Icon } from 'lucide-react'
import { ConfirmDeleteDialog } from '~/components/confirm-delete-dialog'
import { ConnectorLogo } from '~/components/connector-logo'
import { ChatContextIcon, CopyIcon } from '~/components/icons'
import { Status } from '~/components/status'
import { StatusBadge } from '~/components/status-dot'
import { Button } from '~/components/ui/button'
import { Item, ItemButton, ItemMedia } from '~/components/ui/item'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { Spinner } from '~/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { useLiveSources } from '~/features/dashboard/dashboard-data'
import { undoToast } from '~/features/dashboard/saved-dashboard'
import { SyncButton } from '~/features/dashboard/sync-button'
import { liveSync, stateLine } from '~/features/data/sources/source-state'
import {
  setDashboardPinned,
  toggleDashboardPin,
  useIsDashboardPinned,
} from '~/features/shell/dashboard-sidebar-store'
import { HeaderActions } from '~/features/shell/header-actions'
import { useNow } from '~/hooks/use-now'
import { useSyncProgress, type LiveProgress } from '~/hooks/use-sync-progress'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type DashboardData } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { timeAgo } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'
import { createStore } from '~/lib/store'

type DashboardSource = DashboardData['sources'][number]

const STATUS_TONE = {
  ok: 'ok',
  idle: 'idle',
  syncing: 'info',
  warning: 'warning',
  failed: 'error',
} as const

type TriggerStatus = 'idle' | 'reading' | 'queued' | 'warning' | 'failed'

function triggerStatusOf(
  sources: readonly DashboardSource[],
  progress: Readonly<Record<string, LiveProgress>>,
): TriggerStatus {
  let queued = false
  for (const source of sources) {
    const sync = liveSync(source, progress[source.id])
    if (sync === 'syncing') return 'reading'
    if (sync === 'queued') queued = true
  }
  if (queued) return 'queued'
  if (sources.some((source) => source.state.kind === 'failed')) return 'failed'
  if (
    sources.some((source) => source.state.kind === 'paused' || stateLine(source.state, null)[0] === 'warning')
  ) {
    return 'warning'
  }
  return 'idle'
}

function TriggerIcon({ sources }: { sources: readonly DashboardSource[] }) {
  const status = useSyncProgress((all) => triggerStatusOf(sources, all))
  if (status === 'reading') return <Spinner />
  if (status === 'idle') return <ChatContextIcon />
  const badgeTone = status === 'queued' ? 'syncing' : status
  return (
    <span className="relative flex items-center justify-center">
      <ChatContextIcon />
      <StatusBadge tone={badgeTone} ring="ring-sidebar" />
    </span>
  )
}

function editTooltip(roomToEdit: boolean, editMode: boolean) {
  if (roomToEdit) return "Change the dashboard's blocks, layout and settings"
  if (editMode) return 'Widen the window to go on editing; your changes are kept'
  return 'Widen the window to edit the dashboard'
}

function CardSourceRow({ source }: { source: DashboardSource }) {
  const live = useSyncProgress((all) => all[source.id])
  const now = useNow()
  const start = useMutation({
    mutationFn: () => client.sources.sync(source.id),
    onError: (error) => reportError(error, `sync ${source.name}`),
  })
  const sync = liveSync(source, live)
  const syncing = sync !== null
  const [tone, rawLabel] = stateLine(source.state, sync, now)
  const label =
    !syncing && source.state.kind === 'synced'
      ? `Synced ${timeAgo(source.state.at, now, 'narrow')}`
      : rawLabel

  return (
    <Item size="list" className="group/source relative">
      <ItemMedia>
        <ConnectorLogo id={source.connector} size={14} />
      </ItemMedia>
      <span className="min-w-0 flex-1 truncate">{source.name}</span>
      <span
        className={cn(
          'flex shrink-0',
          !syncing && 'group-hover/source:invisible group-has-[:focus-visible]/source:invisible',
        )}
      >
        <Status tone={STATUS_TONE[tone]} label={label} pending={sync === 'syncing'} />
      </span>
      {!syncing && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Sync ${source.name} now`}
          tooltip="Sync now"
          pending={start.isPending}
          className="absolute right-0.5 opacity-0 group-hover/source:opacity-100 focus-visible:opacity-100"
          onClick={() => start.mutate()}
        >
          <RefreshCwIcon />
        </Button>
      )}
    </Item>
  )
}

interface EditActionProps {
  roomToEdit: boolean
  editMode: boolean
  onEdit: () => void
  onPreloadEditor: () => void
}

function EditAction({ roomToEdit, editMode, onEdit, onPreloadEditor }: EditActionProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          // HTML: a disabled button receives no pointer events, so the span takes the tooltip trigger's hover.
          <span className="flex flex-1">
            <Button
              variant="secondary"
              disabled={!roomToEdit}
              className="flex-1"
              onClick={onEdit}
              onPointerEnter={onPreloadEditor}
              onPointerDown={onPreloadEditor}
              onFocus={onPreloadEditor}
            >
              Edit
            </Button>
          </span>
        }
      />
      <TooltipContent>{editTooltip(roomToEdit, editMode)}</TooltipContent>
    </Tooltip>
  )
}

function createPopoverDialogStore() {
  return createStore({ open: false, deleting: false }, (read, publish) => ({
    setOpen: (open: boolean) => publish({ ...read(), open }),
    setDeleting: (deleting: boolean) => publish({ open: deleting ? false : read().open, deleting }),
  }))
}

export interface DashboardContextPopoverProps {
  dashboardId?: string
  dashboardTitle?: string
  sources: DashboardSource[]
  mayEdit: boolean
  roomToEdit: boolean
  editMode: boolean
  inert: boolean
  onEdit: () => void
  onPreloadEditor: () => void
  onOpenDashboard?: (id: string) => void
}

function DashboardQuickActions({
  dashboardId,
  mayEdit,
  duplicating,
  onClose,
  onDuplicate,
  onDelete,
}: {
  dashboardId: string
  mayEdit: boolean
  duplicating: boolean
  onClose: () => void
  onDuplicate: () => void
  onDelete: () => void
}) {
  const pinned = useIsDashboardPinned(dashboardId)
  return (
    <div className="flex flex-col gap-0.5">
      <ItemButton
        size="row"
        onClick={() => {
          toggleDashboardPin(dashboardId)
          onClose()
        }}
      >
        {pinned ? (
          <PinOffIcon className="text-muted-foreground size-3.5 shrink-0" />
        ) : (
          <PinIcon className="text-muted-foreground size-3.5 shrink-0" />
        )}
        <span>{pinned ? 'Unpin dashboard' : 'Pin dashboard'}</span>
      </ItemButton>
      {mayEdit && (
        <>
          <ItemButton size="row" disabled={duplicating} onClick={onDuplicate}>
            <CopyIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span>Duplicate dashboard</span>
          </ItemButton>
          <ItemButton variant="destructive" size="row" onClick={onDelete}>
            <Trash2Icon className="size-3.5 shrink-0" />
            <span>Delete dashboard</span>
          </ItemButton>
        </>
      )}
    </div>
  )
}

function useDashboardQuickMutations(
  dashboardId: string | undefined,
  dashboardTitle: string | undefined,
  dialog: ReturnType<typeof createPopoverDialogStore>,
  onOpenDashboard?: (id: string) => void,
) {
  const queryClient = useQueryClient()
  const duplicate = useMutation({
    mutationFn: () => {
      if (!dashboardId) throw new Error('No dashboard selected')
      return client.duplicateDashboard(dashboardId)
    },
    onSuccess: async (result) => {
      dialog.setOpen(false)
      undoToast(`Duplicated as ${result.dashboard.title}`, result.commit, 'Duplicate removed')
      await queryClient.invalidateQueries({ queryKey: queryKeys.overview })
      onOpenDashboard?.(result.dashboard.id)
    },
    onError: (error) => reportError(error, 'duplicate the dashboard'),
  })

  const remove = useMutation({
    mutationFn: () => {
      if (!dashboardId) throw new Error('No dashboard selected')
      return client.deleteDashboard(dashboardId)
    },
    onSuccess: (result) => {
      dialog.setDeleting(false)
      if (dashboardId) setDashboardPinned(dashboardId, false)
      const label = dashboardTitle ?? dashboardId ?? 'dashboard'
      undoToast(`Deleted ${label}`, result.commit, `${label} is back`)
    },
    onError: (error) => reportError(error, 'delete the dashboard'),
  })

  return { duplicate, remove }
}

function PopoverPrimaryActions({
  sources,
  mayEdit,
  roomToEdit,
  editMode,
  onEdit,
  onPreloadEditor,
}: {
  sources: readonly DashboardSource[]
  mayEdit: boolean
  roomToEdit: boolean
  editMode: boolean
  onEdit: () => void
  onPreloadEditor: () => void
}) {
  const hasSources = sources.length > 0
  if (!mayEdit && !hasSources) return null
  return (
    <div className="flex items-center gap-2 px-1 pb-0.5">
      {mayEdit && (
        <EditAction
          roomToEdit={roomToEdit}
          editMode={editMode}
          onEdit={onEdit}
          onPreloadEditor={onPreloadEditor}
        />
      )}
      {hasSources && <SyncButton sources={[...sources]} className="flex-1" />}
    </div>
  )
}

export function DashboardContextPopover({
  dashboardId,
  dashboardTitle,
  sources: initial,
  mayEdit,
  roomToEdit,
  editMode,
  inert,
  onEdit,
  onPreloadEditor,
  onOpenDashboard,
}: DashboardContextPopoverProps) {
  const dialog = useLocalStore(createPopoverDialogStore)
  const dialogState = useStore(dialog)
  const { duplicate, remove } = useDashboardQuickMutations(
    dashboardId,
    dashboardTitle,
    dialog,
    onOpenDashboard,
  )

  const sources = useLiveSources(initial) ?? initial
  const hasSources = sources.length > 0
  const hasTopActions = mayEdit || hasSources
  if (!hasTopActions && dashboardId === undefined) return null

  return (
    <HeaderActions>
      <div className="flex items-center" inert={inert}>
        <Popover open={dialogState.open} onOpenChange={dialog.setOpen}>
          <PopoverTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                data-dashboard-menu-trigger=""
                aria-label="Dashboard options"
                tooltip="Dashboard options"
              >
                <TriggerIcon sources={sources} />
              </Button>
            }
          />
          <PopoverContent side="bottom" align="end" sideOffset={8} variant="list" className="w-64">
            <div data-dashboard-context-popover="" className="flex flex-col p-1.5 select-none">
              {sources.map((source) => (
                <CardSourceRow key={source.id} source={source} />
              ))}
              {hasSources && <div aria-hidden className="bg-divider mx-1 my-1.5 h-px" />}
              <PopoverPrimaryActions
                sources={sources}
                mayEdit={mayEdit}
                roomToEdit={roomToEdit}
                editMode={editMode}
                onEdit={() => {
                  dialog.setOpen(false)
                  onEdit()
                }}
                onPreloadEditor={onPreloadEditor}
              />
              {dashboardId !== undefined && (
                <>
                  {hasTopActions && <div aria-hidden className="bg-divider mx-1 my-1.5 h-px" />}
                  <DashboardQuickActions
                    dashboardId={dashboardId}
                    mayEdit={mayEdit}
                    duplicating={duplicate.isPending}
                    onClose={() => dialog.setOpen(false)}
                    onDuplicate={() => duplicate.mutate()}
                    onDelete={() => dialog.setDeleting(true)}
                  />
                </>
              )}
            </div>
          </PopoverContent>
        </Popover>
        {dashboardId !== undefined && (
          <ConfirmDeleteDialog
            open={dialogState.deleting}
            onOpenChange={dialog.setDeleting}
            title={`Delete ${dashboardTitle ?? dashboardId}?`}
            description={`Removes dashboards/${dashboardId}.json. You can undo this from the toast, or later from History.`}
            action="Delete dashboard"
            pending={remove.isPending}
            onConfirm={() => remove.mutate()}
          />
        )}
      </div>
    </HeaderActions>
  )
}
