import type { MouseEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useDraggable } from '@dnd-kit/react'
import { ConfirmDeleteDialog } from '~/components/confirm-delete-dialog'
import { DashboardIcon, StarIcon, WarningIcon } from '~/components/icons'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '~/components/ui/context-menu'
import { SidebarMenuButton, SidebarMenuItem } from '~/components/ui/sidebar'
import { prefetchDashboard } from '~/features/dashboard/dashboard-data'
import { undoToast } from '~/features/dashboard/saved-dashboard'
import { createDashboardMenuItemStore, type RenameEnd } from '~/features/shell/dashboard-menu-item-store'
import {
  applyFoldersToOverview,
  buildOptimisticFolders,
  clearOptimisticFolders,
  expandFolder,
  nextFolderMutationSeq,
  optimisticMoveFolders,
  setDashboardPinned,
  setOptimisticFolders,
  startCreateFolder,
  toggleDashboardPin,
} from '~/features/shell/dashboard-sidebar-store'
import { useLocalStore, useMount, useStore } from '~/lib/effect-store'
import { client, type DashboardFolder, type Overview } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'
import { preloadWorkspaceView } from '~/workspace-content'

interface DashboardActionsSpec {
  unreadable: boolean
  active: boolean
  pinned: boolean
  mayEdit: boolean
  currentFolder: DashboardFolder | undefined
  folders: readonly DashboardFolder[]
  onOpenCurrentTab: () => void
  onOpenNewTab: () => void
  onTogglePin: () => void
  onMoveToFolder: (folderId: string | null) => void
  onNewFolderWithDashboard: () => void
  onStartRename: () => void
  onDuplicate: () => void
  onStartDelete: () => void
}

function DashboardContextMenuItems({ actions }: { actions: DashboardActionsSpec }) {
  const otherFolders = actions.folders.filter((folder) => folder.id !== actions.currentFolder?.id)

  return (
    <>
      <ContextMenuItem onClick={actions.onOpenCurrentTab}>
        {actions.active ? 'Open' : 'Open in current tab'}
      </ContextMenuItem>
      <ContextMenuItem onClick={actions.onOpenNewTab}>Open in new tab</ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onClick={actions.onTogglePin}>{actions.pinned ? 'Unpin' : 'Pin'}</ContextMenuItem>
      {actions.mayEdit && (
        <ContextMenuSub>
          <ContextMenuSubTrigger>Move to folder</ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {otherFolders.map((folder) => (
              <ContextMenuItem key={folder.id} onClick={() => actions.onMoveToFolder(folder.id)}>
                <span className="truncate">{folder.name}</span>
              </ContextMenuItem>
            ))}
            {otherFolders.length > 0 && <ContextMenuSeparator />}
            <ContextMenuItem onClick={actions.onNewFolderWithDashboard}>New folder</ContextMenuItem>
            {actions.currentFolder && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem onClick={() => actions.onMoveToFolder(null)}>
                  Remove from {actions.currentFolder.name}
                </ContextMenuItem>
              </>
            )}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      {actions.mayEdit && (
        <>
          <ContextMenuSeparator />
          {!actions.unreadable && (
            <>
              <ContextMenuItem onClick={actions.onStartRename}>Rename</ContextMenuItem>
              <ContextMenuItem onClick={actions.onDuplicate}>Duplicate</ContextMenuItem>
            </>
          )}
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onClick={actions.onStartDelete}>
            Delete
          </ContextMenuItem>
        </>
      )}
    </>
  )
}

function leadingIconFor(unreadable: boolean, inPinnedSection: boolean) {
  if (unreadable) return <WarningIcon className="text-destructive-foreground" />
  return inPinnedSection ? <StarIcon /> : <DashboardIcon />
}

export interface DashboardMenuItemProps {
  dashboard: Overview['dashboards'][number]
  active: boolean
  pinned: boolean
  inPinnedSection?: boolean
  mayEdit: boolean
  currentFolder?: DashboardFolder
  folders: readonly DashboardFolder[]
  onOpen: (inNewTab?: boolean) => void
  onOpenInCurrentTab: () => void
  onOpenDashboardId: (id: string) => void
}

export function DashboardMenuItem({
  dashboard,
  active,
  pinned,
  inPinnedSection = false,
  mayEdit,
  currentFolder,
  folders,
  onOpen,
  onOpenInCurrentTab,
  onOpenDashboardId,
}: DashboardMenuItemProps) {
  const queryClient = useQueryClient()
  const menuItem = useLocalStore(createDashboardMenuItemStore)
  const state = useStore(menuItem)

  useMount(() => () => menuItem.cancelHoverPrefetch())

  const rename = useMutation({
    mutationFn: (title: string) => client.renameDashboard(dashboard.id, title),
    onSuccess: async (result) => {
      undoToast(`Renamed to ${result.dashboard.title}`, result.commit, 'Rename undone')
      await queryClient.invalidateQueries({ queryKey: queryKeys.overview })
    },
    onError: (error) => reportError(error, 'rename the dashboard'),
  })

  const duplicate = useMutation({
    mutationFn: () => client.duplicateDashboard(dashboard.id),
    onSuccess: async (result) => {
      undoToast(`Duplicated as ${result.dashboard.title}`, result.commit, 'Duplicate removed')
      await queryClient.invalidateQueries({ queryKey: queryKeys.overview })
      onOpenDashboardId(result.dashboard.id)
    },
    onError: (error) => reportError(error, 'duplicate the dashboard'),
  })

  const moveToFolder = useMutation({
    mutationFn: ({ folderId }: { folderId: string | null; seq: number }) =>
      client.moveDashboardToFolder(dashboard.id, folderId),
    onSuccess: (result, variables) => {
      applyFoldersToOverview(queryClient, variables.seq, result.folders)
      const target = variables.folderId ? folders.find((folder) => folder.id === variables.folderId) : null
      undoToast(
        target ? `Moved ${dashboard.title} to ${target.name}` : `Removed ${dashboard.title} from folder`,
        result.commit,
        'Move undone',
      )
    },
    onError: (error, variables) => {
      clearOptimisticFolders(variables.seq)
      reportError(error, 'move the dashboard')
    },
  })

  const submitMoveToFolder = (folderId: string | null) => {
    const seq = nextFolderMutationSeq()
    if (folderId) expandFolder(folderId)
    const optimistic = buildOptimisticFolders(queryClient, seq, (current) =>
      optimisticMoveFolders(current, dashboard.id, folderId),
    )
    if (optimistic) setOptimisticFolders(optimistic)
    moveToFolder.mutate({ folderId, seq })
  }

  const remove = useMutation({
    mutationFn: () => client.deleteDashboard(dashboard.id),
    onSuccess: (result) => {
      menuItem.setDeleting(false)
      setDashboardPinned(dashboard.id, false)
      undoToast(`Deleted ${dashboard.title}`, result.commit, `${dashboard.title} is back`)
    },
    onError: (error) => reportError(error, 'delete the dashboard'),
  })

  function finishRename(save: boolean, end: RenameEnd) {
    menuItem.finishRename(save, end, dashboard.title, (nextTitle) => rename.mutate(nextTitle))
  }

  const {
    ref: dragRef,
    handleRef,
    isDragging,
    isDropping,
  } = useDraggable({
    id: inPinnedSection ? `pinned:${dashboard.id}` : `dash:${dashboard.id}`,
    disabled: state.kind !== 'idle',
    data: {
      dashboardId: dashboard.id,
      label: dashboard.title,
      pinned,
      currentFolderId: currentFolder?.id,
    },
  })

  const title = rename.isPending && rename.variables ? rename.variables : dashboard.title
  const unreadable = dashboard.problem !== null

  const actionSpec: DashboardActionsSpec = {
    unreadable,
    active,
    pinned,
    mayEdit,
    currentFolder,
    folders,
    onOpenCurrentTab: onOpenInCurrentTab,
    onOpenNewTab: () => onOpen(true),
    onTogglePin: () => toggleDashboardPin(dashboard.id),
    onMoveToFolder: submitMoveToFolder,
    onNewFolderWithDashboard: () => startCreateFolder(dashboard.id),
    onStartRename: () => menuItem.startRename(dashboard.title),
    onDuplicate: () => duplicate.mutate(),
    onStartDelete: () => menuItem.setDeleting(true),
  }

  const leadingIcon = leadingIconFor(unreadable, inPinnedSection)

  return (
    <SidebarMenuItem
      ref={dragRef}
      data-dashboard-id={dashboard.id}
      className={isDragging || isDropping ? 'z-(--z-sticky)' : undefined}
    >
      <ContextMenu>
        <ContextMenuTrigger className="data-open:*:bg-sidebar-accent">
          {state.kind === 'renaming' ? (
            <SidebarMenuButton render={<div />} isActive className="ring-2 ring-sidebar-ring/30">
              <span data-slot="row-slot" className="grid size-4 flex-none place-items-center">
                {leadingIcon}
              </span>
              <RenameField
                draft={state.draft}
                onEdit={(value) => menuItem.editDraft(value)}
                onEnd={finishRename}
              />
            </SidebarMenuButton>
          ) : (
            <SidebarMenuButton
              ref={(button) => {
                handleRef(button)
                if (button && menuItem.takeRefocus()) button.focus()
              }}
              isActive={active}
              onClick={(event: MouseEvent) => {
                menuItem.cancelHoverPrefetch()
                onOpen(event.metaKey || event.ctrlKey)
              }}
              onAuxClick={(event: MouseEvent) => {
                if (event.button !== 1) return
                event.preventDefault()
                menuItem.cancelHoverPrefetch()
                onOpen(true)
              }}
              onPointerEnter={() => {
                preloadWorkspaceView('dashboard')
                menuItem.scheduleHoverPrefetch(() => prefetchDashboard(queryClient, dashboard.id))
              }}
              onPointerDown={() => preloadWorkspaceView('dashboard')}
              onPointerLeave={() => menuItem.cancelHoverPrefetch()}
              onFocus={() => {
                preloadWorkspaceView('dashboard')
                prefetchDashboard(queryClient, dashboard.id)
              }}
            >
              <span data-slot="row-slot" className="grid size-4 flex-none place-items-center">
                {leadingIcon}
              </span>
              <span className="min-w-0 flex-1 truncate">{title}</span>
            </SidebarMenuButton>
          )}
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-44">
          <DashboardContextMenuItems actions={actionSpec} />
        </ContextMenuContent>
      </ContextMenu>
      <ConfirmDeleteDialog
        open={state.kind === 'deleting'}
        onOpenChange={(open) => menuItem.setDeleting(open)}
        title={`Delete ${dashboard.title}?`}
        description={`Removes dashboards/${dashboard.id}.json. You can undo this from the toast, or later from History.`}
        action="Delete dashboard"
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </SidebarMenuItem>
  )
}

function RenameField({
  draft,
  onEdit,
  onEnd,
}: {
  draft: string
  onEdit: (value: string) => void
  onEnd: (save: boolean, how: RenameEnd) => void
}) {
  return (
    <input
      aria-label="Dashboard name"
      className="min-w-0 flex-1 bg-transparent p-0 outline-none"
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      value={draft}
      onChange={(event) => onEdit(event.target.value)}
      onBlur={() => onEnd(true, 'blur')}
      onContextMenu={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onEnd(true, 'key')
        if (event.key !== 'Escape') return
        event.stopPropagation()
        onEnd(false, 'key')
      }}
    />
  )
}
