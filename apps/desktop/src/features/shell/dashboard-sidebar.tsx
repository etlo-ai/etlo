import type { ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { DragDropProvider, useDroppable, type DragEndEvent } from '@dnd-kit/react'
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react'
import { WorkspaceIcon } from '~/components/icons'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '~/components/ui/context-menu'
import { SidebarGroupLabel, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '~/components/ui/sidebar'
import { undoToast } from '~/features/dashboard/saved-dashboard'
import type { View } from '~/features/shell/app-sidebar'
import { DashboardFolderItem } from '~/features/shell/dashboard-folder-item'
import { DashboardMenuItem } from '~/features/shell/dashboard-menu-item'
import {
  dashboardDragDataOf,
  setDropAnimationForOutcome,
  SIDEBAR_DRAG_PLUGINS,
  SIDEBAR_DRAG_SENSORS,
  sidebarDropDataOf,
} from '~/features/shell/dashboard-sidebar-drag'
import {
  applyFoldersToOverview,
  buildOptimisticFolders,
  clearOptimisticFolders,
  editCreateFolderDraft,
  endDashboardDrag,
  expandFolder,
  finishCreateFolder,
  nextFolderMutationSeq,
  optimisticCreateFolders,
  optimisticMoveFolders,
  organizeDashboards,
  setDashboardPinned,
  setDashboardsSectionOpen,
  setOptimisticFolders,
  startCreateFolder,
  startDashboardDrag,
  toggleFolderCollapsed,
  togglePinnedCollapsed,
  useDashboardCollapsedFolderIds,
  useDashboardCreatingFolder,
  useDashboardDraggingId,
  useDashboardOptimisticFolders,
  useDashboardPinnedCollapsed,
  useDashboardPinnedIds,
  useDashboardSectionOpen,
  type DashboardSummary,
} from '~/features/shell/dashboard-sidebar-store'
import { SidebarSection } from '~/features/shell/sidebar-section'
import { canEdit, useMe } from '~/lib/auth'
import { client, type DashboardFolder, type Overview } from '~/lib/engine'
import { reportError } from '~/lib/errors'

interface DashboardSidebarProps {
  overview: Overview | undefined
  view: View | undefined
  onNavigate: (view: View, inNewTab?: boolean) => void
  onNavigateInCurrentTab: (view: View) => void
}

function NewFolderRow({
  draft,
  onEdit,
  onFinish,
}: {
  draft: string
  onEdit: (value: string) => void
  onFinish: (save: boolean) => void
}) {
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton render={<div />} isActive className="ring-2 ring-sidebar-ring/30">
          <span data-slot="row-slot" className="grid size-4 flex-none place-items-center">
            <WorkspaceIcon className="text-faint-foreground" />
          </span>
          <input
            aria-label="New folder name"
            placeholder="Folder name"
            className="placeholder:text-faint-foreground min-w-0 flex-1 bg-transparent p-0 font-medium outline-none"
            autoFocus
            value={draft}
            onChange={(event) => onEdit(event.target.value)}
            onBlur={() => onFinish(true)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onFinish(true)
              if (event.key !== 'Escape') return
              event.stopPropagation()
              onFinish(false)
            }}
          />
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}

function PinnedDashboardsStrip({
  collapsed,
  canDrop,
  onToggleCollapsed,
  children,
}: {
  collapsed: boolean
  canDrop: boolean
  onToggleCollapsed: () => void
  children: ReactNode
}) {
  const { ref, isDropTarget } = useDroppable({
    id: 'drop:pinned',
    disabled: !canDrop,
    accept: (source) => !dashboardDragDataOf(source)?.pinned,
    data: { kind: 'pinned', label: 'Pinned' },
  })

  return (
    <Collapsible
      open={!collapsed}
      onOpenChange={onToggleCollapsed}
      render={
        <div
          ref={ref}
          data-slot="pinned-dashboards"
          data-drop-target=""
          data-drop={isDropTarget ? '' : undefined}
          className="flex flex-col rounded-md"
        />
      }
    >
      <SidebarGroupLabel
        render={<CollapsibleTrigger />}
        className="hover:bg-sidebar-hover hover:text-sidebar-accent-foreground w-full gap-1.5 text-left"
      >
        <span>Pinned</span>
        {collapsed ? <ChevronRightIcon /> : <ChevronDownIcon />}
      </SidebarGroupLabel>
      <CollapsibleContent>
        <SidebarMenu>{children}</SidebarMenu>
      </CollapsibleContent>
    </Collapsible>
  )
}

function UngroupedDashboardsList({
  hasItems,
  canDrop,
  children,
}: {
  hasItems: boolean
  canDrop: boolean
  children: ReactNode
}) {
  const { ref, isDropTarget } = useDroppable({
    id: 'drop:ungrouped',
    disabled: !canDrop,
    accept: (source) => dashboardDragDataOf(source)?.currentFolderId !== undefined,
    data: { kind: 'ungrouped', label: 'ungrouped dashboards' },
  })

  return (
    <div
      ref={ref}
      data-slot="ungrouped-dashboards"
      data-drop-target=""
      data-drop={isDropTarget ? '' : undefined}
      className="flex flex-col rounded-md"
    >
      {hasItems ? (
        <SidebarMenu>{children}</SidebarMenu>
      ) : (
        <p className="text-faint-foreground flex h-8 items-center px-2 text-xs">
          Drop here to remove from folder
        </p>
      )}
    </div>
  )
}

function DashboardsHeaderDropZone({
  mayEdit,
  canDropToUngroup,
  children,
}: {
  mayEdit: boolean
  canDropToUngroup: boolean
  children: ReactNode
}) {
  const { ref, isDropTarget } = useDroppable({
    id: 'drop:header',
    disabled: !canDropToUngroup,
    accept: (source) => dashboardDragDataOf(source)?.currentFolderId !== undefined,
    data: { kind: 'header', label: 'Dashboards' },
  })

  const dropZone = (
    <div
      ref={ref}
      data-drop-target=""
      data-drop={isDropTarget ? '' : undefined}
      className="w-full rounded-md"
    >
      {children}
    </div>
  )

  if (!mayEdit) return dropZone
  return (
    <ContextMenu>
      <ContextMenuTrigger className="w-full">{dropZone}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-40">
        <ContextMenuItem onClick={() => startCreateFolder(null)}>New folder</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

function moveMessage(
  dashboards: readonly DashboardSummary[],
  folders: readonly DashboardFolder[],
  variables: { dashboardId: string; folderId: string | null },
) {
  const dashboard = dashboards.find((item) => item.id === variables.dashboardId)
  const target = variables.folderId ? folders.find((folder) => folder.id === variables.folderId) : null
  const name = dashboard?.title ?? variables.dashboardId
  return target ? `Moved ${name} to ${target.name}` : `Removed ${name} from folder`
}

interface CreateFolderMutationVars {
  name: string
  dashboardId?: string
  seq: number
}

interface MoveDashboardMutationVars {
  dashboardId: string
  folderId: string | null
  seq: number
}

function useDashboardSidebarMutations(
  dashboards: readonly DashboardSummary[],
  folders: readonly DashboardFolder[],
) {
  const queryClient = useQueryClient()
  const createFolder = useMutation({
    mutationFn: ({ name, dashboardId }: CreateFolderMutationVars) =>
      client.dashboardFolders.create(dashboardId ? { name, dashboardId } : { name }),
    onSuccess: (result, variables) => {
      applyFoldersToOverview(queryClient, variables.seq, result.folders)
      expandFolder(result.folder.id)
      undoToast(`Created folder ${result.folder.name}`, result.commit, 'Folder removed')
    },
    onError: (error, variables) => {
      clearOptimisticFolders(variables.seq)
      reportError(error, 'create the folder')
    },
  })

  const moveDashboard = useMutation({
    mutationFn: ({ dashboardId, folderId }: MoveDashboardMutationVars) =>
      client.moveDashboardToFolder(dashboardId, folderId),
    onSuccess: (result, variables) => {
      applyFoldersToOverview(queryClient, variables.seq, result.folders)
      undoToast(moveMessage(dashboards, folders, variables), result.commit, 'Move undone')
    },
    onError: (error, variables) => {
      clearOptimisticFolders(variables.seq)
      reportError(error, 'move the dashboard')
    },
  })

  const submitCreateFolder = (input: { name: string; dashboardId?: string }) => {
    const seq = nextFolderMutationSeq()
    const optimistic = buildOptimisticFolders(queryClient, seq, (current) =>
      optimisticCreateFolders(current, input, `pending:${seq}`),
    )
    createFolder.mutate({ ...input, seq })
    return optimistic
  }

  const submitMoveDashboard = (dashboardId: string, folderId: string | null) => {
    const seq = nextFolderMutationSeq()
    if (folderId) expandFolder(folderId)
    const optimistic = buildOptimisticFolders(queryClient, seq, (current) =>
      optimisticMoveFolders(current, dashboardId, folderId),
    )
    if (optimistic) setOptimisticFolders(optimistic)
    moveDashboard.mutate({ dashboardId, folderId, seq })
  }

  return { submitCreateFolder, submitMoveDashboard }
}

function DashboardSidebarFolders({
  groups,
  collapsedSet,
  mayEdit,
  renderItem,
}: {
  groups: readonly { folder: DashboardFolder; dashboards: DashboardSummary[] }[]
  collapsedSet: ReadonlySet<string>
  mayEdit: boolean
  renderItem: (
    dashboard: DashboardSummary,
    currentFolder: DashboardFolder | undefined,
    inPinnedSection: boolean,
  ) => ReactNode
}) {
  return (
    <>
      {groups.map(({ folder, dashboards: members }) => (
        <DashboardFolderItem
          key={folder.id}
          folder={folder}
          count={members.length}
          open={!collapsedSet.has(folder.id)}
          mayEdit={mayEdit}
          canDrop={mayEdit}
          onToggleOpen={() => toggleFolderCollapsed(folder.id)}
        >
          {members.map((dashboard) => renderItem(dashboard, folder, false))}
        </DashboardFolderItem>
      ))}
    </>
  )
}

function DashboardSidebarDropSections({
  organized,
  pinnedCollapsed,
  canDropToPin,
  canDropToUngroup,
  renderItem,
  middle,
}: {
  organized: ReturnType<typeof organizeDashboards>
  pinnedCollapsed: boolean
  canDropToPin: boolean
  canDropToUngroup: boolean
  renderItem: (
    dashboard: DashboardSummary,
    currentFolder: DashboardFolder | undefined,
    inPinnedSection: boolean,
  ) => ReactNode
  middle: ReactNode
}) {
  return (
    <>
      {organized.pinned.length > 0 && (
        <PinnedDashboardsStrip
          collapsed={pinnedCollapsed}
          canDrop={canDropToPin}
          onToggleCollapsed={togglePinnedCollapsed}
        >
          {organized.pinned.map((dashboard) =>
            renderItem(dashboard, organized.folderByDashboardId.get(dashboard.id), true),
          )}
        </PinnedDashboardsStrip>
      )}
      {middle}
      {(organized.ungrouped.length > 0 || canDropToUngroup) && (
        <UngroupedDashboardsList hasItems={organized.ungrouped.length > 0} canDrop={canDropToUngroup}>
          {organized.ungrouped.map((dashboard) => renderItem(dashboard, undefined, false))}
        </UngroupedDashboardsList>
      )}
    </>
  )
}

function deriveDragView(
  draggedId: string | null,
  folderByDashboardId: ReadonlyMap<string, DashboardFolder>,
  pinnedSet: ReadonlySet<string>,
  mayEdit: boolean,
) {
  const draggedFolderId = draggedId ? folderByDashboardId.get(draggedId)?.id : undefined
  return {
    draggedId,
    draggedFolderId,
    canDropToPin: draggedId !== null && !pinnedSet.has(draggedId),
    canDropToUngroup: mayEdit && draggedId !== null && draggedFolderId !== undefined,
  }
}

function resolveEffectiveFolders(
  serverFolders: readonly DashboardFolder[] | undefined,
  optimisticFolders: ReturnType<typeof useDashboardOptimisticFolders>,
): readonly DashboardFolder[] {
  if (optimisticFolders && optimisticFolders.base === serverFolders) return optimisticFolders.folders
  return serverFolders ?? []
}

function applySidebarDrop(
  event: DragEndEvent,
  onMove: (dashboardId: string, folderId: string | null) => void,
) {
  endDashboardDrag()
  if (event.canceled) return
  const source = dashboardDragDataOf(event.operation.source)
  const target = sidebarDropDataOf(event.operation.target)
  if (!source || !target) return
  if (target.kind === 'pinned') {
    setDashboardPinned(source.dashboardId, true)
    return
  }
  onMove(source.dashboardId, target.kind === 'folder' ? target.folderId : null)
}

export function DashboardSidebar({
  overview,
  view,
  onNavigate,
  onNavigateInCurrentTab,
}: DashboardSidebarProps) {
  const pinnedIds = useDashboardPinnedIds()
  const collapsedFolderIds = useDashboardCollapsedFolderIds()
  const pinnedCollapsed = useDashboardPinnedCollapsed()
  const sectionOpen = useDashboardSectionOpen()
  const creatingFolder = useDashboardCreatingFolder()
  const optimisticFolders = useDashboardOptimisticFolders()
  const draggedId = useDashboardDraggingId()
  const me = useMe()
  const mayEdit = me.data !== undefined && canEdit(me.data.role)

  const dashboards = overview?.dashboards ?? []
  const folders = resolveEffectiveFolders(overview?.dashboardFolders, optimisticFolders)
  const organized = organizeDashboards(dashboards, folders, pinnedIds)
  const pinnedSet = new Set(pinnedIds)
  const collapsedSet = new Set(collapsedFolderIds)
  const activeDashboardId = view?.kind === 'dashboard' ? view.id : undefined
  const drag = deriveDragView(draggedId, organized.folderByDashboardId, pinnedSet, mayEdit)
  const { submitCreateFolder, submitMoveDashboard } = useDashboardSidebarMutations(dashboards, folders)

  const renderItem = (
    dashboard: DashboardSummary,
    currentFolder: DashboardFolder | undefined,
    inPinnedSection: boolean,
  ) => (
    <DashboardMenuItem
      key={inPinnedSection ? `pinned:${dashboard.id}` : dashboard.id}
      dashboard={dashboard}
      active={activeDashboardId === dashboard.id}
      pinned={pinnedSet.has(dashboard.id)}
      inPinnedSection={inPinnedSection}
      mayEdit={mayEdit}
      currentFolder={currentFolder}
      folders={folders}
      onOpen={(inNewTab) => onNavigate({ kind: 'dashboard', id: dashboard.id }, inNewTab)}
      onOpenInCurrentTab={() => onNavigateInCurrentTab({ kind: 'dashboard', id: dashboard.id })}
      onOpenDashboardId={(id) => onNavigate({ kind: 'dashboard', id }, false)}
    />
  )

  const middle = (
    <>
      <DashboardSidebarFolders
        groups={organized.folders}
        collapsedSet={collapsedSet}
        mayEdit={mayEdit}
        renderItem={renderItem}
      />
      {creatingFolder && (
        <NewFolderRow
          draft={creatingFolder.draft}
          onEdit={editCreateFolderDraft}
          onFinish={(save) => finishCreateFolder(save, submitCreateFolder)}
        />
      )}
    </>
  )

  return (
    <DragDropProvider
      sensors={SIDEBAR_DRAG_SENSORS}
      plugins={SIDEBAR_DRAG_PLUGINS}
      onDragStart={(event) => {
        const source = dashboardDragDataOf(event.operation.source)
        if (source) startDashboardDrag(source.dashboardId)
      }}
      onDragEnd={(event, manager) => {
        setDropAnimationForOutcome(event, manager)
        applySidebarDrop(event, submitMoveDashboard)
      }}
    >
      <SidebarSection
        label="Dashboards"
        open={sectionOpen}
        onOpenChange={setDashboardsSectionOpen}
        headerWrap={(header) => (
          <DashboardsHeaderDropZone mayEdit={mayEdit} canDropToUngroup={drag.canDropToUngroup}>
            {header}
          </DashboardsHeaderDropZone>
        )}
      >
        <DashboardSidebarDropSections
          organized={organized}
          pinnedCollapsed={pinnedCollapsed}
          canDropToPin={drag.canDropToPin}
          canDropToUngroup={drag.canDropToUngroup}
          renderItem={renderItem}
          middle={middle}
        />
      </SidebarSection>
    </DragDropProvider>
  )
}
