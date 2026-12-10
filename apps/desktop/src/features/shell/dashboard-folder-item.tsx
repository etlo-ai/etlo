import type { ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useDroppable } from '@dnd-kit/react'
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react'
import { GroupLabel } from '~/components/group-label'
import { WorkspaceIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '~/components/ui/context-menu'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { SidebarMenu, SidebarMenuBadge, SidebarMenuButton, SidebarMenuItem } from '~/components/ui/sidebar'
import { SwatchPicker } from '~/components/ui/swatch'
import { undoToast } from '~/features/dashboard/saved-dashboard'
import { createDashboardFolderItemStore } from '~/features/shell/dashboard-folder-item-store'
import type { RenameEnd } from '~/features/shell/dashboard-menu-item-store'
import { dashboardDragDataOf } from '~/features/shell/dashboard-sidebar-drag'
import {
  applyFoldersToOverview,
  buildOptimisticFolders,
  clearOptimisticFolders,
  nextFolderMutationSeq,
  optimisticDeleteFolder,
  optimisticUpdateFolder,
  setOptimisticFolders,
} from '~/features/shell/dashboard-sidebar-store'
import { FOLDER_COLORS, sectionTintStyle } from '~/features/shell/sidebar-colors'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type DashboardFolder } from '~/lib/engine'
import { reportError } from '~/lib/errors'

function FolderColorPopover({
  label,
  color,
  open,
  onOpenChange,
  onChange,
}: {
  label: string
  color: string | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
  onChange: (color: string | null) => void
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <span aria-hidden tabIndex={-1} className="pointer-events-none absolute top-1 left-2 size-6" />
        }
      />
      <PopoverContent align="start" side="right" className="w-auto">
        <div className="flex flex-col gap-2">
          <GroupLabel>Folder color</GroupLabel>
          <SwatchPicker
            aria-label={`Color for ${label}`}
            value={color}
            colors={FOLDER_COLORS}
            onValueChange={(next) => {
              onOpenChange(false)
              onChange(next)
            }}
          />
          {color && (
            <Button
              variant="ghost"
              size="xs"
              className="self-start"
              onClick={() => {
                onOpenChange(false)
                onChange(null)
              }}
            >
              Reset color
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function FolderRenameRow({
  draft,
  onEdit,
  onEnd,
}: {
  draft: string
  onEdit: (value: string) => void
  onEnd: (save: boolean, end: RenameEnd) => void
}) {
  return (
    <SidebarMenuButton render={<div />} isActive className="ring-2 ring-sidebar-ring/30">
      <span data-slot="row-slot" className="grid size-4 flex-none place-items-center">
        <WorkspaceIcon className="text-faint-foreground" />
      </span>
      <input
        aria-label="Folder name"
        className="min-w-0 flex-1 bg-transparent p-0 font-medium outline-none"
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
    </SidebarMenuButton>
  )
}

function FolderRowTrigger({
  label,
  open,
  mayEdit,
  takeRefocus,
  onRename,
  onColor,
  onDelete,
}: {
  label: string
  open: boolean
  mayEdit: boolean
  takeRefocus: () => boolean
  onRename: () => void
  onColor: () => void
  onDelete: () => void
}) {
  const trigger = (
    <CollapsibleTrigger
      render={
        <SidebarMenuButton
          ref={(button) => {
            if (button && takeRefocus()) button.focus()
          }}
          variant="collapsible"
          data-slot="folder-line"
        />
      }
    >
      <span data-slot="row-slot" className="grid size-4 flex-none place-items-center">
        {open ? (
          <>
            <WorkspaceIcon className="text-faint-foreground group-focus-visible/menu-button:hidden group-hover/menu-button:hidden" />
            <ChevronDownIcon className="text-faint-foreground hidden group-focus-visible/menu-button:block group-hover/menu-button:block" />
          </>
        ) : (
          <ChevronRightIcon className="text-faint-foreground" />
        )}
      </span>
      <span data-slot="folder-label" className="min-w-0 flex-1 truncate font-medium">
        {label}
      </span>
    </CollapsibleTrigger>
  )

  if (!mayEdit) return trigger
  return (
    <ContextMenu>
      <ContextMenuTrigger className="data-open:*:bg-sidebar-accent">{trigger}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-40">
        <ContextMenuItem onClick={onRename}>Rename</ContextMenuItem>
        <ContextMenuItem onClick={onColor}>Color…</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onClick={onDelete}>
          Delete folder
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

export interface DashboardFolderItemProps {
  folder: DashboardFolder
  count: number
  open: boolean
  mayEdit: boolean
  canDrop: boolean
  onToggleOpen: () => void
  children: ReactNode
}

export function DashboardFolderItem({
  folder,
  count,
  open,
  mayEdit,
  canDrop,
  onToggleOpen,
  children,
}: DashboardFolderItemProps) {
  const queryClient = useQueryClient()
  const itemStore = useLocalStore(createDashboardFolderItemStore)
  const state = useStore(itemStore)
  const { ref: dropRef, isDropTarget } = useDroppable({
    id: `folder:${folder.id}`,
    disabled: !canDrop,
    accept: (source) => dashboardDragDataOf(source)?.currentFolderId !== folder.id,
    data: { kind: 'folder', folderId: folder.id, label: folder.name },
  })

  const update = useMutation({
    mutationFn: ({ patch }: { patch: { name?: string; color?: string | null }; seq: number }) =>
      client.dashboardFolders.update(folder.id, patch),
    onSuccess: (result, variables) => {
      applyFoldersToOverview(queryClient, variables.seq, result.folders)
      if (variables.patch.name !== undefined) {
        undoToast(`Renamed folder to ${result.folder.name}`, result.commit, 'Rename undone')
      }
    },
    onError: (error, variables) => {
      clearOptimisticFolders(variables.seq)
      reportError(error, 'update the folder')
    },
  })

  const remove = useMutation({
    mutationFn: ({ seq: _seq }: { seq: number }) => client.dashboardFolders.delete(folder.id),
    onSuccess: (result, variables) => {
      applyFoldersToOverview(queryClient, variables.seq, result.folders)
      undoToast(`Removed folder ${folder.name}`, result.commit, `${folder.name} is back`)
    },
    onError: (error, variables) => {
      clearOptimisticFolders(variables.seq)
      reportError(error, 'remove the folder')
    },
  })

  const submitUpdate = (patch: { name?: string; color?: string | null }) => {
    const seq = nextFolderMutationSeq()
    const optimistic = buildOptimisticFolders(queryClient, seq, (current) =>
      optimisticUpdateFolder(current, folder.id, patch),
    )
    if (optimistic) setOptimisticFolders(optimistic)
    update.mutate({ patch, seq })
  }

  const submitRemove = () => {
    const seq = nextFolderMutationSeq()
    const optimistic = buildOptimisticFolders(queryClient, seq, (current) =>
      optimisticDeleteFolder(current, folder.id),
    )
    if (optimistic) setOptimisticFolders(optimistic)
    remove.mutate({ seq })
  }

  const label = folder.name
  const tintStyle = sectionTintStyle(folder.color)
  const startRename = () => itemStore.startRename(folder.name)
  const startColor = () => itemStore.setColoring(true)
  const startDelete = submitRemove

  return (
    <Collapsible
      open={open}
      onOpenChange={onToggleOpen}
      render={
        <div
          ref={dropRef}
          data-slot="dashboard-folder"
          data-folder-id={folder.id}
          data-section-tinted={tintStyle ? '' : undefined}
          data-drop-target=""
          data-drop={isDropTarget ? '' : undefined}
          style={tintStyle}
          className="flex flex-col gap-0.5 rounded-md"
        />
      }
    >
      <SidebarMenu>
        <SidebarMenuItem>
          <FolderColorPopover
            label={label}
            color={folder.color}
            open={state.kind === 'coloring'}
            onOpenChange={(next) => itemStore.setColoring(next)}
            onChange={(color) => submitUpdate({ color })}
          />
          {state.kind === 'renaming' ? (
            <FolderRenameRow
              draft={state.draft}
              onEdit={(value) => itemStore.editDraft(value)}
              onEnd={(save, end) =>
                itemStore.finishRename(save, end, folder.name, (name) => submitUpdate({ name }))
              }
            />
          ) : (
            <>
              <FolderRowTrigger
                label={label}
                open={open}
                mayEdit={mayEdit}
                takeRefocus={itemStore.takeRefocus}
                onRename={startRename}
                onColor={startColor}
                onDelete={startDelete}
              />
              <SidebarMenuBadge>{count}</SidebarMenuBadge>
            </>
          )}
        </SidebarMenuItem>
      </SidebarMenu>
      <CollapsibleContent>
        <div data-folder-rail="" data-empty={count === 0 ? '' : undefined} className="flex flex-col">
          {count > 0 ? (
            <SidebarMenu>{children}</SidebarMenu>
          ) : (
            <p className="text-faint-foreground px-2 py-1 text-xs">Drop a dashboard here</p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
